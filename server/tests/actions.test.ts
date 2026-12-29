import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { previewPush } from "../src/commit-push"
import { previewFetch } from "../src/fetch"
import { getRepoStatus, previewPull, runRepoAction } from "../src/git"
import { cleanupFixtures, git, makeBehindRepo, makeRepo, makeRepoWithUpstream } from "./fixtures"

afterAll(cleanupFixtures)

describe("runRepoAction", () => {
  it("fetch succeeds on a repo with upstream", async () => {
    const repo = makeBehindRepo()
    const tip = git(repo, "rev-parse", "origin/main")
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")
    const preview = await previewFetch(repo, "test")
    if ("error" in preview) throw new Error(preview.error)
    expect(await runRepoAction(repo, "fetch", preview.revision)).toMatchObject({ ok: true })
    expect(git(repo, "rev-parse", "origin/main")).toBe(tip)
  })

  it("push clears ahead count", async () => {
    const repo = makeRepoWithUpstream() // ahead=1
    expect((await runRepoAction(repo, "push")).ok).toBe(false)
    const preview = await previewPush(repo, "test")
    if ("error" in preview) throw new Error(preview.error)
    expect((await runRepoAction(repo, "push", preview.revision)).ok).toBe(true)
    expect((await getRepoStatus(repo)).ahead).toBe(0)
  })

  it("pull --ff-only clears behind count", async () => {
    const repo = makeBehindRepo() // behind=1
    expect((await getRepoStatus(repo)).behind).toBe(1)
    expect((await runRepoAction(repo, "pull", await reviewPull(repo))).ok).toBe(true)
    expect((await getRepoStatus(repo)).behind).toBe(0)
  })

  it("returns ok:false with message instead of throwing (no remote)", async () => {
    const r = await runRepoAction(makeRepo(), "push")
    expect(r.ok).toBe(false)
    expect(r.message.length).toBeGreaterThan(0)
  })

  it("pull on a diverged repo fails with git's own stderr message", async () => {
    const repo = makeBehindRepo() // behind=1
    writeFileSync(join(repo, "local-only.txt"), "local")
    git(repo, "add", "-A")
    git(repo, "commit", "-m", "local commit")
    const r = await runRepoAction(repo, "pull", await reviewPull(repo))
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/fast-forward/i)
  })
})

it.each(["switch", "advance", "remote", "destination"])("skips a push when %s changes the reviewed target", async change => {
  const path = makeRepoWithUpstream()
  const bare = git(path, "remote", "get-url", "origin").trim()
  const before = git(bare, "show-ref")
  const preview = await previewPush(path, "test")
  if ("error" in preview) throw new Error(preview.error)
  expect(preview).toMatchObject({ branch: "main", remote: "origin", destination: "main", head: git(path, "rev-parse", "HEAD").trim() })
  if (change === "switch") git(path, "switch", "-qc", "other")
  if (change === "advance") git(path, "commit", "--allow-empty", "-m", "unexpected")
  if (change === "remote") git(path, "remote", "set-url", "--push", "origin", bare + "/.")
  if (change === "destination") git(path, "config", "remote.origin.push", "HEAD:refs/heads/other")
  expect(await runRepoAction(path, "push", preview.revision)).toEqual({ ok: false, message: "pushChanged" })
  expect(git(bare, "show-ref")).toBe(before)
})

async function reviewPull(path: string) {
  const preview = await previewPull(path, "test")
  if ("error" in preview) throw new Error(preview.error)
  return preview.revision
}

it.each(["switch", "advance", "url", "source", "tip", "multiple"])("blocks a pull after a change to %s", async change => {
  const path = makeBehindRepo()
  const bare = git(path, "remote", "get-url", "origin").trim()
  const revision = await reviewPull(path)
  if (change === "switch") {
    git(path, "switch", "-qc", "other")
    git(path, "branch", "--set-upstream-to=origin/main")
  }
  if (change === "advance") git(path, "commit", "--allow-empty", "-m", "local")
  if (change === "url") git(path, "remote", "set-url", "origin", bare + "/.")
  if (change === "source") {
    git(bare, "branch", "other", "main")
    git(path, "config", "branch.main.merge", "refs/heads/other")
  }
  if (change === "tip") git(bare, "update-ref", "refs/heads/main", "main~1")
  if (change === "multiple") git(path, "config", "--add", "branch.main.merge", "refs/heads/other")
  const before = git(path, "show-ref", "--head")
  expect(await runRepoAction(path, "pull", revision)).toEqual({ ok: false, message: "pullChanged" })
  expect(git(path, "show-ref", "--head")).toBe(before)
})

it("rechecks the upstream after a fetch hook changes it", async () => {
  const path = makeBehindRepo()
  const before = git(path, "rev-parse", "HEAD")
  git(path, "update-ref", "refs/remotes/origin/main", "HEAD")
  const revision = await reviewPull(path)
  git(path, "config", "core.hooksPath", ".git/test-hooks")
  const dir = join(path, ".git", "test-hooks")
  mkdirSync(dir)
  writeFileSync(join(dir, "reference-transaction"), `#!/bin/sh
if test "$1" = committed; then git config branch.main.merge refs/heads/other; fi
`, { mode: 0o755 })
  expect(await runRepoAction(path, "pull", revision)).toEqual({ ok: false, message: "pullChanged" })
  expect(git(path, "config", "branch.main.merge").trim()).toBe("refs/heads/other")
  expect(git(path, "rev-parse", "HEAD")).toBe(before)
})
