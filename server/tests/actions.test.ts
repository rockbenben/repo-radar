import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { previewPush } from "../src/commit-push"
import { getRepoStatus, runRepoAction } from "../src/git"
import { cleanupFixtures, git, makeBehindRepo, makeRepo, makeRepoWithUpstream } from "./fixtures"

afterAll(cleanupFixtures)

describe("runRepoAction", () => {
  it("fetch succeeds on a repo with upstream", async () => {
    const r = await runRepoAction(makeRepoWithUpstream(), "fetch")
    expect(r.ok).toBe(true)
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
    expect((await runRepoAction(repo, "pull")).ok).toBe(true)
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
    const r = await runRepoAction(repo, "pull")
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
