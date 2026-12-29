import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { commitRepo, getRepoDiff } from "../src/git"
import { changeIndex, readIndex } from "../src/index-actions"
import { cleanupFixtures, git, makeRepo } from "./fixtures"

afterEach(cleanupFixtures)

it("stages literal filenames and unstages on an unborn branch without touching files", async () => {
  const path = makeRepo({ commits: 0 })
  const file = "-中文 [a].txt"
  for (const name of [file, "-中文 a.txt"]) writeFileSync(join(path, name), "v")
  const target = { file, branch: "main", head: null }
  expect((await changeIndex(path, { ...target, action: "stage" })).ok).toBe(true)
  expect(await readIndex(path)).toMatchObject({ staged: [file], untracked: ["-中文 a.txt"] })
  expect((await changeIndex(path, { ...target, action: "unstage" })).ok).toBe(true)
  expect((await readIndex(path)).staged).toEqual([])
  expect(readFileSync(join(path, file), "utf8")).toBe("v")
})

it("commits only the selected index version and rejects superseded targets", async () => {
  const path = makeRepo({ dirty: true })
  const file = "f0.txt"
  const { branch, head } = await readIndex(path)
  const target = { branch, head, file, action: "stage" }
  writeFileSync(join(path, file), "selected")
  expect((await changeIndex(path, { ...target, file: "." })).ok).toBe(false)
  expect((await changeIndex(path, target)).ok).toBe(true)
  const { revision } = await readIndex(path)
  writeFileSync(join(path, file), "later")
  expect(await readIndex(path)).toMatchObject({ staged: [file], unstaged: [file] })
  const options = { scope: "staged", branch, head, revision } as const
  expect((await commitRepo(path, "selected", false, options)).ok).toBe(true)
  expect(git(path, "show", "HEAD:f0.txt")).toBe("selected")
  expect(await readIndex(path)).toMatchObject({ staged: [], unstaged: [file], untracked: ["new.txt"] })
  expect((await changeIndex(path, target)).message).toBe("index.stale")
  expect((await commitRepo(path, "stale", false, { ...options, scope: "all" })).ok).toBe(false)
  unlinkSync(join(path, file))
  mkdirSync(join(path, file))
  writeFileSync(join(path, file, "private.txt"), "unselected")
  expect((await changeIndex(path, { ...target, head: (await readIndex(path)).head })).ok).toBe(false)
  expect((await readIndex(path)).staged).toEqual([])
})

it("rejects a replaced staged blob and newly discovered files before mutating the index", async () => {
  const path = makeRepo({ dirty: true })
  const file = "f0.txt"
  git(path, "add", file)
  const before = await readIndex(path)
  writeFileSync(join(path, file), "replacement")
  git(path, "add", file)
  expect(await changeIndex(path, { ...before, file, action: "unstage" })).toMatchObject({ ok: false, message: "index.stale" })
  expect(await commitRepo(path, "stale", false, { ...before, scope: "staged" })).toMatchObject({ ok: false, message: "index.stale" })
  const current = await readIndex(path)
  writeFileSync(join(path, "unexpected.txt"), "private")
  expect(await commitRepo(path, "all", false, { ...current, scope: "all" })).toMatchObject({ ok: false, message: "index.stale" })
  expect(await readIndex(path)).toMatchObject({ head: before.head, staged: [file], untracked: ["new.txt", "unexpected.txt"] })
  expect(git(path, "show", ":f0.txt")).toBe("replacement")
})

it.each(["ours", "delete"])("requires explicit conflict resolution before completing a merge (%s)", async choice => {
  const path = makeRepo()
  const file = "f0.txt"
  const filename = join(path, file)
  git(path, "switch", "-qc", "other")
  writeFileSync(filename, "theirs")
  git(path, "commit", "-am", "theirs")
  git(path, "switch", "-q", "main")
  writeFileSync(filename, "ours")
  git(path, "commit", "-am", "ours")
  expect(() => git(path, "merge", "other")).toThrow()
  const state = await readIndex(path)
  expect(state).toMatchObject({ merging: true, conflicted: [file] })
  const target = { file, head: state.head, branch: state.branch }
  expect((await changeIndex(path, { ...target, action: "stage" })).ok).toBe(false)
  expect((await changeIndex(path, { ...target, action: "resolve" })).message).toBe("index.markers")
  expect((await commitRepo(path, "unsafe", false)).ok).toBe(false)
  expect((await readIndex(path)).conflicted).toEqual([file])
  if (choice === "ours") writeFileSync(filename, "ours")
  else unlinkSync(filename)
  expect((await changeIndex(path, { ...target, action: "resolve" })).ok).toBe(true)
  expect(await readIndex(path)).toMatchObject({ merging: true, conflicted: [] })
  expect((await commitRepo(path, "implicit", false)).ok).toBe(false)
  expect((await commitRepo(path, "merge", false, { ...target, scope: "staged" })).ok).toBe(true)
  expect(git(path, "show", "-s", "--format=%P", "HEAD").trim().split(" ")).toHaveLength(2)
  expect((await readIndex(path)).merging).toBe(false)
})

it.each(["f0.txt", "new.txt"])("rejects equal-length edits to %s after a full preview", async file => {
  const path = makeRepo({ dirty: true })
  const target = join(path, file)
  const original = Buffer.alloc(40000, 65)
  if (file === "new.txt") original[0] = 0
  writeFileSync(target, original)
  const before = await readIndex(path)
  const preview = await getRepoDiff(path)
  original[39999] = 66
  writeFileSync(target, original)
  const commit = (revision: string) => commitRepo(path, "reviewed", false, { ...before, scope: "all", revision })
  expect(await commit(before.revision)).toMatchObject({ ok: false, message: "index.stale" })
  expect(await commit(preview.revision!)).toMatchObject({ ok: false, message: "index.stale" })
  expect((await readIndex(path)).head).toBe(before.head)
  expect(git(path, "diff", "--cached", "--name-only")).toBe("")
  const updated = await getRepoDiff(path)
  expect(updated.revision).not.toBe(preview.revision)
  expect((await commit(updated.revision!)).ok).toBe(true)
  expect(git(path, "rev-parse", `HEAD:${file}`)).toBe(git(path, "hash-object", file))
  expect(git(path, "status", "--porcelain")).toBe("")
})

it("commits the reviewed tree and leaves edits made during commit in the worktree", async () => {
  const path = makeRepo()
  const file = join(path, "f0.txt")
  writeFileSync(file, "staged")
  git(path, "add", "f0.txt")
  writeFileSync(file, "reviewed")
  const state = await readIndex(path)
  const { revision } = await getRepoDiff(path)
  expect(git(path, "show", ":f0.txt")).toBe("staged")
  git(path, "config", "core.hooksPath", ".git/hooks")
  writeFileSync(join(path, ".git/hooks/pre-commit"), "#!/bin/sh\nprintf newer > f0.txt\n", { mode: 0o755 })
  const result = await commitRepo(path, "review", false, { ...state, scope: "all", revision })
  expect(result.ok).toBe(true)
  expect(git(path, "show", "HEAD:f0.txt")).toBe("reviewed")
  expect(git(path, "show", ":f0.txt")).toBe("reviewed")
  expect(readFileSync(file, "utf8")).toBe("newer")
})

it("rejects hook-restaged content before moving HEAD and preserves the original index", async () => {
  const path = makeRepo()
  const file = join(path, "f0.txt")
  writeFileSync(file, "staged")
  git(path, "add", "f0.txt")
  writeFileSync(file, "reviewed")
  const state = await readIndex(path)
  const hooks = join(path, ".git", "custom hooks")
  mkdirSync(hooks)
  git(path, "config", "core.hooksPath", ".git/custom hooks")
  writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\nprintf formatted > f0.txt\ngit add f0.txt\n", { mode: 0o755 })
  writeFileSync(join(hooks, "reference-transaction"), '#!/bin/sh\ncat >> .git/transactions\n', { mode: 0o755 })
  writeFileSync(join(hooks, "post-index-change"), '#!/bin/sh\necho changed >> .git/index-events\n', { mode: 0o755 })
  const preview = await getRepoDiff(path)
  expect(() => readFileSync(join(path, ".git/index-events"))).toThrow(/ENOENT/)
  const commit = async (revision = preview.revision) => commitRepo(path, "review", false, { ...state, revision, scope: "all" })
  expect(await commit()).toMatchObject({ ok: false, message: "index.stale" })
  expect(git(path, "rev-parse", "HEAD").trim()).toBe(state.head)
  expect(git(path, "show", ":f0.txt")).toBe("staged")
  expect(readFileSync(file, "utf8")).toBe("formatted")
  expect(await commit((await readIndex(path)).revision)).toMatchObject({ ok: true })
  expect(git(path, "show", "HEAD:f0.txt")).toBe("formatted")
  expect(readFileSync(join(path, ".git/transactions"), "utf8")).toContain("refs/heads/main")
})
