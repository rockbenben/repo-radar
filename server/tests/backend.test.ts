import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { createBackend, createRescanScheduler, createStructureRescan, INBOX_REFRESH_MS, type Backend } from "../src/backend"
import { DEFAULT_CONFIG, loadConfig, saveConfig } from "../src/config"
import * as gitOps from "../src/git"
import * as github from "../src/github"
import { drainRepoLocks, pendingRepoOps } from "../src/queue"
import type { RepoStatus, WorklogExportStatus, WorklogResponse } from "../src/types"
import { RepoWatcher } from "../src/watcher"
import * as worklog from "../src/worklog"
import { cleanupFixtures, git, makeBehindRepo, makeRepo, makeRepoWithDates } from "./fixtures"

/** 手动可控的 promise，精确摆出「上一轮还没结束/还没开跑」的时序——与 serial.test.ts 同一手法 */
function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

// 端口不能写死：除了「撞上本机正在跑的实例」，Windows 上还有更隐蔽的一种——Hyper-V/WSL2 的
// WinNAT 会成段预留高位端口，落在区间里的端口 bind 直接 EACCES（本仓库这次的启动故障就是
// 旧的默认端口 7420 被圈进 7420–7519）。让系统给一个当下确实可用的端口，测试才在任何机器上都成立
let PORT = 0
beforeAll(async () => {
  const probe = createServer()
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r))
  PORT = (probe.address() as AddressInfo).port
  await new Promise((r) => probe.close(r))
})

let running: Backend[] = []
let dirs: string[] = []
let squatters: Server[] = []

function opts() {
  const dir = mkdtempSync(join(tmpdir(), "rr-backend-"))
  dirs.push(dir)
  return { configFile: join(dir, "config.json"), staticRoot: dir, version: "9.9.9", port: PORT }
}

afterEach(async () => {
  for (const b of running.splice(0)) await b.stop()
  vi.useRealTimers()
  for (const s of squatters.splice(0)) await new Promise((r) => s.close(r))
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 3 })
  cleanupFixtures()
})

function track(b: Backend): Backend {
  running.push(b)
  return b
}

/** 等启动扫描（force=true 的第一轮）真正落定。轮询预算按 vitest 的 testTimeout（30s）走而不是
 *  写死几秒：CI 负载高时启动扫描要跑真 git，写死会变成一条偶发红线，而超时本来就有兜底 */
async function waitForFirstScan(b: Backend): Promise<void> {
  let last: string | null = null
  for (let i = 0; i < 500 && last === null; i++) {
    await new Promise((r) => setTimeout(r, 50))
    const s = (await (await fetch(`http://127.0.0.1:${b.port}/api/scan`)).json()) as { lastScanAt: string | null }
    last = s.lastScanAt
  }
  expect(last).not.toBeNull()
}

describe("createBackend", () => {
  it("serves live worklog dates after restarting with a saved configuration and changed history", async () => {
    const options = { ...opts(), port: 0 }
    const repo = makeRepoWithDates(["2026-07-10T12:00:00", "2026-07-11T12:00:00"])
    saveConfig(options.configFile, { ...DEFAULT_CONFIG, manualRepos: [repo], autoWatch: false, autoScanMinutes: 0 })
    const read = async () => {
      const backend = track(createBackend(options))
      await backend.start()
      await waitForFirstScan(backend)
      const response = await fetch(`http://127.0.0.1:${backend.port}/api/worklog?since=2026-07-10&until=2026-07-11`)
      expect(response.status).toBe(200)
      const body = await response.json() as WorklogResponse
      await backend.stop()
      expect(body.failed).toEqual([])
      return body.commits.map(c => c.subject)
    }
    expect(await read()).toEqual(["c1", "c0"])
    expect(existsSync(join(dirname(options.configFile), "worklog-index.sqlite"))).toBe(true)
    git(repo, "reset", "--hard", "HEAD~1")
    expect(await read()).toEqual(["c0"])
  })

  it("exports the worklog after scanning and on schedule, and applies destination and interval changes", async () => {
    const options = { ...opts(), port: 0 }
    const repo = makeRepoWithDates(["2026-07-01T12:00:00", "2026-07-02T12:00:00", "2026-07-31T12:00:00"])
    const config = { ...DEFAULT_CONFIG, manualRepos: [repo], autoScanMinutes: 0, worklogExportMinutes: 5 }
    saveConfig(options.configFile, config)
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] })
    vi.setSystemTime(new Date(2026, 6, 31, 15))
    const backend = track(createBackend(options))
    await backend.start()
    const api = "http://127.0.0.1:" + backend.port + "/api"
    const update = (patch: Partial<typeof config>) => fetch(api + "/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    })
    const snapshot = (file: string) => JSON.parse(readFileSync(file, "utf8"))
    const defaultFile = join(dirname(options.configFile), "worklog.json")
    await waitForFirstScan(backend)
    await vi.waitFor(() => expect(snapshot(defaultFile)).toMatchObject({
      format: "repo-radar-worklog",
      schemaVersion: 1,
      since: "2026-07-02",
      until: "2026-07-31",
      failed: [],
    }), { timeout: 10_000 })
    const firstArchivedMonth = join(dirname(defaultFile), "archive", "2026", "07", "2026-07-01.json")
    await vi.waitFor(() => expect(snapshot(firstArchivedMonth).commits).toHaveLength(1), { timeout: 10_000 })
    const first = snapshot(defaultFile)
    const response = await fetch(api + "/worklog?since=" + first.since + "&until=" + first.until)
    const requested = (await response.json()) as WorklogResponse
    expect(first.commits).toEqual(requested.commits)
    expect(first.commits).toHaveLength(2)

    vi.advanceTimersByTime(5 * 60_000)
    await vi.waitFor(() => expect(snapshot(defaultFile).exportedAt).not.toBe(first.exportedAt), { timeout: 10_000 })
    const lastDefault = readFileSync(defaultFile, "utf8")

    const invalidPath = await update({ worklogExportPath: "relative.json" })
    expect(invalidPath.status).toBe(400)
    expect(await invalidPath.json()).toMatchObject({ field: "worklogExportPath" })
    const custom = join(dirname(defaultFile), "nested", "my-worklog.json")
    expect((await update({ worklogExportPath: custom, worklogExportMinutes: 1 })).status).toBe(200)
    await vi.waitFor(() => expect(snapshot(custom).commits).toEqual(first.commits), { timeout: 10_000 })
    const customDaily = join(dirname(custom), "archive", "2026", "07", "2026-07-31.json")
    await vi.waitFor(() => expect(snapshot(customDaily).commits).toHaveLength(1), { timeout: 10_000 })

    expect(loadConfig(options.configFile).worklogExportPath).toBe(custom)
    const unrelated = join(dirname(defaultFile), "unrelated.json")
    writeFileSync(unrelated, '{"keep":true}')
    const logged = vi.spyOn(console, "log").mockImplementation(() => {})
    try {
      expect((await update({ worklogExportPath: unrelated })).status).toBe(200)
      await vi.waitFor(() => expect(logged).toHaveBeenCalledWith(expect.stringContaining("Destination already exists")), { timeout: 10_000 })
    } finally {
      logged.mockRestore()
    }
    expect(readFileSync(unrelated, "utf8")).toBe('{"keep":true}')
    expect(readFileSync(defaultFile, "utf8")).toBe(lastDefault)
    expect(loadConfig(options.configFile).worklogExportPath).toBe(unrelated)
    const timersBeforeDisable = vi.getTimerCount()

    const lastCustom = readFileSync(custom, "utf8")
    expect((await update({ worklogExportPath: custom, worklogExportMinutes: 0 })).status).toBe(200)
    vi.advanceTimersByTime(10 * 60_000)
    expect(vi.getTimerCount()).toBe(timersBeforeDisable - 1)
    expect(readFileSync(custom, "utf8")).toBe(lastCustom)
  })

  it("backfills daily archives across long shutdowns and preserves previously archived days", async () => {
    const options = { ...opts(), port: 0 }
    const repo = makeRepoWithDates(["2026-06-01T12:00:00", "2026-07-02T12:00:00", "2026-08-02T12:00:00", "2026-09-10T12:00:00"])
    saveConfig(options.configFile, { ...DEFAULT_CONFIG, manualRepos: [repo], autoScanMinutes: 0, worklogExportMinutes: 60 })
    const dir = dirname(options.configFile)
    const pathFor = (day: string) => join(dir, "archive", day.slice(0, 4), day.slice(5, 7), day + ".json")
    const daily = (day: string) => JSON.parse(readFileSync(pathFor(day), "utf8")) as WorklogResponse
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(2026, 6, 31, 15))
    const initial = track(createBackend(options))
    await initial.start()
    await vi.waitFor(() => expect(daily("2026-07-01").commits).toEqual([]), { timeout: 10_000 })
    expect(daily("2026-06-01").commits).toHaveLength(1)
    expect(daily("2026-07-31").commits).toEqual([])
    const preserved = readFileSync(pathFor("2026-07-02"), "utf8")
    await initial.stop()
    rmSync(pathFor("2026-06-01"))

    vi.setSystemTime(new Date(2026, 8, 10, 15))
    await track(createBackend(options)).start()
    await vi.waitFor(() => expect(daily("2026-08-11").commits).toEqual([]), { timeout: 10_000 })
    expect(daily("2026-06-01").commits).toHaveLength(1)
    expect(readFileSync(pathFor("2026-07-02"), "utf8")).toBe(preserved)
    expect(daily("2026-08-02")).toMatchObject({
      since: "2026-08-02",
      until: "2026-08-02",
      failed: [],
      commits: [expect.objectContaining({ day: "2026-08-02" })],
    })
    expect(daily("2026-09-10").commits).toHaveLength(1)
    const recent = JSON.parse(readFileSync(join(dir, "worklog.json"), "utf8")) as WorklogResponse
    expect(recent.since).toBe("2026-08-12")
    expect(recent.commits.map((commit) => commit.day)).toEqual(["2026-09-10"])
  })

  it("shows missing export dates, runs on demand with scheduling off and remembers outcomes after restart", async () => {
    const options = { ...opts(), port: 0 }
    const repo = makeRepoWithDates(["2026-07-14T12:00:00", "2026-07-15T12:00:00"])
    const file = join(dirname(options.configFile), "custom", "snapshot.json")
    const archiveDir = join(dirname(file), "archive")
    const yesterday = join(archiveDir, "2026", "07", "2026-07-14.json")
    const today = join(archiveDir, "2026", "07", "2026-07-15.json")
    saveConfig(options.configFile, { ...DEFAULT_CONFIG, manualRepos: [repo], autoScanMinutes: 0, worklogExportPath: file })
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(2026, 6, 15, 15))

    const backend = track(createBackend(options))
    await backend.start()
    await waitForFirstScan(backend)
    const url = (port: number) => `http://127.0.0.1:${port}/api/worklog/export`
    const status = async (port = backend.port) => (await (await fetch(url(port))).json()) as WorklogExportStatus
    const run = async () => (await (await fetch(url(backend.port), { method: "POST" })).json()) as {
      success: boolean
      status: WorklogExportStatus
    }

    expect(await status()).toMatchObject({ archiveDir, ready: true, running: false, lastSuccessAt: null, lastFailure: null })
    expect((await status()).pendingDates).toContain("2026-07-15")
    expect(existsSync(archiveDir)).toBe(false)
    const first = await run()
    expect(first.success).toBe(true)
    expect(first.status).toMatchObject({ pendingDates: [], lastSuccessAt: new Date().toISOString() })
    expect(JSON.parse(readFileSync(today, "utf8")).commits).toHaveLength(1)

    // Simulate a deleted day and a destination that cannot be replaced.
    rmSync(yesterday)
    rmSync(today)
    mkdirSync(today)
    vi.setSystemTime(new Date(2026, 6, 15, 16))
    const broken = await run()
    expect(broken.success).toBe(false)
    expect(broken.status).toMatchObject({
      pendingDates: ["2026-07-15"],
      lastSuccessAt: first.status.lastSuccessAt,
      lastFailure: { at: new Date().toISOString(), reason: expect.stringContaining("2026-07-15") },
    })
    expect(existsSync(yesterday)).toBe(true)

    rmdirSync(today)
    vi.setSystemTime(new Date(2026, 6, 15, 17))
    const original = worklog.queryWorklog
    const query = vi.spyOn(worklog, "queryWorklog")
    const entered = deferred<void>()
    const release = deferred<void>()
    query.mockImplementationOnce(async (...args) => {
      entered.resolve()
      await release.promise
      return original(...args)
    })
    let retried: Awaited<ReturnType<typeof run>>
    try {
      const request = run()
      await entered.promise
      expect((await status()).running).toBe(true)
      release.resolve()
      retried = await request
      expect(query).toHaveBeenCalledTimes(1)
    } finally {
      release.resolve()
      query.mockRestore()
    }
    expect(retried.success).toBe(true)
    expect(retried.status).toMatchObject({
      pendingDates: [],
      running: false,
      lastSuccessAt: new Date().toISOString(),
      lastFailure: broken.status.lastFailure,
    })
    await backend.stop()
    const restarted = track(createBackend(options))
    await restarted.start()
    await waitForFirstScan(restarted)
    expect(await status(restarted.port)).toEqual(retried.status)
  })

  it("coalesces GitHub copies, backs off after failure and keeps manual refresh immediate", async () => {
    const o = { ...opts(), port: 0 }
    const first = makeRepo()
    const second = makeRepo()
    git(first, "remote", "add", "origin", "https://github.com/example/project.git")
    git(second, "remote", "add", "origin", "git@github.com:Example/Project.git")
    saveConfig(o.configFile, { ...DEFAULT_CONFIG, manualRepos: [first, second], autoScanMinutes: 0 })
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] })
    const snapshot = { prs: 3, issues: 1, ciFailed: false, byViewer: true }
    const getInbox = vi.spyOn(github, "getGithubInbox").mockResolvedValueOnce(null).mockResolvedValue(snapshot)
    vi.spyOn(github, "getGithubDescription").mockResolvedValue({ description: "" })
    vi.spyOn(github, "ghAvailable").mockResolvedValue(true)
    vi.spyOn(github, "ghLoggedIn").mockResolvedValue(true)
    try {
      const b = track(createBackend(o))
      await b.start()
      const base = `http://127.0.0.1:${b.port}`
      await vi.waitFor(() => expect(getInbox).toHaveBeenCalledTimes(1), { timeout: 10_000 })
      expect((await fetch(`${base}/api/scan`, { method: "POST" })).status).toBe(200)
      expect(getInbox).toHaveBeenCalledTimes(1)

      const manual = await fetch(`${base}/api/github/refresh`, { method: "POST" })
      expect(manual.status).toBe(200)
      expect(await manual.json()).toEqual({ ok: true })
      expect(getInbox).toHaveBeenCalledTimes(2)
      const copies = await (await fetch(`${base}/api/repos`)).json() as RepoStatus[]
      expect(copies.map((repo) => repo.githubInbox)).toEqual([
        expect.objectContaining(snapshot), expect.objectContaining(snapshot),
      ])
      vi.advanceTimersByTime(INBOX_REFRESH_MS)
      await vi.waitFor(() => expect(getInbox).toHaveBeenCalledTimes(3), { timeout: 10_000 })
      await b.stop()
    } finally {
      vi.restoreAllMocks()
    }
  })

  it("applies global and repository auto-pull settings only to clean, behind branches", async () => {
    const o = { ...opts(), port: 0 }
    const first = makeBehindRepo()
    const second = makeBehindRepo()
    const firstUpstream = git(first, "rev-parse", "@{upstream}").trim()
    git(first, "update-ref", "refs/remotes/origin/main", "HEAD")
    saveConfig(o.configFile, { ...DEFAULT_CONFIG, manualRepos: [first, second], autoScanMinutes: 0, autoFetchMinutes: 1 })
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const b = track(createBackend(o))
    await b.start()
    const base = `http://127.0.0.1:${b.port}`
    async function scan(): Promise<RepoStatus[]> {
      const res = await fetch(`${base}/api/scan`, { method: "POST" })
      expect(res.status).toBe(200)
      return (await res.json()) as RepoStatus[]
    }
    async function repos(): Promise<RepoStatus[]> {
      const res = await fetch(`${base}/api/repos`)
      expect(res.status).toBe(200)
      return (await res.json()) as RepoStatus[]
    }
    async function refreshRemotes() {
      vi.advanceTimersByTime(60_000)
      // The timer schedules real Git children. Wait for this round to finish before inspecting its files.
      expect(pendingRepoOps()).toBeGreaterThan(0)
      expect(await drainRepoLocks(30_000)).toBe(true)
    }
    const send = (path: string, method: "PUT" | "PATCH", autoPull: boolean | null) =>
      fetch(`${base}${path}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoPull }),
      })

    const initial = await scan()
    expect(initial.find((r) => r.path === first)?.behind).toBe(0) // The new commit is visible only on the remote.
    expect(initial.find((r) => r.path === second)?.behind).toBe(1)
    const firstMeta = `/api/repos/${initial.find((r) => r.path === first)?.id}/meta`
    const secondMeta = `/api/repos/${initial.find((r) => r.path === second)?.id}/meta`

    expect((await send(firstMeta, "PATCH", true)).status).toBe(200)
    writeFileSync(join(first, "draft.txt"), "local work")
    await refreshRemotes()
    expect((await repos()).find((r) => r.path === first)).toMatchObject({ behind: 1, autoPull: true })
    expect(readFileSync(join(first, "draft.txt"), "utf8")).toBe("local work")
    expect(readFileSync(join(first, "a.txt"), "utf8")).toBe("1")
    rmSync(join(first, "draft.txt"))

    await refreshRemotes()
    const enabled = await repos()
    expect(enabled.find((r) => r.path === first)).toMatchObject({ behind: 0, autoPull: true, lastCommit: { hash: firstUpstream } })
    expect(enabled.find((r) => r.path === second)).toMatchObject({ behind: 1, autoPull: null })
    expect(readFileSync(join(first, "a.txt"), "utf8")).toBe("2")

    expect((await send(secondMeta, "PATCH", false)).status).toBe(200)
    expect((await send("/api/config", "PUT", true)).status).toBe(200)
    git(second, "update-ref", "refs/remotes/origin/main", "HEAD")
    expect((await scan()).find((r) => r.path === second)).toMatchObject({ behind: 0, autoPull: false })
    await refreshRemotes()
    expect((await repos()).find((r) => r.path === second)).toMatchObject({ behind: 1, autoPull: false })

    expect((await send(secondMeta, "PATCH", null)).status).toBe(200)
    await refreshRemotes()
    expect((await repos()).find((r) => r.path === second)).toMatchObject({ behind: 0, autoPull: null })
    expect(readFileSync(join(second, "a.txt"), "utf8")).toBe("2")

    writeFileSync(join(first, "local.env"), "remote version")
    git(first, "add", "-f", "local.env")
    git(first, "commit", "-m", "track local.env upstream")
    git(first, "push")
    git(first, "reset", "--hard", "HEAD~1")
    git(first, "update-ref", "refs/remotes/origin/main", "HEAD")
    writeFileSync(join(first, ".git", "info", "exclude"), "local.env\n")
    writeFileSync(join(first, "local.env"), "ignored local version")
    await refreshRemotes()
    expect((await repos()).find((r) => r.path === first)).toMatchObject({ behind: 1, autoPull: true })
    expect(readFileSync(join(first, "local.env"), "utf8")).toBe("ignored local version")
  }, 120_000) // Five fetch rounds against two real repositories on shared Windows runners.

  it("skips a scheduled fast-forward when the remote URL changes during fetch and retries next tick", async () => {
    const o = { ...opts(), port: 0 }
    const repo = makeBehindRepo()
    const before = git(repo, "rev-parse", "HEAD").trim()
    const tip = git(repo, "rev-parse", "origin/main").trim()
    const url = git(repo, "config", "remote.origin.url").trim()
    git(repo, "update-ref", "refs/remotes/origin/main", before)
    git(repo, "config", "core.hooksPath", ".git/test-hooks")
    const dir = join(repo, ".git", "test-hooks")
    mkdirSync(dir)
    writeFileSync(join(dir, "reference-transaction"), `#!/bin/sh
if test "$1" = committed && grep -q ' refs/remotes/origin/main$'; then
  git config remote.origin.url "$(git config remote.origin.url)/."
fi
`, { mode: 0o755 })
    saveConfig(o.configFile, { ...DEFAULT_CONFIG, manualRepos: [repo], autoPull: true, autoScanMinutes: 0, autoFetchMinutes: 1 })
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const b = track(createBackend(o))
    await b.start()
    await waitForFirstScan(b)
    async function tick() {
      vi.advanceTimersByTime(60_000)
      expect(await drainRepoLocks(30_000)).toBe(true)
      const res = await fetch(`http://127.0.0.1:${b.port}/api/repos`)
      return (await res.json() as RepoStatus[])[0]
    }

    const skipped = await tick()
    expect(git(repo, "config", "remote.origin.url").trim()).toBe(`${url}/.`)
    expect(git(repo, "rev-parse", "origin/main").trim()).toBe(tip)
    expect(git(repo, "rev-parse", "HEAD").trim()).toBe(before)
    expect(skipped).toMatchObject({ behind: 1, lastCommit: { hash: before } })
    expect(await tick()).toMatchObject({ behind: 0, lastCommit: { hash: tip } })
    expect(git(repo, "rev-parse", "HEAD").trim()).toBe(tip)
  }, 90_000)

  it.each(["url", "mapping"])("skips a scheduled tracking-branch update when the remote %s changes during auto-pull fetch", async change => {
    const o = { ...opts(), port: 0 }
    const repo = makeBehindRepo()
    const before = git(repo, "rev-parse", "HEAD").trim()
    const url = git(repo, "config", "remote.origin.url").trim()
    git(repo, "update-ref", "refs/remotes/origin/main", before)
    const download = gitOps.runGitWithInput
    let mutated = false
    const spy = vi.spyOn(gitOps, "runGitWithInput").mockImplementation(async (cwd, args, ...rest) => {
      const result = await download(cwd, args, ...rest)
      if (!mutated && args[0] === "fetch") {
        mutated = true
        if (change === "url") git(repo, "remote", "set-url", "origin", `${url}/.`)
        else git(repo, "config", "--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/remotes/wrong/*")
      }
      return result
    })
    onTestFinished(() => spy.mockRestore())
    saveConfig(o.configFile, { ...DEFAULT_CONFIG, manualRepos: [repo], autoPull: true, autoScanMinutes: 0, autoFetchMinutes: 1 })
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const b = track(createBackend(o))
    await b.start()
    await waitForFirstScan(b)
    vi.advanceTimersByTime(60_000)
    await vi.waitFor(() => expect(mutated).toBe(true), { timeout: 10_000 })
    expect(await drainRepoLocks(30_000)).toBe(true)
    const res = await fetch(`http://127.0.0.1:${b.port}/api/repos`)
    const status = (await res.json() as RepoStatus[])[0]
    expect(git(repo, "rev-parse", "origin/main").trim()).toBe(before)
    expect(git(repo, "rev-parse", "HEAD").trim()).toBe(before)
    expect(git(repo, "branch", "-r", "--list", "wrong/*")).toBe("")
    expect(status).toMatchObject({ behind: change === "url" ? 0 : -1, lastCommit: { hash: before } })
  }, 90_000)

  it("automatically skips a cached update when the remote branch has disappeared", async () => {
    const o = { ...opts(), port: 0 }
    const repo = makeBehindRepo()
    const remote = git(repo, "remote", "get-url", "origin").trim()
    git(remote, "update-ref", "-d", "refs/heads/main")
    saveConfig(o.configFile, { ...DEFAULT_CONFIG, manualRepos: [repo], autoPull: true, autoFetchMinutes: 1 })
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const b = track(createBackend(o))
      await b.start()
      await waitForFirstScan(b)
      vi.advanceTimersByTime(60_000)
      await vi.waitFor(() => {
        expect(warn).toHaveBeenCalledWith("[repo-radar] Remote refresh failed for", repo, expect.stringContaining("git fetch"))
      }, { timeout: 10_000 })
      expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("1")
    } finally {
      warn.mockRestore()
    }
  })

  it("fetches once per remote tick, with optional fast-forward on the same schedule", async () => {
    const fetchUpstream = vi.spyOn(gitOps, "fetchRemoteUpstream")
    onTestFinished(() => { fetchUpstream.mockRestore() })
    const o = { ...opts(), port: 0 }
    const repo = makeBehindRepo()
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")
    saveConfig(o.configFile, { ...DEFAULT_CONFIG, manualRepos: [repo], autoScanMinutes: 0 })
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const b = track(createBackend(o))
    await b.start()
    const base = `http://127.0.0.1:${b.port}`
    expect((await fetch(`${base}/api/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoFetchMinutes: 60 }),
    })).status).toBe(200)
    const scan = await fetch(`${base}/api/scan`, { method: "POST" })
    expect(await scan.json()).toEqual([expect.objectContaining({ behind: 0 })])
    expect(fetchUpstream).not.toHaveBeenCalled()
    vi.advanceTimersByTime(60 * 60_000)
    await vi.waitFor(async () => {
      const response = await fetch(`${base}/api/repos`)
      expect((await response.json()) as RepoStatus[]).toEqual([expect.objectContaining({ behind: 1 })])
    }, { timeout: 10_000 })
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("1")
    expect(fetchUpstream).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(30 * 60_000)
    const enable = await fetch(`${base}/api/config`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ autoPull: true }),
    })
    expect(await enable.json()).toMatchObject({ autoPull: true, autoFetchMinutes: 60 })
    expect(fetchUpstream).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(30 * 60_000)
    await vi.waitFor(() => expect(pendingRepoOps()).toBe(0), { timeout: 10_000 })
    expect(fetchUpstream).toHaveBeenCalledTimes(2)
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("2")
  })

  it("start 后端口可访问，/api/version 自报注入的版本", async () => {
    const b = track(createBackend(opts()))
    await b.start()
    const res = await fetch(`http://127.0.0.1:${PORT}/api/version`)
    expect(await res.json()).toMatchObject({ app: "repo-radar", version: "9.9.9" })
  })

  it("stop 之后端口被释放，可以再次 start", async () => {
    const b1 = createBackend(opts())
    await b1.start()
    await b1.stop()
    const b2 = track(createBackend(opts()))
    await expect(b2.start()).resolves.toBeUndefined()
  })

  it("stop 幂等：重复调用不抛", async () => {
    const b = createBackend(opts())
    await b.start()
    await b.stop()
    await expect(b.stop()).resolves.toBeUndefined()
  })

  // 「上次扫描」是界面上唯一能看出兜底重扫是否真的在跑的凭据——它必须由真正跑完的
  // 全量扫描来填，而不是 start() 一返回就先写上一个值
  it("启动扫描跑完后 /api/scan 报出扫描时刻", async () => {
    const b = track(createBackend(opts()))
    await b.start()
    let last: string | null = null
    for (let i = 0; i < 40 && last === null; i++) {
      await new Promise((r) => setTimeout(r, 50))
      const s = (await (await fetch(`http://127.0.0.1:${PORT}/api/scan`)).json()) as { lastScanAt: string | null }
      last = s.lastScanAt
    }
    expect(last).not.toBeNull()
    expect(Number.isNaN(Date.parse(last!))).toBe(false)
  })

  // 兜底定时重扫没有任何 HTTP 响应可以承载结果——scan:done 只带时刻的话，服务端 store
  // 更新了、界面却停在旧数据：删掉的仓库还列着，新克隆的不出现，而顶栏偏偏说「刚扫过」
  it("scan:done 带上完整仓库列表，定时重扫的结果才到得了界面", async () => {
    const b = track(createBackend(opts()))
    await b.start()
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`)
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve())
      ws.addEventListener("error", () => reject(new Error("ws 连接失败")))
    })
    const done = new Promise<{ at: string; repos: unknown[] }>((resolve) => {
      ws.addEventListener("message", (m) => {
        const e = JSON.parse(String(m.data)) as { type: string; payload: { at: string; repos: unknown[] } }
        if (e.type === "scan:done") resolve(e.payload)
      })
    })
    const rescan = await fetch(`http://127.0.0.1:${PORT}/api/scan`, { method: "POST" })
    const payload = await done
    expect(rescan.headers.get("X-Repo-Radar-Scan-At")).toBe(payload.at)
    expect(Number.isNaN(Date.parse(payload.at))).toBe(false)
    expect(Array.isArray(payload.repos)).toBe(true)
    ws.close()
  })

  it("POST /api/auto-scan 把兜底重扫间隔落盘到 config", async () => {
    const o = opts()
    const b = track(createBackend(o))
    await b.start()
    const res = await fetch(`http://127.0.0.1:${PORT}/api/auto-scan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ minutes: 60 }),
    })
    expect(await res.json()).toEqual({ ok: true, autoScanMinutes: 60 })
    expect(loadConfig(o.configFile).autoScanMinutes).toBe(60)
  })

  // 端口被别的程序占着 / 被系统成段保留（Windows 的 WinNAT 会让 bind 直接 EACCES，
  // 而且区间随重启漂移）：不能就此起不来，换个端口继续
  it("端口被占用 → 自动回退到候选端口，backend.port 报的是实际绑定的那个", async () => {
    const squatter = createServer()
    squatters.push(squatter)
    await new Promise<void>((r) => squatter.listen(PORT, "127.0.0.1", r))

    const b = track(createBackend(opts()))
    await expect(b.start()).resolves.toBeUndefined()
    expect(b.port).not.toBe(PORT)
    expect(b.port).toBeGreaterThan(0)
    const res = await fetch(`http://127.0.0.1:${b.port}/api/version`)
    expect(await res.json()).toMatchObject({ app: "repo-radar" })
  })

  // 回退换了端口，界面自己发的请求就带着新端口的 Origin——白名单没跟着换的话整个 API 403，
  // 表现是「窗口开着、按钮全都点不动」，比起不来更难查
  it("回退后同源白名单跟着实际端口走", async () => {
    const squatter = createServer()
    squatters.push(squatter)
    await new Promise<void>((r) => squatter.listen(PORT, "127.0.0.1", r))

    const b = track(createBackend(opts()))
    await b.start()
    const ok = await fetch(`http://127.0.0.1:${b.port}/api/version`, {
      headers: { origin: `http://127.0.0.1:${b.port}` },
    })
    expect(ok.status).toBe(200)
    const stale = await fetch(`http://127.0.0.1:${b.port}/api/version`, {
      headers: { origin: `http://127.0.0.1:${PORT}` }, // 原端口上现在是别人
    })
    expect(stale.status).toBe(403)
  })

  it("能绑上原端口时绝不回退", async () => {
    const b = track(createBackend(opts()))
    await b.start()
    expect(b.port).toBe(PORT)
  })

  // 显式指定的端口是对外承诺（书签、反向代理上游、脚本）；开发模式下 vite 的代理目标也在
  // 配置加载时就定死了。这两种情况必须响亮地失败，而不是换个端口装作一切正常
  it("allowPortFallback=false 时绑不上就如实抛，绝不换端口", async () => {
    const squatter = createServer()
    squatters.push(squatter)
    await new Promise<void>((r) => squatter.listen(PORT, "127.0.0.1", r))

    const b = createBackend({ ...opts(), allowPortFallback: false })
    await expect(b.start()).rejects.toMatchObject({ code: "EADDRINUSE" })
  })

  // 端口是窗口 origin 的一部分，换端口 = localStorage 整个换一套（保存的视图、活动日志、
  // 主题、语言全在里面）。系统保留区间会随重启漂移，不记住的话用户数据会来回消失又出现
  it("被迫换端口后记住它，下次启动直接用记住的那个", async () => {
    const o = opts()
    const squatter = createServer()
    squatters.push(squatter)
    await new Promise<void>((r) => squatter.listen(PORT, "127.0.0.1", r))

    const b1 = createBackend(o)
    await b1.start()
    const fallbackPort = b1.port
    expect(fallbackPort).not.toBe(PORT)
    await b1.stop()

    // 原端口这次空着，但仍应优先用记住的那个——origin 稳定比用上默认端口重要
    await new Promise((r) => squatter.close(r))
    squatters.length = 0
    const logged: string[] = []
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logged.push(a.join(" ")))
    const b2 = track(createBackend(o))
    await b2.start()
    spy.mockRestore()
    expect(b2.port).toBe(fallbackPort)
    // 这一轮原端口其实是空的，日志不能写成「原 X 不可用」——那会把照着日志排查端口占用的人带偏
    const portLine = logged.find((l) => l.includes(`使用端口 ${fallbackPort}`))
    expect(portLine).toBeDefined()
    expect(portLine).not.toContain("不可用")
  })

  it("用回原端口时清掉记录，一次偶发冲突不会被永久固化", async () => {
    const o = opts()
    const squatter = createServer()
    squatters.push(squatter)
    await new Promise<void>((r) => squatter.listen(PORT, "127.0.0.1", r))
    const b1 = createBackend(o)
    await b1.start()
    await b1.stop()
    await new Promise((r) => squatter.close(r))
    squatters.length = 0

    // 关掉回退：此时只会尝试原端口，绑上后应把记录抹掉
    const b2 = createBackend({ ...o, allowPortFallback: false })
    await b2.start()
    expect(b2.port).toBe(PORT)
    await b2.stop()

    // 记录已清：再开一个允许回退的实例，原端口空着就该用原端口
    const b3 = track(createBackend(o))
    await b3.start()
    expect(b3.port).toBe(PORT)
  })

  // 5173 是 vite 默认端口，用户机器上别的项目随时可能占着它
  it("默认不放行 vite dev origin，devOrigins=true 才放行", async () => {
    const b = track(createBackend(opts()))
    await b.start()
    const blocked = await fetch(`http://127.0.0.1:${b.port}/api/version`, {
      headers: { origin: "http://localhost:5173" },
    })
    expect(blocked.status).toBe(403)

    const d = track(createBackend({ ...opts(), port: 0, devOrigins: true }))
    await d.start()
    const allowed = await fetch(`http://127.0.0.1:${d.port}/api/version`, {
      headers: { origin: "http://localhost:5173" },
    })
    expect(allowed.status).toBe(200)
  })
})

// 「监听丢了事件 / 目录结构变了」→ 重新刷新，这条自愈链的最后一环。坏掉的表现是某些仓库
// 永远停在过期状态而进程里没有任何异常，所以每一条行为都得钉住：合并窗口、失败只记日志、
// 退出后不再排队、以及「定时器先置空再重扫」的顺序
describe("createStructureRescan — 结构变化触发的兜底重扫", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  // cooldownMs 默认 0：本 describe 钉的是防抖/日志/撤销这一层，速率上限单独有一个
  // 假时钟的 describe 负责，两者混在一起会让每条用例都要多等一个冷却窗口
  function harness(rescan: (rebuild: boolean) => Promise<unknown>, delayMs = 30, cooldownMs = 0) {
    const logs: string[] = []
    const errors: string[] = []
    const s = createStructureRescan({
      rescan,
      delayMs,
      cooldownMs,
      log: (m) => void logs.push(m),
      logError: (m) => void errors.push(m),
    })
    return { ...s, logs, errors }
  }

  it("窗口内连发多条信号只跑一轮重扫（改一批目录名会连发一串）", async () => {
    let calls = 0
    const h = harness(async () => void calls++)
    h.onStructureChanged("first reason", false)
    h.onStructureChanged("second reason", false)
    h.onStructureChanged("third reason", false)
    expect(calls).toBe(0) // 后沿触发：不是收到就立刻跑
    await sleep(120)
    expect(calls).toBe(1)
    expect(h.logs.join()).toContain("first reason") // 日志里留下触发原因，打包后这是唯一诊断面
    h.stop()
  })

  it("重扫抛错只记日志，不产生未处理的 rejection", async () => {
    const h = harness(async () => Promise.reject(new Error("rescan boom")))
    h.onStructureChanged("boom", false)
    await sleep(120)
    expect(h.errors.join()).toContain("rescan boom")
    h.stop()
  })

  it("stop 之后不再触发重扫（退出时排着的那一轮必须撤销）", async () => {
    let calls = 0
    const h = harness(async () => void calls++)
    h.onStructureChanged("x", false)
    h.stop()
    await sleep(120)
    expect(calls).toBe(0)
  })

  // 定时器要在开跑之前置空，且重扫期间到来的信号必须被记住——正好是「重扫本身很慢、
  // 这期间新克隆了一个仓库」这种情况。**但它不能立刻再起一轮**：那是 C2 那条无上界
  // 速率的来源。新语义是「记下来，等这一轮收尾 + 冷却之后再排」，信号既不丢也不加速。
  // 本用例把冷却设为 0，只钉「不丢」这一半；速率上限由下面的假时钟用例单独钉
  it("重扫进行中到来的新信号被记住，等这一轮收尾后才排下一轮", async () => {
    let calls = 0
    let release: () => void = () => {}
    const h = harness(async () => {
      calls++
      await new Promise<void>((r) => (release = r))
    }, 30, 0)
    h.onStructureChanged("first", false)
    await sleep(120)
    expect(calls).toBe(1) // 第一轮还没结束
    h.onStructureChanged("second", false)
    await sleep(120)
    expect(calls).toBe(1) // 上一轮还跑着，绝不能叠一轮上去
    release()
    await sleep(120)
    expect(calls).toBe(2) // 收尾之后那条信号如约兑现，没有被丢掉
    h.stop()
  })
})

// C2：防抖只压得住「一串」，压不住「一直」。win/mac 的递归监听看得见 scan root 下的一切，
// 于是 root 下的草稿目录、非 git 项目、以及被 excludes 排除的仓库只要在持续写入，就会
// 源源不断地产生未归属事件；而结构重扫走的是 force=true（stop() + start() 整套监听句柄）
// 的贵路径。旧写法是每约 2 秒 + 重扫时长无限触发一轮——约 600 倍于它所取代的
// 「每 30 分钟重建一次」。用假时钟把这条不变量钉死：无论投多少信号，速率有上限。
describe("createStructureRescan — 结构信号的速率上限（C2）", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("10 秒内投 100 个未归属信号，只触发一轮重扫", async () => {
    let calls = 0
    const s = createStructureRescan({
      rescan: async () => void calls++,
      delayMs: 2000,
      cooldownMs: 60_000,
      log: () => {},
      logError: () => {},
    })
    try {
      for (let i = 0; i < 100; i++) {
        s.onStructureChanged(`noise ${i}`, false)
        await vi.advanceTimersByTimeAsync(100) // 100 × 100ms = 10 秒
      }
      expect(calls).toBe(1)

      // 冷却过去之后，攒着的那条信号如约兑现——限的是速率，不是把信号丢掉。
      // 第二轮已经落在退避的第一级（2 × 60 秒），所以要等到那时候
      await vi.advanceTimersByTimeAsync(120_000)
      expect(calls).toBe(2)
    } finally {
      s.stop()
    }
  })

  it("stop 之后，正在跑的那一轮收尾时不会再排一轮", async () => {
    let calls = 0
    let release: () => void = () => {}
    const s = createStructureRescan({
      rescan: async () => {
        calls++
        await new Promise<void>((r) => (release = r))
      },
      delayMs: 10,
      cooldownMs: 0,
      log: () => {},
      logError: () => {},
    })
    s.onStructureChanged("first", false)
    await vi.advanceTimersByTimeAsync(20)
    expect(calls).toBe(1)
    s.onStructureChanged("second", false) // 排进 pending
    s.stop()
    release()
    await vi.advanceTimersByTimeAsync(1000)
    expect(calls).toBe(1)
  })

  // 缓冲区溢出不是「一串」而是「一直」：一棵正忙的树上它每分钟都在发生（实测 74 个仓库、
  // 每 62 秒一次，永不停）。固定冷却把稳态速率钉在一轮 / 60 秒 = 一天 1400 轮全量重扫，
  // 每轮几十个 git 进程，只为补一批下一轮兜底重扫本来也会捞回来的事件。退避让持续的
  // 信号源自己把频率降下去；坏掉的表现是后台每分钟一次 CPU 尖峰，而功能上看不出任何异常
  it("连续触发时冷却指数退避，并夹在上限（持续溢出不能永远每分钟一轮）", async () => {
    const at: number[] = []
    const t0 = Date.now()
    const s = createStructureRescan({
      rescan: async () => void at.push(Date.now() - t0),
      delayMs: 10,
      cooldownMs: 1000,
      maxCooldownMs: 4000,
      log: () => {},
      logError: () => {},
    })
    try {
      // 每 100ms 投一条，模拟持续不断的溢出，跑够看到退避封顶
      for (let i = 0; i < 200; i++) {
        s.onStructureChanged(`overflow ${i}`, false)
        await vi.advanceTimersByTimeAsync(100)
      }
      // 首轮不受冷却限制（delayMs 后就跑），之后间隔翻倍到上限为止
      const gaps = at.slice(1).map((v, i) => v - at[i])
      expect(gaps[0]).toBe(2000)
      expect(gaps.slice(1)).toEqual(gaps.slice(1).map(() => 4000)) // 夹在 maxCooldownMs
      // 固定 1000ms 冷却在 20 秒里会跑约 20 轮；退避之下只有个位数
      expect(at.length).toBeLessThan(10)
    } finally {
      s.stop()
    }
  })

  it("信号源安静下来之后退避归零（偶发的结构变化仍按基础冷却立刻响应）", async () => {
    const at: number[] = []
    const t0 = Date.now()
    const s = createStructureRescan({
      rescan: async () => void at.push(Date.now() - t0),
      delayMs: 10,
      cooldownMs: 1000,
      maxCooldownMs: 4000,
      log: () => {},
      logError: () => {},
    })
    try {
      for (let i = 0; i < 60; i++) {
        s.onStructureChanged(`overflow ${i}`, false)
        await vi.advanceTimersByTimeAsync(100)
      }
      // 构建跑完、写入停了。先把排着的那一轮放跑完，之后不再有任何信号
      await vi.advanceTimersByTimeAsync(60_000)
      const settled = at.length
      expect(settled).toBeGreaterThanOrEqual(3) // 6 秒里退避已经把间隔顶到 4000
      await vi.advanceTimersByTimeAsync(60_000)
      expect(at.length).toBe(settled) // 没有信号就不该有重扫

      // 之后写入又开始了（换了个项目在跑）。断言点是**恢复之后的第二个间隔**：退避归零的话
      // 它是基础冷却的一档（2000），归不了零就仍然背着安静之前顶到的上限（4000）。
      // 光看「第一轮多久跑起来」抓不住这条——冷却窗口早就过期了，无论退避到哪一级，
      // 恢复后的第一轮都是 delayMs 就跑，两种实现在那个点上完全一样
      for (let i = 0; i < 40; i++) {
        s.onStructureChanged(`resumed ${i}`, false)
        await vi.advanceTimersByTimeAsync(100)
      }
      const resumed = at.slice(settled)
      expect(resumed.length).toBeGreaterThanOrEqual(2)
      expect(resumed[1] - resumed[0]).toBe(2000)
    } finally {
      s.stop()
    }
  })
})

// 溢出（句柄还活着）与目标丢失（句柄已死）后果完全不同，却曾共用一个 force=true：
// 每分钟一次的溢出都要 stop() + start() 整套监听句柄，纯属白干，还会在拆建窗口里真的
// 丢事件——反过来又给下一轮重扫提供理由。反向的错同样致命：把 rebuild 一律降成 false，
// 那么「root 被删/改名、网络盘掉线」收下就被扔掉，那棵树下的仓库永久静默冻结
describe("createStructureRescan — rebuild 语义", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function harness() {
    const rebuilds: boolean[] = []
    let release: () => void = () => {}
    let block = false
    const s = createStructureRescan({
      rescan: async (rebuild) => {
        rebuilds.push(rebuild)
        if (block) await new Promise<void>((r) => (release = r))
      },
      delayMs: 10,
      cooldownMs: 0,
      log: () => {},
      logError: () => {},
    })
    return { ...s, rebuilds, hold: () => void (block = true), release: () => release() }
  }

  it("rebuild 原样透传给重扫：溢出不重建，目标丢失重建", async () => {
    const h = harness()
    try {
      h.onStructureChanged("overflow", false)
      await vi.advanceTimersByTimeAsync(20)
      h.onStructureChanged("lost", true)
      await vi.advanceTimersByTimeAsync(20)
      expect(h.rebuilds).toEqual([false, true])
    } finally {
      h.stop()
    }
  })

  it("窗口内合并时 rebuild 取或：一条「句柄已死」不能被同窗口的溢出信号淹掉", async () => {
    const h = harness()
    try {
      h.onStructureChanged("overflow", false) // 先排上队
      h.onStructureChanged("lost", true) // 合并进同一轮——原因可以丢，rebuild 不能
      await vi.advanceTimersByTimeAsync(20)
      expect(h.rebuilds).toEqual([true])
    } finally {
      h.stop()
    }
  })

  it("重扫进行中到来的「句柄已死」信号，在下一轮里仍然是 rebuild", async () => {
    const h = harness()
    try {
      h.hold()
      h.onStructureChanged("overflow", false)
      await vi.advanceTimersByTimeAsync(20)
      expect(h.rebuilds).toEqual([false]) // 第一轮跑着，还没收尾
      h.onStructureChanged("lost", true) // 落进 pending
      h.release()
      await vi.advanceTimersByTimeAsync(20)
      expect(h.rebuilds).toEqual([false, true])
    } finally {
      h.stop()
    }
  })
})

// 上一个任务交接过来的约束 A：普通重扫（周期定时器/手动点击）只能走 applyRepos（纯 JS 改
// 映射表），结构变化/溢出触发的重扫必须走 applyWatch（重建句柄）——否则「这棵树已经死了」
// 这一类信号会被收下又扔掉，那个 root 下的仓库会在进程余下的生命周期里静默冻结。
//
// 不直接模拟一次真实的 fs 结构变化事件来触发这条路径：createStructureRescan 本身的防抖/
// 去重/错误处理已经在上面的 describe 里钉住了；而"新仓库出现"在 Linux 的 PerRepoStrategy 下
// 根本不会产生结构信号（chokidar 只认已知的仓库路径，不认 scan root 本身，见 watch-strategy.ts
// 的 PerRepoStrategy 注释），照真实 fs 事件写的测试在这条腿上会一直等不到信号、只能超时，
// 不是"平台上表现不同"而是"平台上压根测不到"。
// 换一个断言点：backend.ts 里 rescanFresh()（POST /api/new-project、POST /api/clone 用）
// 与结构变化触发的重扫共享同一个 rescanAndWatch(true) 收尾路径（同一个 force=true），
// 用它验证"force 决定收尾走 applyWatch 还是 applyRepos"这条线路真的接对了，且跨平台一致
describe("doRescanAndWatch 收尾按 force 走两条不同的路（约束 A）", () => {
  it("普通重扫只调 watcher.setRepos；force 重扫（新建项目触发）会调 watcher.setRoots 重建监听", async () => {
    const o = opts()
    const root = mkdtempSync(join(tmpdir(), "rr-backend-root-"))
    dirs.push(root)
    // autoWatch 显式打开：默认已改成关闭，而这条用例钉的正是「重建监听句柄」这条路，
    // 跟着默认值走的话 applyWatch 会直接 return，setRoots 一次都不会被调到
    saveConfig(o.configFile, { ...DEFAULT_CONFIG, roots: [root], autoWatch: true })
    const b = track(createBackend(o))
    await b.start()

    // 等启动扫描（force=true 的第一轮）落定，再装间谍——否则启动那一次的 setRoots 会被误数进来
    await waitForFirstScan(b)

    const setRootsSpy = vi.spyOn(RepoWatcher.prototype, "setRoots")
    const setReposSpy = vi.spyOn(RepoWatcher.prototype, "setRepos")
    // try/finally：下面任何一条断言抛出都会跳过 mockRestore，把 RepoWatcher.prototype 上的
    // 间谍泄漏给同文件后续用例——一条失败会连带诬告一批无关用例，排查起来比原始失败还难
    try {
      // 手动点「重扫」：force=false，收窄后的性能收益所在——只该改映射表，不该碰句柄
      await fetch(`http://127.0.0.1:${b.port}/api/scan`, { method: "POST" })
      expect(setReposSpy).toHaveBeenCalled()
      expect(setRootsSpy).not.toHaveBeenCalled()

      // 新建项目：服务端自己刚往磁盘上添了一个仓库，走 rescanFresh（force=true），
      // 与结构变化触发的重扫收尾走的是同一段代码
      const res = await fetch(`http://127.0.0.1:${b.port}/api/new-project`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parent: root, name: "new-repo" }),
      })
      expect(res.status).toBe(200) // 前提：创建必须成功，否则不会走到 rescanFresh，下面的断言就没有意义
      expect(setRootsSpy).toHaveBeenCalled()

      // 断言到手了，但这条用例制造的异步还没落地：新建项目在磁盘上添了一个目录，递归监听会把它
      // 报成「目录结构变化」，防抖到点后又排一轮 force 重扫，那一轮的收尾同样会重建监听句柄。
      // 重扫链是串行的：那一轮若已经开跑，这次 /api/scan 必然排在它后面（或直接共乘它），await
      // 它就等于等它落定；若防抖还没到点，afterEach 里 stop() 的 structure.stop() 会把它掐掉。
      // 不这么写：本用例自己触发的重扫会一路飘到 afterEach，和 rmSync 抢那个目录——Windows 上
      // 递归 fs.watch 握着 scan root 的目录句柄，重建的瞬间正好撞上就是 EPERM。
      // （产品侧的 stop() 现在也会等重扫排空，但测试自己制造的异步不该留给 afterEach 收拾）
      await fetch(`http://127.0.0.1:${b.port}/api/scan`, { method: "POST" })
    } finally {
      setRootsSpy.mockRestore()
      setReposSpy.mockRestore()
    }
  })
})

// force=true 的请求如果落在一个 force=false 轮次「已排队但还没开跑」的窗口里，
// 旧写法会被那一轮悄悄吞掉——约束 A 从另一个口子漏回来（死句柄不再发任何事件，之后也不会
// 再有信号来救它）。这里不需要真实的 backend/HTTP：SerialQueue.share 排的任务必然要等一个
// 微任务才真正开跑（tail.then 的回调不会同步执行），所以两次同步的 trigger() 调用——不在
// 中间 await 任何东西——就足以精确摆出「已排队未开跑」这个窗口，不需要 deferred/sleep
describe("createRescanScheduler — force 与已排队轮次的交错（约束 A 的另一个漏洞）", () => {
  it("force=true 落在一个 force=false 已排队未开跑的轮次上，那一轮仍按重建执行", async () => {
    const calls: boolean[] = []
    const scheduler = createRescanScheduler<string[]>({
      run: async (rebuild) => {
        calls.push(rebuild)
        return []
      },
      scanTargets: () => "same",
    })

    const p1 = scheduler.trigger(false) // 排队但还没开跑：task 要等一个微任务才真正执行
    const p2 = scheduler.trigger(true) // 同步紧跟着来一次 force=true
    expect(p2).toBe(p1) // 确实共乘了同一轮——这是 bug 存在的前提，没被吞掉的话根本不会共乘

    await p1
    // 关键断言：共乘的这一轮必须按「重建」执行，而不是最初 force=false 排队时的样子
    expect(calls).toEqual([true])
  })

  it("对照组：全程 force=false 时保持轻量，不会被误判成需要重建", async () => {
    const calls: boolean[] = []
    const scheduler = createRescanScheduler<string[]>({
      run: async (rebuild) => {
        calls.push(rebuild)
        return []
      },
      scanTargets: () => "same",
    })
    const p1 = scheduler.trigger(false)
    const p2 = scheduler.trigger(false)
    expect(p2).toBe(p1)
    await p1
    expect(calls).toEqual([false])
  })

  it("force=true 已经排上队时，后来的 force=false 不能把它降级", async () => {
    const calls: boolean[] = []
    const scheduler = createRescanScheduler<string[]>({
      run: async (rebuild) => {
        calls.push(rebuild)
        return []
      },
      scanTargets: () => "same",
    })
    const p1 = scheduler.trigger(true)
    const p2 = scheduler.trigger(false) // 共乘同一轮，但不该冲掉前面已经置位的「必须重建」
    expect(p2).toBe(p1)
    await p1
    expect(calls).toEqual([true])
  })

  it("进行中的一轮（非排队）：scanTargets 变化时另排新一轮，rebuild 仍按各自的 force 计算", async () => {
    const calls: boolean[] = []
    const gate = deferred<string[]>()
    let target = "a"
    const scheduler = createRescanScheduler<string[]>({
      run: async (rebuild) => {
        calls.push(rebuild)
        return gate.promise
      },
      scanTargets: () => target,
    })
    const running = scheduler.trigger(false)
    await new Promise((r) => setTimeout(r, 10)) // 让它真正开跑（进入 run，不再是「排队」状态）
    target = "b" // 扫描目标变了：即便 force=false 也不该共乘进行中的这一轮
    const p2 = scheduler.trigger(false)
    expect(p2).not.toBe(running)
    gate.resolve([])
    await Promise.all([running, p2])
    expect(calls).toEqual([false, false])
  })
})

// 关停竞态（监听收窄引入）：重扫的收尾会走 applyWatch → watcher.setRoots，那是「重新建立监听」。
// 改造前的收尾无条件重装监听，关停时谁先谁后无所谓；现在退出要真正把监听关掉，就必须先等重扫链
// 排空——否则 closeWatcher 关完之后，那一轮在飞的重扫又把句柄建回来，而这批句柄再没有人会去关。
// drainOps 覆盖不到这条链：它排空的是每仓库的 git 操作锁（withRepoLock），重扫链不走那把锁。
describe("createRescanScheduler.drain — 退出前把在飞的重扫等干净", () => {
  it("排上队但还没开跑的一轮也算在飞，drain 必须等到它跑完", async () => {
    const order: string[] = []
    const scheduler = createRescanScheduler<void>({
      run: async () => {
        await new Promise((r) => setTimeout(r, 20))
        order.push("round")
      },
      scanTargets: () => "same",
    })
    // trigger 之后同步调 drain：SerialQueue.share 排的任务要等一个微任务才真正开跑，
    // 这里精确摆出「已排队、还没开跑」这个窗口。计数若只在任务体里自增，drain 会当场报
    // 「已排空」，退出流程随即关掉监听，而这一轮紧接着开跑、收尾再把监听建回来
    const round = scheduler.trigger(true)
    const drained = scheduler.drain(5000).then((ok) => void order.push(ok ? "drained" : "timeout"))
    await Promise.all([round, drained])
    expect(order).toEqual(["round", "drained"])
  })

  it("没有在飞的重扫时立刻返回 true", async () => {
    const scheduler = createRescanScheduler<void>({ run: async () => {}, scanTargets: () => "same" })
    await expect(scheduler.drain(5000)).resolves.toBe(true)
    await scheduler.trigger()
    await expect(scheduler.drain(5000)).resolves.toBe(true) // 跑完的那一轮不该继续算在飞
  })

  // 超时路径必须有：一轮卡死的重扫（磁盘挂了、git 子进程僵住）不能让退出永远挂着——
  // 托盘退出/关机路径上挂死比慢几秒严重得多
  it("卡死的一轮：超时返回 false，不把退出永远挂住", async () => {
    const gate = deferred<void>()
    const scheduler = createRescanScheduler<void>({ run: () => gate.promise, scanTargets: () => "same" })
    const round = scheduler.trigger(true)
    await expect(scheduler.drain(20)).resolves.toBe(false)
    gate.resolve()
    await round
  })

  it("一轮抛错也要解除等待，否则失败的一轮会把退出卡到超时", async () => {
    const scheduler = createRescanScheduler<void>({
      run: async () => {
        throw new Error("boom")
      },
      scanTargets: () => "same",
    })
    await expect(scheduler.trigger(true)).rejects.toThrow("boom")
    await expect(scheduler.drain(20)).resolves.toBe(true)
  })
})

describe("stop() 与在飞重扫的时序", () => {
  it("重扫正卡在重建监听那一步时调 stop()：关监听排在那一轮之后", async () => {
    const o = opts()
    const root = mkdtempSync(join(tmpdir(), "rr-backend-root-"))
    dirs.push(root)
    // autoWatch 显式打开：默认已改成关闭，而这条用例要卡在 setRoots 上摆时序（见上一处同样的注释）
    saveConfig(o.configFile, { ...DEFAULT_CONFIG, roots: [root], autoWatch: true })
    const b = track(createBackend(o))
    await b.start()
    // 启动扫描本身就是一轮 force=true 的重扫（会调 setRoots）。不等它落定就装 gate，
    // 卡住的会是启动那一轮，摆出来的就不是「退出撞上重扫」这个时序
    await waitForFirstScan(b)

    const order: string[] = []
    const gate = deferred<void>()
    const entered = deferred<void>()
    const realSetRoots = RepoWatcher.prototype.setRoots
    const realClose = RepoWatcher.prototype.close
    const setRootsSpy = vi
      .spyOn(RepoWatcher.prototype, "setRoots")
      .mockImplementation(async function (this: RepoWatcher, roots: string[], repos: { id: string; path: string }[]) {
        entered.resolve()
        await gate.promise // 「重扫收尾正停在重建监听这一步」——不靠 sleep 撞时序
        order.push("setRoots")
        await realSetRoots.call(this, roots, repos)
      })
    const closeSpy = vi.spyOn(RepoWatcher.prototype, "close").mockImplementation(async function (this: RepoWatcher) {
      order.push("close")
      await realClose.call(this)
    })
    try {
      // 新建项目 → rescanFresh(force=true) → 收尾 applyWatch → setRoots，停在 gate 上
      // 响应大概率送不出去（退出的最后一步会断掉所有连接），这里只关心关停顺序，不关心那条响应；
      // 不当场接住 rejection 的话它会变成一条 unhandled rejection 噪音
      const creating = fetch(`http://127.0.0.1:${b.port}/api/new-project`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parent: root, name: "new-repo" }),
      }).catch(() => undefined)
      await entered.promise

      const stopping = b.stop()
      // 一个宏任务足够让关停链跑到 closeWatcher：它前面只有 stopListening（不等待）和
      // drainOps（此刻没有仓库操作，立即返回），全是微任务。不等重扫排空的话，close 就发生在
      // 这里，order 变成 ["close", "setRoots"]：监听先被关掉，随后又被那一轮重扫建了回来，
      // 而这批句柄已经没有任何人会去关（Windows 上递归 fs.watch 会一直握着 scan root 的目录句柄，
      // 表现为退出后那个目录删不掉，EPERM）
      await new Promise((r) => setTimeout(r, 0))
      gate.resolve()
      await stopping
      await creating

      // 不写死成 ["setRoots", "close"]：新建项目在磁盘上添了目录，递归监听会把它报成「目录结构
      // 变化」，防抖到点后又排一轮 force 重扫——那一轮同样要重建监听，同样必须排在关监听之前。
      // 几轮重扫是时序决定的（取决于防抖有没有到点），「关监听排在最后」才是这条用例要钉的不变量
      expect(order).toContain("setRoots")
      expect(order.filter((s) => s === "close")).toEqual(["close"])
      expect(order[order.length - 1]).toBe("close")
    } finally {
      gate.resolve() // 断言中途抛出时也要放行，否则 afterEach 的 stop() 要白等一个排空超时
      setRootsSpy.mockRestore()
      closeSpy.mockRestore()
    }
  })
})

it("published scans invalidate heatmap results even when file watching is off", async () => {
  const path = makeRepo()
  const o = opts()
  saveConfig(o.configFile, { ...DEFAULT_CONFIG, manualRepos: [path], autoWatch: false })
  const b = track(createBackend(o))
  await b.start()
  await waitForFirstScan(b)
  const base = `http://127.0.0.1:${b.port}`
  const total = async () => {
    const response = await fetch(`${base}/api/stats/heatmap?days=365`)
    const { days } = await response.json() as { days: { count: number }[] }
    return days.reduce((sum, day) => sum + day.count, 0)
  }
  expect(await total()).toBe(1)
  writeFileSync(join(path, "new.txt"), "new commit")
  git(path, "add", "-A")
  git(path, "commit", "-m", "new commit")
  const rescan = await fetch(`${base}/api/scan`, { method: "POST" })
  expect(rescan.ok).toBe(true)
  expect(await total()).toBe(2)
})
