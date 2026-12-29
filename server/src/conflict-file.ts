import { isUtf8 } from "node:buffer"
import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { lstat, open, readFile, rename, unlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { GitError, runGit } from "./git"
import { gitEnvironment } from "./git-env"
import { readIndex } from "./index-actions"
import type { ConflictFile, ConflictVersion, SideConflict } from "./types"

const MAX_BYTES = 1024 * 1024
const MAX_SIDE_BYTES = 32 * MAX_BYTES
const exec = promisify(execFile)
const localOnly = { GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" }

class ConflictError extends Error {}

type Stage = { mode: string; oid: string; bytes: Buffer }

function binary(bytes: Buffer) {
  return bytes.includes(0) || !isUtf8(bytes)
}

function decode(bytes: Buffer) {
  if (bytes.length > MAX_BYTES) throw new ConflictError("conflict.unsupported")
  return bytes.toString("utf8").replace(/^\uFEFF/, "")
}

async function blob(path: string, entry: Pick<Stage, "oid" | "mode"> | undefined): Promise<Stage | null> {
  if (!entry) return null
  try {
    const { stdout } = await exec("git", ["cat-file", "blob", entry.oid], {
      cwd: path, env: gitEnvironment(localOnly), encoding: "buffer", maxBuffer: MAX_SIDE_BYTES, timeout: 30_000, windowsHide: true,
    })
    return { ...entry, bytes: stdout }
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
    runGit(path, ["--literal-pathspecs", "check-attr", "-z", "conflict-marker-size", "working-tree-encoding", "diff", "merge", "filter", "--", file]),
  ])
  if (!state.conflicted.includes(file)) throw new ConflictError("index.stale")
  const stages = new Map<string, Pick<Stage, "oid" | "mode">>()
  for (const record of entries.stdout.split("\0").filter(Boolean)) {
    const tab = record.indexOf("\t")
    const [mode, id, stage] = record.slice(0, tab).split(" ")
    if (record.slice(tab + 1) !== file || !["100644", "100755"].includes(mode)) throw new ConflictError("conflict.unsupported")
    stages.set(stage, { mode, oid: id })
  }
  if (stages.size < 2) throw new ConflictError("conflict.unsupported")
  const [size, encoding, diff, merge, filter] = attrs.stdout.split("\0").filter((_, i) => i % 3 === 2)
  const markerSize = Number.parseInt(size, 10) || 7
  if (markerSize < 1 || markerSize > 1024 || !["unspecified", "unset", "utf-8"].includes(encoding.toLowerCase()) ||
      !["unspecified", "unset"].includes(filter)) throw new ConflictError("conflict.unsupported")

  let parent = path
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part)
    if (!(await lstat(parent)).isDirectory()) throw new ConflictError("conflict.unsupported")
  }
  const target = join(path, file)
  const stat = await lstat(target)
  if (!stat.isFile() || stat.size > MAX_SIDE_BYTES) throw new ConflictError("conflict.unsupported")
  const [bytes, base, ours, theirs] = await Promise.all([
    readFile(target), blob(path, stages.get("1")), blob(path, stages.get("2")), blob(path, stages.get("3")),
  ])
  const revision = createHash("sha256").update(JSON.stringify([
    path, file, state.branch, state.head, state.merging, entries.stdout, attrs.stdout, stat.mode,
  ])).update(bytes).digest("hex")
  const common = { target, stat, bytes, revision, markerSize, base, ours, theirs }
  const isBinary = diff === "unset" || ["unset", "binary"].includes(merge) || binary(bytes) ||
    [base, ours, theirs].some(stage => stage && binary(stage.bytes))
  if (!ours || !theirs) return { ...common, kind: "delete" as const, isBinary }
  if (isBinary) return { ...common, kind: "binary" as const, isBinary }
  const working = decode(bytes)
  return { ...common, kind: "text" as const, ours, theirs, working, bom: bytes.length !== Buffer.byteLength(working) }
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

export async function readConflict(path: string, file: string): Promise<ConflictFile | SideConflict> {
  try {
    const s = await snapshot(path, file)
    if (s.kind !== "text") {
      const version = (entry: Stage | null): ConflictVersion | null => {
        if (!entry) return null
        const result: ConflictVersion = { oid: entry.oid, size: entry.bytes.length }
        if (!s.isBinary && result.size <= 64 * 1024) result.text = decode(entry.bytes)
        return result
      }
      return { file, revision: s.revision, kind: s.kind, base: version(s.base), ours: version(s.ours), theirs: version(s.theirs) }
    }
    const base = s.base ? decode(s.base.bytes) : ""
    const ours = decode(s.ours.bytes)
    const theirs = decode(s.theirs.bytes)
    const comparison = s.base ? await diff3(path, s.ours.oid, s.base.oid, s.theirs.oid, s.markerSize) : undefined
    return { file, revision: s.revision, working: s.working, markerSize: s.markerSize, base, ours, theirs,
      diff3: comparison?.replace(/^\uFEFF/, "") }
  } catch (err) {
    if (err instanceof ConflictError) throw err
    throw new ConflictError("index.failed")
  }
}

type Snapshot = Awaited<ReturnType<typeof snapshot>>

async function checkWorkingFile(s: Snapshot) {
  const current = await lstat(s.target)
  if (!current.isFile() || current.ino !== s.stat.ino || current.ctimeMs !== s.stat.ctimeMs || current.size !== s.stat.size ||
      !(await readFile(s.target)).equals(s.bytes)) {
    throw new ConflictError("index.stale")
  }
}

function textResult(s: Extract<Snapshot, { kind: "text" }>, content: string) {
  const eol = s.working.match(/\r?\n/)?.[0] ?? "\n"
  const output = (s.bom ? "\uFEFF" : "") + content.replace(/\r?\n/g, eol)
  if (Buffer.byteLength(output) > MAX_BYTES || output.includes("\0") || Buffer.from(output).toString() !== output) {
    throw new ConflictError("conflict.unsupported")
  }
  const marker = new RegExp(`^(?:<{${s.markerSize}}|>{${s.markerSize}}|[|]{${s.markerSize}}|={${s.markerSize}})(?:\\s|$)`, "m")
  if (marker.test(content.replace(/^\uFEFF/, ""))) throw new ConflictError("index.markers")
  return Buffer.from(output)
}

export async function saveConflict(path: string, body: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  const { file, revision, content, side } = body ?? {}
  if (typeof file !== "string" || typeof revision !== "string") return { ok: false, message: "index.stale" }
  let written = false
  try {
    const s = await snapshot(path, file)
    if (revision !== s.revision) return { ok: false, message: "index.stale" }
    let output: Buffer
    let mode = s.stat.mode & 0o777
    let stageArgs = ["--literal-pathspecs", "add", "--", file]
    if (s.kind === "text") {
      if (typeof content !== "string" || side !== undefined) throw new ConflictError("conflict.unsupported")
      output = textResult(s, content)
    } else {
      if ((side !== "ours" && side !== "theirs") || content !== undefined) throw new ConflictError("conflict.unsupported")
      const picked = s[side]
      if (!picked) {
        await checkWorkingFile(s)
        await unlink(s.target)
        written = true
        await runGit(path, ["--literal-pathspecs", "update-index", "--force-remove", "--", file])
        return { ok: true, message: "" }
      }
      output = picked.bytes
      mode = picked.mode === "100755" ? mode | ((mode & 0o444) >> 2) : mode & ~0o111
      stageArgs = ["update-index", "--add", "--cacheinfo", `${picked.mode},${picked.oid},${file}`]
    }

    const temp = join(dirname(s.target), `.rr-${randomUUID()}.tmp`)
    const handle = await open(temp, "wx", 0o600)
    try {
      try {
        await handle.writeFile(output)
        await handle.chmod(mode)
      } finally {
        await handle.close()
      }
      await checkWorkingFile(s)
      await rename(temp, s.target)
      written = true
    } finally {
      if (!written) await unlink(temp).catch(() => {})
    }
    if (!(await lstat(s.target)).isFile() || !(await readFile(s.target)).equals(output)) {
      return { ok: false, message: "conflict.savedOnly" }
    }
    await runGit(path, stageArgs)
    return { ok: true, message: "" }
  } catch (err) {
    return { ok: false, message: written ? "conflict.savedOnly" : err instanceof ConflictError ? err.message : "index.failed" }
  }
}
