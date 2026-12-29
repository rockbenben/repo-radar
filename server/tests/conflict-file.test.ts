import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { readConflict, saveConflict } from "../src/conflict-file"
import { cleanupFixtures, git, makeRepo } from "./fixtures"

afterEach(cleanupFixtures)

type Content = string | Buffer | null

function conflict(file: string, base: Content, ours: Content, theirs: Content, executable = false) {
  const path = makeRepo()
  git(path, "config", "core.autocrlf", "false")
  const filename = join(path, file)
  if (file.includes("/")) mkdirSync(join(path, file.split("/")[0]))
  function commit(content: Content, message: string) {
    if (content === null) unlinkSync(filename)
    else writeFileSync(filename, content)
    // Keep POSIX worktree permissions consistent with the executable index entry.
    if (executable && message === "theirs" && process.platform !== "win32") chmodSync(filename, 0o755)
    git(path, "add", "-A")
    if (executable && message === "theirs") git(path, "update-index", "--chmod=+x", "--", file)
    git(path, "commit", "-m", message)
  }
  if (base !== null) commit(base, "base")
  git(path, "switch", "-qc", "incoming")
  commit(theirs, "theirs")
  git(path, "switch", "-q", "main")
  commit(ours, "ours")
  expect(() => git(path, "merge", "incoming")).toThrow()
  return { path, filename }
}

it("stages only the selected conflict with its BOM, CRLF and a literal filename", async () => {
  const file = "-中文 [a].txt"
  const prefix = "\uFEFFintro\r\n"
  const { path, filename } = conflict(file, `${prefix}base\r\n`, `${prefix}ours\r\n`, `${prefix}theirs\r\n`)
  writeFileSync(join(path, "-中文 a.txt"), "unrelated")
  const before = await readConflict(path, file)
  if ("kind" in before) throw new Error("Expected text")
  expect(before).toMatchObject({ base: "intro\r\nbase\r\n", ours: "intro\r\nours\r\n", theirs: "intro\r\ntheirs\r\n", markerSize: 7 })
  const help = spawnSync("git", ["merge-file", "-h"], { encoding: "utf8" })
  if ((help.stdout + help.stderr).includes("object-id")) expect(before.diff3).toContain("|||||||")
  expect(await saveConflict(path, { ...before, content: before.working })).toEqual({ ok: false, message: "index.markers" })
  expect(readFileSync(filename, "utf8")).toBe(`\uFEFF${before.working}`)
  expect((await saveConflict(path, { ...before, content: "intro\nours\ntheirs" })).ok).toBe(true)
  expect(readFileSync(filename, "utf8")).toBe(`${prefix}ours\r\ntheirs`)
  expect(git(path, "show", `:${file}`)).toBe(`${prefix}ours\r\ntheirs`)
  expect(git(path, "ls-files", "-u")).toBe("")
  expect(git(path, "diff", "--cached", "--name-only", "-z")).toBe(`${file}\0`)
  expect((await saveConflict(path, { ...before, content: "repeat" })).message).toBe("index.stale")
})

it("protects external edits, an already resolved index and directory replacements", async () => {
  const file = "x.txt"
  const { path, filename } = conflict(file, null, "ours", "theirs")
  const before = await readConflict(path, file)
  if ("kind" in before) throw new Error("Expected text")
  expect(before.base).toBe("")
  const attempt = () => saveConflict(path, { ...before, content: "resolved" })
  writeFileSync(filename, "outside")
  expect((await attempt()).message).toBe("index.stale")
  expect(readFileSync(filename, "utf8")).toBe("outside")
  unlinkSync(filename)
  mkdirSync(filename)
  writeFileSync(join(filename, "private.txt"), "private")
  expect((await attempt()).ok).toBe(false)
  expect(git(path, "ls-files", "--others")).toContain("private.txt")
  await expect(readConflict(path, "../x.txt")).rejects.toThrow("conflict.unsupported")
})

it("refuses an unmerged path through a directory link", async () => {
  const file = "dir/file"
  const { path } = conflict(file, "base", "ours", "theirs")
  const before = await readConflict(path, file)
  if ("kind" in before) throw new Error("Expected text")
  renameSync(join(path, "dir"), join(path, "moved"))
  symlinkSync(join(path, "moved"), join(path, "dir"), "junction")
  expect((await saveConflict(path, { ...before, content: "unwanted" })).ok).toBe(false)
  expect(readFileSync(join(path, "moved", "file"), "utf8")).toBe(before.working)
})

it.each(["ours", "theirs"])("uses exact binary bytes and mode for %s", async side => {
  const file = "-中文 [a],.bin"
  const ours = Buffer.from([0, 255, 1, 2])
  const theirs = Buffer.from([0, 128, 3, 4])
  const { path, filename } = conflict(file, "base\0", ours, theirs, true)
  const oid = git(path, "rev-parse", side === "ours" ? `:2:${file}` : `:3:${file}`).trim()
  const before = await readConflict(path, file)
  expect(before).toMatchObject({ kind: "binary", ours: { size: 4 }, theirs: { size: 4 } })
  expect(before.ours).not.toHaveProperty("text")
  expect((await saveConflict(path, { ...before, content: "replace" })).ok).toBe(false)
  expect((await saveConflict(path, { ...before, side })).ok).toBe(true)
  const expected = side === "ours" ? ours : theirs
  expect(readFileSync(filename)).toEqual(expected)
  expect(execFileSync("git", ["show", `:${file}`], { cwd: path })).toEqual(expected)
  expect(git(path, "ls-files", "-s", "-z")).toContain(`${side === "ours" ? "100644" : "100755"} ${oid} 0\t${file}\0`)
  expect(git(path, "ls-files", "-u")).toBe("")
  expect(git(path, "diff", "--name-only")).toBe("")
  if (process.platform !== "win32") expect(Boolean(statSync(filename).mode & 0o111)).toBe(side === "theirs")
})

it.each([
  ["ours", "ours"], ["ours", "theirs"], ["theirs", "ours"], ["theirs", "theirs"],
])("resolves a deletion by %s with %s", async (deleted, side) => {
  const file = "dir/file.txt"
  const { path, filename } = conflict(file, "base", deleted === "ours" ? null : "local", deleted === "theirs" ? null : "incoming")
  const before = await readConflict(path, file)
  if (!("kind" in before) || before.kind !== "delete") throw new Error("Expected modify/delete conflict")
  const expected = deleted === "ours" ? "incoming" : "local"
  expect(before.base?.text).toBe("base")
  expect(before.ours?.text).toBe(deleted === "ours" ? undefined : expected)
  expect(before.theirs?.text).toBe(deleted === "theirs" ? undefined : expected)
  expect((await saveConflict(path, { ...before, side })).ok).toBe(true)
  expect(git(path, "ls-files", "-u")).toBe("")
  if (deleted === side) {
    expect(existsSync(filename)).toBe(false)
    expect(git(path, "ls-files", "--", file)).toBe("")
  } else {
    expect(readFileSync(filename, "utf8")).toBe(expected)
    expect(git(path, "show", `:${file}`)).toBe(expected)
  }
})

it("refuses a stale binary deletion, a replacement directory, and filtered files", async () => {
  const file = "test.bin"
  const { path, filename } = conflict(file, "base\0", "ours\0", null)
  const before = await readConflict(path, file)
  expect(before).toMatchObject({ kind: "delete", theirs: null })
  expect(before.ours).not.toHaveProperty("text")
  const remove = () => saveConflict(path, { ...before, side: "theirs" })
  writeFileSync(filename, "outside")
  expect((await remove()).message).toBe("index.stale")
  expect(readFileSync(filename, "utf8")).toBe("outside")
  writeFileSync(join(path, ".gitattributes"), "*.bin filter=other\n")
  await expect(readConflict(path, file)).rejects.toThrow("conflict.unsupported")
  unlinkSync(join(path, ".gitattributes"))
  unlinkSync(filename)
  mkdirSync(filename)
  writeFileSync(join(filename, "private"), "unchanged")
  expect((await remove()).ok).toBe(false)
  expect(readFileSync(join(filename, "private"), "utf8")).toBe("unchanged")
  expect(git(path, "ls-files", "-u")).toContain(file)
})

it("honours attribute marker sizes and distinguishes a saved file from successful staging", async () => {
  const file = "file"
  const { path, filename } = conflict(file, "base", "ours", "theirs")
  writeFileSync(join(path, ".gitattributes"), "file conflict-marker-size=9\n")
  const before = await readConflict(path, file)
  if ("kind" in before) throw new Error("Expected text")
  expect(before.markerSize).toBe(9)
  expect((await saveConflict(path, { ...before, content: "<<<<<<<<< HEAD" })).message).toBe("index.markers")
  writeFileSync(join(path, ".git", "index.lock"), "")
  expect((await saveConflict(path, { ...before, content: "manual" })).message).toBe("conflict.savedOnly")
  expect(readFileSync(filename, "utf8")).toBe("manual")
  expect(git(path, "ls-files", "-u")).toContain(file)
})
