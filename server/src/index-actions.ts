import { createHash } from "node:crypto"
import { lstat } from "node:fs/promises"
import { join } from "node:path"
import { GitError, readWorktree, runGit } from "./git"
import type { IndexState } from "./types"

async function mergeActive(path: string): Promise<boolean> {
  const { gitDir } = await readWorktree(path)
  try {
    await lstat(join(gitDir, "MERGE_HEAD"))
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false
    throw err
  }
}

export async function readIndex(path: string): Promise<IndexState> {
  const [{ stdout }, merging] = await Promise.all([
    runGit(path, ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--no-renames", "-z", "--untracked-files=all"]),
    mergeActive(path),
  ])
  const state: IndexState = {
    revision: "",
    staged: [], unstaged: [], untracked: [], conflicted: [], merging, head: null, branch: null,
  }
  const index = createHash("sha256")
  const worktree = createHash("sha256")
  for (const record of stdout.split("\0")) {
    if (record && !record.startsWith("#")) worktree.update(record).update("\0")
    if (record.startsWith("# branch.oid ")) {
      const oid = record.slice("# branch.oid ".length)
      state.head = oid === "(initial)" ? null : oid
    } else if (record.startsWith("# branch.head ")) {
      const branch = record.slice("# branch.head ".length)
      state.branch = branch === "(detached)" ? null : branch
    } else if (record.startsWith("? ")) {
      state.untracked.push(record.slice(2))
    } else if (record.startsWith("u ")) {
      index.update(record).update("\0")
      state.conflicted.push(record.split(" ").slice(10).join(" "))
    } else if (record.startsWith("1 ")) {
      const fields = record.split(" ")
      const file = fields.slice(8).join(" ")
      if (record[2] !== ".") {
        // Porcelain v2 index status, mode and object ID exclude later unstaged edits.
        index.update(JSON.stringify([record[2], fields[4], fields[7], file]))
        state.staged.push(file)
      }
      if (record[3] !== ".") state.unstaged.push(file)
    }
  }
  index.update(JSON.stringify([state.branch, state.head, merging]))
  state.revision = `${index.digest("hex")}.${worktree.digest("hex")}`
  return state
}

export function matchesRevision(state: IndexState, revision: string, scope: "staged" | "all"): boolean {
  if (scope === "all") return state.revision === revision
  return state.revision.split(".")[0] === revision.split(".")[0]
}

export async function changeIndex(path: string, body: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  const { action, file, branch, head } = body ?? {}
  const stale = { ok: false, message: "index.stale" }
  if (typeof file !== "string" || !file || file.endsWith("/")) return stale
  try {
    const state = await readIndex(path)
    if (branch !== state.branch || head !== state.head ||
        (body.revision !== undefined && body.revision !== state.revision)) return stale
    // A literal pathspec still selects descendants when a file becomes a directory.
    if ([state.staged, state.unstaged, state.untracked, state.conflicted].some(files =>
      files.some(name => name.startsWith(`${file}/`)))) return stale
    if (action === "unstage") {
      if (!state.staged.includes(file)) return stale
      await runGit(path, ["--literal-pathspecs", "reset", "--", file])
    } else {
      if (action === "resolve") {
        if (!state.conflicted.includes(file)) return stale
        await runGit(path, ["--literal-pathspecs", "-c", "core.whitespace=-blank-at-eol,-blank-at-eof,-space-before-tab",
          "diff", "--no-color", "--check", "--", file], undefined, { LC_ALL: "C" })
      } else if (action !== "stage" || (!state.unstaged.includes(file) && !state.untracked.includes(file))) {
        return stale
      }
      await runGit(path, ["--literal-pathspecs", "add", "-A", "--", file])
    }
    return { ok: true, message: "" }
  } catch (err) {
    const markers = err instanceof GitError && err.stdout.includes("leftover conflict marker")
    return { ok: false, message: markers ? "index.markers" : "index.failed" }
  }
}
