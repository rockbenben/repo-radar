import { afterAll, expect, it, onTestFinished, vi } from "vitest"
import { fetchConfig, previewFetch } from "../src/fetch"
import * as gitOps from "../src/git"
import { cleanupFixtures, git, makeBehindRepo, makeRepo } from "./fixtures"

afterAll(cleanupFixtures)

function setup() {
  const bare = git(makeBehindRepo(), "remote", "get-url", "origin").trim()
  git(bare, "branch", "release/a", "main~1")
  git(bare, "branch", "ignored/topic", "main")
  git(bare, "tag", "v1", "main")
  const path = makeRepo()
  git(path, "remote", "add", "origin", bare)
  git(path, "config", "--add", "remote.origin.fetch", "^refs/heads/ignored/*")
  git(path, "config", "fetch.prune", "true")
  git(path, "update-ref", "refs/remotes/origin/keep", "HEAD")
  return { path, bare }
}

it("downloads missing objects and updates only the reviewed branch mappings", async () => {
  const { path, bare } = setup()
  const before = git(path, "rev-parse", "HEAD")
  const preview = await previewFetch(path, "test")
  if ("error" in preview) throw new Error(preview.error)
  expect(preview.refs.map(ref => ref.tracking)).toEqual(["origin/main", "origin/release/a"])
  expect(await gitOps.runRepoAction(path, "fetch", preview.revision)).toMatchObject({ ok: true })
  expect(git(path, "show", "origin/main:a.txt")).toBe("2")
  expect(git(path, "rev-parse", "origin/release/a")).toBe(git(bare, "rev-parse", "main~1"))
  expect(git(path, "rev-parse", "origin/keep")).toBe(before)
  expect(git(path, "rev-parse", "HEAD")).toBe(before)
  expect(git(path, "branch", "-r")).not.toContain("ignored")
  expect(git(path, "tag")).toBe("")
})

it.each(["url", "mapping", "concurrent update"])("does not partially apply a fetch after a mid-transfer %s change", async change => {
  const { path, bare } = setup()
  const preview = await previewFetch(path, "test")
  if ("error" in preview) throw new Error(preview.error)
  const download = gitOps.runGitWithInput
  const spy = vi.spyOn(gitOps, "runGitWithInput").mockImplementationOnce(async (...args) => {
    const result = await download(...args)
    if (change === "url") git(path, "remote", "set-url", "origin", bare + "/.")
    if (change === "mapping") git(path, "config", "--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/remotes/wrong/*")
    if (change === "concurrent update") git(path, "update-ref", "refs/remotes/origin/release/a", "HEAD")
    return result
  })
  onTestFinished(() => spy.mockRestore())
  expect((await gitOps.runRepoAction(path, "fetch", preview.revision)).ok).toBe(false)
  expect(git(path, "show", `${preview.refs[0].head}:a.txt`)).toBe("2")
  expect(git(path, "branch", "-r", "--list", "origin/main", "wrong/*")).toBe("")
  if (change === "concurrent update") expect(git(path, "rev-parse", "origin/release/a")).toBe(git(path, "rev-parse", "HEAD"))
})

it("skips a scheduled fetch when a queued refspec is redirected", async () => {
  const path = makeBehindRepo()
  const checked = await fetchConfig(path)
  if (!checked) throw new Error("missing fetch target")
  git(path, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/other/*")
  expect(await gitOps.fetchRemoteUpstream(path, "main", undefined, checked.key)).toBeNull()
  expect(git(path, "branch", "-r", "--list", "other/*")).toBe("")
})

it("refuses destinations outside remote-tracking branches and ambiguous remotes", async () => {
  const { path, bare } = setup()
  git(path, "config", "--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/heads/*")
  expect(await previewFetch(path, "test")).toEqual({ repoId: "test", error: "fetchUnavailable" })
  git(path, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*")
  git(path, "remote", "set-url", "--add", "origin", bare + "/.")
  expect(await previewFetch(path, "test")).toEqual({ repoId: "test", error: "fetchUnavailable" })
})

it.each(["url", "mapping", "concurrent update"])("protects the tracking branch during pull after a mid-transfer %s change", async change => {
  const { path, bare } = setup()
  git(path, "config", "branch.main.remote", "origin")
  git(path, "config", "branch.main.merge", "refs/heads/main")
  git(path, "update-ref", "refs/remotes/origin/main", "HEAD")
  const before = git(path, "show-ref")
  const preview = await gitOps.previewPull(path, "test")
  if ("error" in preview) throw new Error(preview.error)
  const download = gitOps.runGitWithInput
  const spy = vi.spyOn(gitOps, "runGitWithInput").mockImplementationOnce(async (...args) => {
    const result = await download(...args)
    if (change === "url") git(path, "remote", "set-url", "origin", bare + "/.")
    if (change === "mapping") git(path, "config", "--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/remotes/wrong/*")
    if (change === "concurrent update") git(path, "update-ref", "refs/remotes/origin/main", `${preview.head}~1`)
    return result
  })
  onTestFinished(() => spy.mockRestore())
  const result = await gitOps.runRepoAction(path, "pull", preview.revision)
  expect(git(path, "show", `${preview.head}:a.txt`)).toBe("2")
  if (change === "concurrent update") {
    expect(git(path, "rev-parse", "origin/main")).toBe(git(bare, "rev-parse", "main~1"))
    expect(git(path, "rev-parse", "HEAD")).toBe(git(path, "rev-parse", "origin/keep"))
  } else {
    expect(git(path, "show-ref")).toBe(before)
  }
  expect(result).toEqual({ ok: false, message: "pullChanged" })
})

it.each(["url", "mapping", "concurrent update"])("protects the tracking branch during auto-pull fetch after a mid-transfer %s change", async change => {
  const { path, bare } = setup()
  git(path, "config", "branch.main.remote", "origin")
  git(path, "config", "branch.main.merge", "refs/heads/main")
  git(path, "update-ref", "refs/remotes/origin/main", "HEAD")
  const before = git(path, "show-ref", "--head")
  const preview = await gitOps.previewPull(path, "test")
  if ("error" in preview) throw new Error(preview.error)
  const download = gitOps.runGitWithInput
  const spy = vi.spyOn(gitOps, "runGitWithInput").mockImplementationOnce(async (...args) => {
    const result = await download(...args)
    if (change === "url") git(path, "remote", "set-url", "origin", bare + "/.")
    if (change === "mapping") git(path, "config", "--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/remotes/wrong/*")
    if (change === "concurrent update") git(path, "update-ref", "refs/remotes/origin/main", `${preview.head}~1`)
    return result
  })
  onTestFinished(() => spy.mockRestore())
  expect(await gitOps.fetchRemoteUpstream(path, "main", preview)).toBeNull()
  expect(git(path, "rev-parse", "HEAD")).toBe(git(path, "rev-parse", "origin/keep"))
  if (change === "concurrent update") {
    expect(git(path, "rev-parse", "origin/main")).toBe(git(bare, "rev-parse", "main~1"))
  } else {
    expect(git(path, "show-ref", "--head")).toBe(before)
  }
})

it("rejects a pull preview when the remote config changes during ls-remote", async () => {
  const { path, bare } = setup()
  git(path, "config", "branch.main.remote", "origin")
  git(path, "config", "branch.main.merge", "refs/heads/main")
  const original = gitOps.runGit
  let mutated = false
  const spy = vi.spyOn(gitOps, "runGit").mockImplementation(async (cwd, args, ...rest) => {
    const result = await original(cwd, args, ...rest)
    if (!mutated && args[0] === "ls-remote") {
      mutated = true
      git(path, "remote", "set-url", "origin", bare + "/.")
    }
    return result
  })
  onTestFinished(() => spy.mockRestore())
  expect(await gitOps.previewPull(path, "test")).toEqual({ repoId: "test", error: "pullUnavailable" })
  expect(mutated).toBe(true)
})

it("returns unavailable previews instead of throwing when a repo has no remotes", async () => {
  const empty = makeRepo()
  expect(await previewFetch(empty, "test")).toEqual({ repoId: "test", error: "fetchUnavailable" })
  expect(await gitOps.previewPull(empty, "test")).toEqual({ repoId: "test", error: "pullUnavailable" })
})

it("fetches reviewed mappings when HEAD is detached", async () => {
  const { path, bare } = setup()
  git(path, "checkout", "--detach", "HEAD")
  const preview = await previewFetch(path, "test")
  if ("error" in preview) throw new Error(preview.error)
  expect(await gitOps.runRepoAction(path, "fetch", preview.revision)).toMatchObject({ ok: true })
  expect(git(path, "rev-parse", "origin/main")).toBe(git(bare, "rev-parse", "main"))
})

it("rejects a non-fast-forward update for a non-forced fetch refspec", async () => {
  const { path, bare } = setup()
  git(path, "config", "--replace-all", "remote.origin.fetch", "refs/heads/*:refs/remotes/origin/*")
  const first = await previewFetch(path, "test")
  if ("error" in first) throw new Error(first.error)
  expect(await gitOps.runRepoAction(path, "fetch", first.revision)).toMatchObject({ ok: true })
  const oldTip = git(path, "rev-parse", "origin/main").trim()
  git(bare, "update-ref", "refs/heads/main", "main~1")
  const second = await previewFetch(path, "test")
  if ("error" in second) throw new Error(second.error)
  const result = await gitOps.runRepoAction(path, "fetch", second.revision)
  expect(result.ok).toBe(false)
  expect(result.message).toMatch(/non-fast-forward/i)
  expect(git(path, "rev-parse", "origin/main").trim()).toBe(oldTip)
})

it("returns fetchUnavailable for unreachable previews and reports git errors on fetch failure", async () => {
  const { path, bare } = setup()
  const preview = await previewFetch(path, "test")
  if ("error" in preview) throw new Error(preview.error)
  git(path, "remote", "set-url", "origin", bare + "-missing")
  expect(await previewFetch(path, "test")).toEqual({ repoId: "test", error: "fetchUnavailable" })
  const broken = await previewFetch(path, "test")
  expect(broken).toEqual({ repoId: "test", error: "fetchUnavailable" })
  const origRun = gitOps.runGitWithInput
  const spy = vi.spyOn(gitOps, "runGitWithInput").mockRejectedValueOnce(new gitOps.GitError("git fetch failed", "fatal: could not read from remote repository"))
  onTestFinished(() => spy.mockRestore())
  git(path, "remote", "set-url", "origin", bare)
  const fresh = await previewFetch(path, "test")
  if ("error" in fresh) throw new Error(fresh.error)
  const failed = await gitOps.runRepoAction(path, "fetch", fresh.revision)
  expect(failed.ok).toBe(false)
  expect(failed.message).toContain("could not read from remote repository")
  void origRun
})
