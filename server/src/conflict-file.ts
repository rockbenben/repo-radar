import { isUtf8 } from "node:buffer"
import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { lstat, open, readFile, rename, unlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { GitError, runGit } from "./git"
import { gitEnvironment } from "./git-env"
import { readIndex } from "./index-actions"
import type { ConflictFile } from "./types"

const MAX_BYTES = 1024 * 1024
const exec = promisify(execFile)
const localOnly = { GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" }

class ConflictError extends Error {}

function decode(bytes: Buffer) {
  if (bytes.length > MAX_BYTES || bytes.includes(0) || !isUtf8(bytes)) throw new ConflictError("conflict.unsupported")
  return bytes.toString("utf8").replace(/^\uFEFF/, "")
}

async function blob(path: string, id: string) {
  try {
    const { stdout } = await exec("git", ["cat-file", "blob", id], {
      cwd: path, env: gitEnvironment(localOnly), encoding: "buffer", maxBuffer: MAX_BYTES, timeout: 30_000, windowsHide: true,
    })
    return decode(stdout)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new ConflictError("conflict.unsupported")
    throw err
  }
}

async function snapshot(path: string, file: string) {
  const parts = file.split("/")
  if (/[\\:\0\uFFFD]/.test(file) || parts.some(p => !p || p === "." || p === ".." || p.toLowerCase() === ".git")) {
    throw new ConflictError("conflict.unsupported")
  }
  const [state, entries, attrs] = await Promise.all([
    readIndex(path),
    runGit(path, ["--literal-pathspecs", "ls-files", "-u", "-z", "--", file]),
    runGit(path, ["--literal-pathspecs", "check-attr", "-z", "conflict-marker-size", "working-tree-encoding", "diff", "merge", "--", file]),
  ])
  if (!state.conflicted.includes(file)) throw new ConflictError("index.stale")
  const stages = new Map<string, string>()
  for (const record of entries.stdout.split("\0").filter(Boolean)) {
    const tab = record.indexOf("\t")
    const [mode, id, stage] = record.slice(0, tab).split(" ")
    if (record.slice(tab + 1) !== file || !["100644", "100755"].includes(mode)) throw new ConflictError("conflict.unsupported")
    stages.set(stage, id)
  }
  const base = stages.get("1")
  const ours = stages.get("2")
  const theirs = stages.get("3")
  if (!ours || !theirs) throw new ConflictError("conflict.unsupported")
  const [size, encoding, diff, merge] = attrs.stdout.split("\0").filter((_, i) => i % 3 === 2)
  const markerSize = Number.parseInt(size, 10) || 7
  if (markerSize < 1 || markerSize > 1024 || !["unspecified", "unset", "utf-8"].includes(encoding.toLowerCase()) ||
      diff === "unset" || ["unset", "binary"].includes(merge)) throw new ConflictError("conflict.unsupported")

  let parent = path
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part)
    if (!(await lstat(parent)).isDirectory()) throw new ConflictError("conflict.unsupported")
  }
  const target = join(path, file)
  const stat = await lstat(target)
  if (!stat.isFile() || stat.size > MAX_BYTES) throw new ConflictError("conflict.unsupported")
  const bytes = await readFile(target)
  const working = decode(bytes)
  const revision = createHash("sha256").update(JSON.stringify([
    path, file, state.branch, state.head, state.merging, entries.stdout, attrs.stdout, stat.mode,
  ])).update(bytes).digest("hex")
  return { target, stat, bytes, revision, working, markerSize, base, ours, theirs, bom: bytes.length !== Buffer.byteLength(working) }
}

async function diff3(path: string, ours: string, base: string, theirs: string, size: number) {
  try {
    return (await runGit(path, ["merge-file", "--object-id", "--zdiff3", "-p", `--marker-size=${size}`, ours, base, theirs],
      undefined, localOnly)).stdout
  } catch (err) {
    // merge-file exits nonzero for a successful three-way comparison with conflicts.
    return err instanceof GitError && err.stdout && !err.stderr ? err.stdout : undefined
  }
}

export async function readConflict(path: string, file: string): Promise<ConflictFile> {
  try {
    const s = await snapshot(path, file)
    const [base, ours, theirs] = await Promise.all([s.base ? blob(path, s.base) : "", blob(path, s.ours), blob(path, s.theirs)])
    const comparison = s.base ? await diff3(path, s.ours, s.base, s.theirs, s.markerSize) : undefined
    return { file, revision: s.revision, working: s.working, markerSize: s.markerSize, base, ours, theirs,
      diff3: comparison?.replace(/^\uFEFF/, "") }
  } catch (err) {
    if (err instanceof ConflictError) throw err
    throw new ConflictError("index.failed")
  }
}

export async function saveConflict(path: string, body: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  const { file, revision, content } = body ?? {}
  if (typeof file !== "string" || typeof revision !== "string" || typeof content !== "string") return { ok: false, message: "index.stale" }
  let written = false
  try {
    const s = await snapshot(path, file)
    if (revision !== s.revision) return { ok: false, message: "index.stale" }
    const eol = s.working.match(/\r?\n/)?.[0] ?? "\n"
    const output = (s.bom ? "\uFEFF" : "") + content.replace(/\r?\n/g, eol)
    if (Buffer.byteLength(output) > MAX_BYTES || output.includes("\0") || Buffer.from(output).toString() !== output) {
      return { ok: false, message: "conflict.unsupported" }
    }
    const marker = new RegExp(`^(?:<{${s.markerSize}}|>{${s.markerSize}}|[|]{${s.markerSize}}|={${s.markerSize}})(?:\\s|$)`, "m")
    if (marker.test(content.replace(/^\uFEFF/, ""))) return { ok: false, message: "index.markers" }

    const temp = join(dirname(s.target), `.rr-${randomUUID()}.tmp`)
    const handle = await open(temp, "wx", 0o600)
    try {
      try {
        await handle.writeFile(output)
        await handle.chmod(s.stat.mode & 0o777)
      } finally {
        await handle.close()
      }
      const current = await lstat(s.target)
      if (!current.isFile() || current.ino !== s.stat.ino || current.ctimeMs !== s.stat.ctimeMs || current.size !== s.stat.size ||
          !(await readFile(s.target)).equals(s.bytes)) {
        return { ok: false, message: "index.stale" }
      }
      await rename(temp, s.target)
      written = true
    } finally {
      if (!written) await unlink(temp).catch(() => {})
    }
    if (!(await lstat(s.target)).isFile() || await readFile(s.target, "utf8") !== output) {
      return { ok: false, message: "conflict.savedOnly" }
    }
    await runGit(path, ["--literal-pathspecs", "add", "--", file])
    return { ok: true, message: "" }
  } catch (err) {
    return { ok: false, message: written ? "conflict.savedOnly" : err instanceof ConflictError ? err.message : "index.failed" }
  }
}
