import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { readConflict, saveConflict } from "../src/conflict-file"
import { cleanupFixtures, git, makeRepo } from "./fixtures"

afterEach(cleanupFixtures)

function conflict(file: string, base: string | null, ours: string, theirs: string) {
  const path = makeRepo()
  git(path, "config", "core.autocrlf", "false")
  const filename = join(path, file)
  if (file.includes("/")) mkdirSync(join(path, file.split("/")[0]))
  function commit(content: string, message: string) {
    writeFileSync(filename, content)
    git(path, "add", "-A")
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
  renameSync(join(path, "dir"), join(path, "moved"))
  symlinkSync(join(path, "moved"), join(path, "dir"), "junction")
  expect((await saveConflict(path, { ...before, content: "unwanted" })).ok).toBe(false)
  expect(readFileSync(join(path, "moved", "file"), "utf8")).toBe(before.working)
})

it("refuses binary blobs even if the current working copy is text", async () => {
  const file = "binary"
  const { path, filename } = conflict(file, "base\0", "ours\0", "theirs\0")
  writeFileSync(filename, "manual")
  await expect(readConflict(path, file)).rejects.toThrow("conflict.unsupported")
})

it("honours attribute marker sizes and distinguishes a saved file from successful staging", async () => {
  const file = "file"
  const { path, filename } = conflict(file, "base", "ours", "theirs")
  writeFileSync(join(path, ".gitattributes"), "file conflict-marker-size=9\n")
  const before = await readConflict(path, file)
  expect(before.markerSize).toBe(9)
  expect((await saveConflict(path, { ...before, content: "<<<<<<<<< HEAD" })).message).toBe("index.markers")
  writeFileSync(join(path, ".git", "index.lock"), "")
  expect((await saveConflict(path, { ...before, content: "manual" })).message).toBe("conflict.savedOnly")
  expect(readFileSync(filename, "utf8")).toBe("manual")
  expect(git(path, "ls-files", "-u")).toContain(file)
})
