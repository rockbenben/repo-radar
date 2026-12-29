import { createHash } from "node:crypto"
import { copyFile, mkdir, mkdtemp, open, readFile, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GitError, readWorktree, runGit } from "./git"
import type { IndexState } from "./types"

async function readMergeHead(gitDir: string): Promise<string | null> {
  try {
    return await readFile(join(gitDir, "MERGE_HEAD"), "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
    throw err
  }
}

async function readStatus(path: string, gitDir: string): Promise<IndexState> {
  const [{ stdout }, mergeHead] = await Promise.all([
    runGit(path, ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--no-renames", "-z", "--untracked-files=all"]),
    readMergeHead(gitDir),
  ])
  const state: IndexState = {
    revision: "",
    staged: [], unstaged: [], untracked: [], conflicted: [], merging: mergeHead !== null, head: null, branch: null,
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
  index.update(JSON.stringify([state.branch, state.head, mergeHead]))
  state.revision = `${index.digest("hex")}.${worktree.digest("hex")}`
  return state
}

export async function previewEnvironment(dir: string, commonDir: string) {
  const objects = join(dir, "objects")
  await mkdir(objects)
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: join(dir, "no-hooks"),
    GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(commonDir, "objects")),
  }
}

// Preview objects stay outside the repo. For commits, hold Git’s index lock until
// the exact private index checked by write-tree has been committed and installed.
export async function withSnapshot<T>(
  path: string, mode: "preview" | "commit", scope: "all" | "staged",
  use: (state: IndexState, env: Record<string, string>, tree?: string) => Promise<T>,
): Promise<T> {
  const { gitDir, commonDir } = await readWorktree(path)
  const index = join(gitDir, "index")
  const lock = `${index}.lock`
  const writing = mode === "commit"
  const dir = await mkdtemp(join(writing ? gitDir : tmpdir(), "rr-index-"))
  const env: Record<string, string> = { GIT_INDEX_FILE: join(dir, "index") }
  let locked = false
  try {
    if (writing) {
      const handle = await open(lock, "wx")
      locked = true
      await handle.close()
    }
    const state = await readStatus(path, gitDir)
    if (state.conflicted.length || (state.merging && scope === "all")) return await use(state, {})
    if (!writing) Object.assign(env, await previewEnvironment(dir, commonDir))
    try {
      await copyFile(index, env.GIT_INDEX_FILE)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || state.head) throw err
    }
    if (scope === "all") await runGit(path, ["add", "-A"], 120_000, env)
    const tree = (await runGit(path, ["-c", `core.hooksPath=${join(dir, "no-hooks")}`, "write-tree"], undefined, env)).stdout.trim()
    state.revision = scope === "staged"
      ? `${state.revision.split(".")[0]}.staged.${tree}`
      : `${state.revision}.${tree}`
    const result = await use(state, env, tree)
    if (writing) await rename(env.GIT_INDEX_FILE, index)
    return result
  } finally {
    if (locked) await rm(lock, { force: true })
    await rm(dir, { recursive: true, force: true })
  }
}

export function readIndex(path: string): Promise<IndexState> {
  return withSnapshot(path, "preview", "all", async state => state)
}

export function matchesRevision(state: IndexState, revision: string, scope: "staged" | "all"): boolean {
  if (scope === "all" || revision.includes(".staged.")) return state.revision === revision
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
        try {
          await runGit(path, [
            "--literal-pathspecs",
            "-c", "core.whitespace=-blank-at-eol,-blank-at-eof,-space-before-tab,-indent-with-non-tab,-tab-in-indent,-cr-at-eol",
            "diff", "--no-color", "--check", "--", file,
          ], undefined, { LC_ALL: "C" })
        } catch (err) {
          if (err instanceof GitError && err.stdout.includes("leftover conflict marker")) {
            return { ok: false, message: "index.markers" }
          }
          if (!(err instanceof GitError && err.message.endsWith("exited with 2") && !/^(?:error|fatal):/im.test(err.stderr))) {
            throw err
          }
        }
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
