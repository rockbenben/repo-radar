import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, expect, it } from "vitest"
import { mergeBranch } from "../src/branch-merge"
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
