import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, expect, it } from "vitest"
import { mergeBranch, previewMerge } from "../src/branch-merge"
import { cleanupFixtures, git, makeRepo } from "./fixtures"

afterAll(cleanupFixtures)

function prepare() {
  const repo = makeRepo()
  git(repo, "switch", "-q", "-c", "feature")
  writeFileSync(join(repo, "f0.txt"), "incoming")
  git(repo, "commit", "-am", "feature")
  git(repo, "switch", "-q", "main")
  const head = () => git(repo, "rev-parse", "HEAD").trim()
  const merge = () => mergeBranch(repo, { source: "feature", target: "main", head: head() })
  return { repo, head, merge }
}

it("fast-forwards once and reports subsequent merges as current", async () => {
  const { repo, head, merge } = prepare()
  const request = { source: "feature", target: "main", head: head() }
  const preview = await previewMerge(repo, request)
  expect(preview).toEqual({ tip: git(repo, "rev-parse", "feature").trim() })
  expect(await merge()).toEqual({ ok: true, message: "merge.fastForward" })
  expect(head()).toBe(git(repo, "rev-parse", "feature").trim())
  expect(await merge()).toEqual({ ok: true, message: "merge.current" })
})

it("leaves divergent merge results staged for explicit review and commit", async () => {
  const { repo, head, merge } = prepare()
  writeFileSync(join(repo, "other.txt"), "local")
  git(repo, "add", "other.txt")
  git(repo, "commit", "-m", "local")
  const before = head()
  expect(await merge()).toEqual({ ok: true, message: "merge.pending" })
  expect(head()).toBe(before)
  expect(git(repo, "rev-parse", "MERGE_HEAD")).toBe(git(repo, "rev-parse", "feature"))
  expect(git(repo, "diff", "--cached", "--name-only").trim()).toBe("f0.txt")
})

it("reports conflicts without choosing a side or changing HEAD", async () => {
  const { repo, head, merge } = prepare()
  writeFileSync(join(repo, "f0.txt"), "local")
  git(repo, "commit", "-am", "local")
  const before = head()
  const preview = await previewMerge(repo, { source: "feature", target: "main", head: before })
  expect(preview).toEqual({ tip: git(repo, "rev-parse", "feature").trim() })
  expect(git(repo, "status", "--porcelain")).toBe("")
  expect(await merge()).toEqual({ ok: false, message: "merge.conflict" })
  expect(head()).toBe(before)
  expect(git(repo, "diff", "--name-only", "--diff-filter=U").trim()).toBe("f0.txt")
  expect(readFileSync(join(repo, "f0.txt"), "utf8")).toMatch(/local[\s\S]*incoming/)
})

it("rejects arbitrary revisions, stale selections, local edits and unfinished operations", async () => {
  const { repo, head, merge } = prepare()
  const before = head()
  const valid = { source: "feature", target: "main", head: before }
  for (const patch of [{ source: "feature~1" }, { source: "--abort" }, { target: "other" }, { head: "old" }]) {
    expect(await mergeBranch(repo, { ...valid, ...patch })).toEqual({ ok: false, message: "merge.blocked" })
  }
  mkdirSync(join(repo, ".git", "rebase-merge"))
  expect(await merge()).toEqual({ ok: false, message: "merge.blocked" })
  expect(head()).toBe(before)
  const dirty = prepare()
  writeFileSync(join(dirty.repo, "other.txt"), "local")
  expect(await dirty.merge()).toEqual({ ok: false, message: "merge.blocked" })
  expect(readFileSync(join(dirty.repo, "other.txt"), "utf8")).toBe("local")
})

function diverged() {
  const state = prepare()
  const { repo, head } = state
  writeFileSync(join(repo, "other.txt"), "local")
  git(repo, "add", "other.txt")
  git(repo, "commit", "-m", "local")
  return { ...state, request: { source: "feature", target: "main", head: head() } }
}

it.each([true, false])("protects the preview from a merge hook (restages: %s)", async restage => {
  const { repo, head, request } = diverged()
  const hooks = join(repo, ".git", "merge hooks")
  mkdirSync(hooks)
  git(repo, "config", "core.hooksPath", ".git/merge hooks")
  writeFileSync(join(hooks, "pre-merge-commit"), `#!/bin/sh
printf changed > f0.txt
${restage ? "git add f0.txt" : ""}
`, { mode: 0o755 })
  const preview = await previewMerge(repo, request)
  expect(preview?.diff).toContain("+incoming")
  expect(preview?.tree).toBeTruthy()
  expect(git(repo, "status", "--porcelain")).toBe("")
  const result = await mergeBranch(repo, { ...request, ...preview })
  expect(readFileSync(join(repo, "f0.txt"), "utf8")).toBe("changed")
  if (restage) {
    expect(result).toEqual({ ok: false, message: "merge.changed" })
    expect(head()).toBe(request.head)
    expect(git(repo, "rev-parse", "MERGE_HEAD").trim()).toBe(preview?.tip)
    expect(git(repo, "write-tree").trim()).toBe(preview?.tree)
  } else {
    expect(result).toEqual({ ok: true, message: "merge.committed" })
    expect(git(repo, "rev-parse", "HEAD^{tree}").trim()).toBe(preview?.tree)
    expect(git(repo, "show", "-s", "--format=%P").trim()).toBe(`${request.head} ${preview?.tip}`)
  }
})

it("rejects outdated merge previews before changing the worktree", async () => {
  const { repo, head, request } = diverged()
  const preview = await previewMerge(repo, request)
  expect((await mergeBranch(repo, { ...request, ...preview, tree: request.head })).message).toBe("merge.stale")
  git(repo, "branch", "-f", "feature", "HEAD")
  expect((await mergeBranch(repo, { ...request, ...preview })).message).toBe("merge.stale")
  expect(head()).toBe(request.head)
  expect(git(repo, "status", "--porcelain")).toBe("")
})

it("honors a merge hook veto without committing or discarding the pending merge", async () => {
  const { repo, head, request } = diverged()
  const preview = await previewMerge(repo, request)
  git(repo, "config", "core.hooksPath", ".git/hooks")
  writeFileSync(join(repo, ".git/hooks/pre-merge-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  expect(await mergeBranch(repo, { ...request, ...preview })).toEqual({ ok: false, message: "merge.changed" })
  expect(head()).toBe(request.head)
  expect(git(repo, "rev-parse", "MERGE_HEAD").trim()).toBe(preview?.tip)
  expect(git(repo, "write-tree").trim()).toBe(preview?.tree)
})

it("does not run pre-commit during auto-merge when no pre-merge-commit hook exists", async () => {
  const { repo, head, request } = diverged()
  const preview = await previewMerge(repo, request)
  const hooks = join(repo, ".git", "hooks")
  git(repo, "config", "core.hooksPath", ".git/hooks")
  writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  expect(await mergeBranch(repo, { ...request, ...preview })).toEqual({ ok: true, message: "merge.committed" })
  expect(git(repo, "rev-parse", "HEAD^{tree}").trim()).toBe(preview?.tree)
  expect(git(repo, "show", "-s", "--format=%P").trim()).toBe(`${request.head} ${preview?.tip}`)
  expect(head()).not.toBe(request.head)
})
