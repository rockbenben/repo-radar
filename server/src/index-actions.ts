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
    staged: [], unstaged: [], untracked: [], conflicted: [], merging, head: null, branch: null,
  }
  for (const record of stdout.split("\0")) {
    if (record.startsWith("# branch.oid ")) {
      const oid = record.slice("# branch.oid ".length)
      state.head = oid === "(initial)" ? null : oid
    } else if (record.startsWith("# branch.head ")) {
      const branch = record.slice("# branch.head ".length)
      state.branch = branch === "(detached)" ? null : branch
    } else if (record.startsWith("? ")) {
      state.untracked.push(record.slice(2))
    } else if (record.startsWith("u ")) {
      state.conflicted.push(record.split(" ").slice(10).join(" "))
    } else if (record.startsWith("1 ")) {
      const file = record.split(" ").slice(8).join(" ")
      if (record[2] !== ".") state.staged.push(file)
      if (record[3] !== ".") state.unstaged.push(file)
    }
  }
  return state
}

export async function changeIndex(path: string, body: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  const { action, file, branch, head } = body ?? {}
  const stale = { ok: false, message: "index.stale" }
  if (typeof file !== "string" || !file || file.endsWith("/")) return stale
  try {
    const state = await readIndex(path)
    if (branch !== state.branch || head !== state.head) return stale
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
