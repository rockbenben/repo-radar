import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"
import { DEFAULT_CONFIG, loadConfig, saveConfig, type Config } from "../src/config"
import { DEFAULT_PORT } from "../src/port"
import { drainRepoLocks, pendingRepoOps } from "../src/queue"
import { createApi } from "../src/routes"
import { RepoStore } from "../src/store"
import type { FetchPreview, IndexState, PullPreview, PushPreview, RepoDiff } from "../src/types"
import { cleanupFixtures, git, makeBehindRepo, makeRepo, makeRepoWithUpstream } from "./fixtures"

afterAll(cleanupFixtures)

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// 两个 mocked scaffold 函数各自「开始跑」「跑完」的时间线，供并发测试判定二者是否重叠——
// 比写死的毫秒阈值更抗环境抖动：不管机器多慢/多忙，「两个 start 是否都先于任一个 end 出现」
// 这个先后关系本身不受绝对耗时影响，只反映有没有被串行化。测试用例里在断言前会清空它。
const scaffoldOrder: string[] = []

// new-project/clone 走的是 scaffold.ts 里真正的 mkdir/git init/git clone，速度快到没法在测试里
// 靠时序窗口可靠地观察到"操作进行中"这一刻——mock 掉，换成一个带可控延时的假实现，才能
// 确定性地断言：
//   - clone 进行中不会被 pendingRepoOps() 计入（它走的是 scaffold.ts 的临时目录方案，
//     耗时可能是分钟级，10 秒的排空上限对它形同虚设，见 routes.ts /api/clone 处的注释）
//   - new-project 进行中会被 pendingRepoOps() 计入（createProject 秒级完成，
//     重新包回 withRepoLock，退出排空能真正等到它）
//   - 二者互不阻塞（各自的锁键不共享，不会重蹈早期合成键 "__scaffold__" 串行化的覆辙）
vi.mock("../src/scaffold", () => ({
  createProject: vi.fn(async (parent: string, name: string) => {
    scaffoldOrder.push("new:start")
    await sleep(30)
    scaffoldOrder.push("new:end")
    return { ok: true, path: join(parent, name) }
  }),
  cloneRepo: vi.fn(async (url: string, parent: string) => {
    scaffoldOrder.push("clone:start")
    await sleep(30)
    scaffoldOrder.push("clone:end")
    return { ok: true, path: join(parent, "repo") }
  }),
}))

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "rr-routes-"))
  const configFile = join(dir, "config.json")
  const repo = makeRepo()
  const cfg: Config = { ...structuredClone(DEFAULT_CONFIG), manualRepos: [repo] }
  saveConfig(configFile, cfg)
  const store = new RepoStore(() => loadConfig(configFile))
  const app = createApi(store, configFile)

  const opened: { template: string; path: string }[] = []
  const appWithOpen = createApi(store, configFile, {
    openFn: (template, path) => { opened.push({ template, path }) },
  })

  return { app, appWithOpen, opened, store, configFile, repo, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
}

describe("api", () => {
  it("POST remote adds, edits and removes a local remote and returns the refreshed repository", async () => {
    const t = setup()
    await t.store.refreshAll()
    const id = t.store.list()[0].id
    const name = "team.dev"
    const first = "https://example.invalid/team/project.git"
    const second = "git@example.invalid:team/project.git"
    const request = async (change: object) => {
      const res = await t.app.request(`/api/repos/${id}/remote`, {
        method: "POST", body: JSON.stringify({ name, ...change }),
      })
      expect(res.status).toBe(200)
      return res.json()
    }
    try {
      expect(await request({ action: "add", url: first })).toMatchObject({
        result: { ok: true }, repo: { id, remotes: [{ name, url: first }] },
      })
      expect(await request({ action: "edit", expectedUrl: first, url: second })).toMatchObject({
        result: { ok: true }, repo: { id, remotes: [{ name, url: second }] },
      })
      expect(git(t.repo, "remote", "get-url", "--push", name).trim()).toBe(second)
      expect(await request({ action: "remove", expectedUrl: first })).toMatchObject({
        result: { ok: false, message: "remote.stale" }, repo: { remotes: [{ name, url: second }] },
      })
      expect(await request({ action: "remove", expectedUrl: second })).toMatchObject({
        result: { ok: true }, repo: { id, remotes: [] },
      })
      expect(git(t.repo, "remote")).toBe("")
    } finally {
      t.cleanup()
    }
  })

  it("POST remote rejects unsafe input and leaves stale, rewritten and multi-URL remotes untouched", async () => {
    const t = setup()
    const name = "origin"
    const expectedUrl = "https://example.invalid/repo"
    const url = "ssh://git@example.invalid:2222/team/new.git"
    git(t.repo, "remote", "add", name, expectedUrl)
    await t.store.refreshAll()
    const id = t.store.list()[0].id
    const request = (change: object) => t.app.request(`/api/repos/${id}/remote`, {
      method: "POST", body: JSON.stringify({ action: "edit", name, url, ...change }),
    })
    try {
      for (const change of [
        {}, { action: "add", name: "--fetch" }, { action: "add", url: "ext::sh" },
        { action: "add", url: "https://user:secret@example.invalid/a" },
        { action: "add", url: "git@-option:path" }, { action: "add", url: "https://example.invalid/a?token=secret" },
      ]) {
        const res = await request(change)
        expect(res.status).toBe(400)
        expect(await res.json()).toEqual({ error: "remote.invalid" })
      }
      git(t.repo, "remote", "set-url", name, "https://example.invalid/changed")
      expect(await (await request({ expectedUrl })).json()).toMatchObject({ result: { ok: false, message: "remote.stale" } })
      expect(git(t.repo, "remote", "get-url", name).trim()).toBe("https://example.invalid/changed")
      git(t.repo, "remote", "set-url", name, expectedUrl)
      git(t.repo, "config", "url.https://mirror.invalid/.pushInsteadOf", "ssh://git@example.invalid:2222/")
      expect(await (await request({ expectedUrl })).json()).toMatchObject({ result: { ok: false, message: "remote.complex" } })
      git(t.repo, "remote", "set-url", "--push", name, url)
      const remove = () => request({ action: "remove", expectedUrl })
      expect(await (await remove()).json()).toMatchObject({ result: { ok: false, message: "remote.complex" } })
      git(t.repo, "config", "--unset", "remote.origin.pushurl")
      git(t.repo, "remote", "set-url", "--add", name, url)
      expect(await (await remove()).json()).toMatchObject({ result: { ok: false, message: "remote.complex" } })
      expect(git(t.repo, "config", "--get-all", "remote.origin.url").trim().split(/\r?\n/)).toEqual([expectedUrl, url])
    } finally {
      t.cleanup()
    }
  })

  it("GET /api/repos returns list after scan", async () => {
    const t = setup()
    await t.store.refreshAll()
    const res = await t.app.request("/api/repos")
    expect(res.status).toBe(200)
    const body = (await res.json()) as Array<{ name: string }>
    expect(body).toHaveLength(1)
    expect(body[0].name).toBe(basename(t.repo))
    t.cleanup()
  })

  it("GET /api/version identifies the app and its version", async () => {
    const t = setup()
    const res = await t.app.request("/api/version")
    expect(res.status).toBe(200)
    const body = (await res.json()) as { app: string; version: string }
    expect(body.app).toBe("repo-radar") // 接管逻辑靠 app 字段确认对面是自己，不能只看 200
    expect(body.version).toMatch(/^\d+\.\d+\.\d+/)
    t.cleanup()
  })

  it("POST /api/shutdown requires the X-Repo-Radar header and triggers the shutdown hook", async () => {
    const t = setup()
    let calls = 0
    const app = createApi(t.store, t.configFile, { shutdown: () => void calls++ })

    const noHeader = await app.request("/api/shutdown", { method: "POST" })
    expect(noHeader.status).toBe(403)
    expect(calls).toBe(0) // 没带自定义头（如跨站请求）绝不能触发退出

    const withHeader = await app.request("/api/shutdown", { method: "POST", headers: { "x-repo-radar": "shutdown" } })
    expect(withHeader.status).toBe(200)
    expect(await withHeader.json()).toEqual({ ok: true })
    expect(calls).toBe(1)
    t.cleanup()
  })

  it("POST /api/shutdown does not exist when no shutdown hook is injected (source/PM2 deployments must not be killable over HTTP)", async () => {
    const t = setup()
    const res = await t.app.request("/api/shutdown", { method: "POST", headers: { "x-repo-radar": "shutdown" } })
    expect(res.status).toBe(404)
    t.cleanup()
  })

  it("POST /api/shutdown rejects cross-origin browser requests via the origin gate", async () => {
    const t = setup()
    let calls = 0
    const app = createApi(t.store, t.configFile, { shutdown: () => void calls++ })
    const res = await app.request("/api/shutdown", {
      method: "POST",
      headers: { origin: "http://evil.example", "x-repo-radar": "shutdown" },
    })
    expect(res.status).toBe(403)
    expect(calls).toBe(0)
    t.cleanup()
  })

  it("GET/POST /api/autostart proxies the injected hook; unsupported without it", async () => {
    const t = setup()
    // 未注入（源码/PM2 模式）：GET 报不支持，POST 400
    expect(await (await t.app.request("/api/autostart")).json()).toEqual({ supported: false, enabled: false })
    expect((await t.app.request("/api/autostart", { method: "POST", headers: { "content-type": "application/json" }, body: '{"enabled":true}' })).status).toBe(400)

    // 注入后（exe 模式）：GET 透传状态，POST 校验 body 并调用
    let state = { supported: true, enabled: false }
    const app = createApi(t.store, t.configFile, {
      autostart: { get: () => state, set: (enabled) => (state = { supported: true, enabled }) },
    })
    expect(await (await app.request("/api/autostart")).json()).toEqual({ supported: true, enabled: false })
    const on = await app.request("/api/autostart", { method: "POST", headers: { "content-type": "application/json" }, body: '{"enabled":true}' })
    expect(await on.json()).toEqual({ supported: true, enabled: true })
    expect((await app.request("/api/autostart", { method: "POST", headers: { "content-type": "application/json" }, body: '{"enabled":"yes"}' })).status).toBe(400)
    expect(state.enabled).toBe(true) // 校验失败不应改状态
    t.cleanup()
  })

  it("POST /api/update/check proxies the injected hook with the UI language; absent without it", async () => {
    const t = setup()
    // 没带自定义头：简单跨站 POST 无法伪造它（同 /api/shutdown）
    expect((await t.app.request("/api/update/check", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(403)
    // 未注入（源码/PM2 模式）：端点存在但明确不可用
    expect(
      (await t.app.request("/api/update/check", { method: "POST", headers: { "content-type": "application/json", "x-repo-radar": "update" }, body: "{}" }))
        .status,
    ).toBe(400)

    const calls: Array<string | undefined> = []
    const app = createApi(t.store, t.configFile, {
      checkUpdate: async (lang) => {
        calls.push(lang)
        return "upToDate"
      },
    })
    const ok = await app.request("/api/update/check", {
      method: "POST",
      headers: { "content-type": "application/json", "x-repo-radar": "update" },
      body: JSON.stringify({ lang: "zh-Hans" }),
    })
    expect(await ok.json()).toEqual({ outcome: "upToDate" })
    expect(calls).toEqual(["zh-Hans"])

    const bad = await app.request("/api/update/check", {
      method: "POST",
      headers: { "content-type": "application/json", "x-repo-radar": "update" },
      body: JSON.stringify({ lang: 42 }),
    })
    expect(bad.status).toBe(400)
    expect(calls).toEqual(["zh-Hans"])
    t.cleanup()
  })

  it("POST /api/pick-directory proxies the desktop folder picker; absent without it", async () => {
    const t = setup()
    expect(
      (await t.app.request("/api/pick-directory", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status,
    ).toBe(403)
    expect(
      (
        await t.app.request("/api/pick-directory", {
          method: "POST",
          headers: { "content-type": "application/json", "x-repo-radar": "pick" },
          body: "{}",
        })
      ).status,
    ).toBe(400)

    const app = createApi(t.store, t.configFile, { pickDirectory: async () => "C:\\Projects" })
    const res = await app.request("/api/pick-directory", {
      method: "POST",
      headers: { "content-type": "application/json", "x-repo-radar": "pick" },
      body: "{}",
    })
    expect(await res.json()).toEqual({ path: "C:\\Projects" })
    const version = (await (await app.request("/api/version")).json()) as { canPickDirectory?: boolean }
    expect(version.canPickDirectory).toBe(true)
    t.cleanup()
  })

  it("POST /api/watch toggles watching and validates the body", async () => {
    const t = setup()
    const calls: boolean[] = []
    const app = createApi(t.store, t.configFile, { setWatch: async (e) => void calls.push(e) })
    const post = (body: unknown) =>
      app.request("/api/watch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

    const ok = await post({ enabled: true })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ ok: true, autoWatch: true })
    expect(calls).toEqual([true])

    const bad = await post({ enabled: "yes" })
    expect(bad.status).toBe(400)
    expect(calls).toEqual([true]) // 校验失败不应调用 setWatch
    t.cleanup()
  })

  it("POST /api/auto-scan sets the fallback rescan interval and validates the body", async () => {
    const t = setup()
    const calls: number[] = []
    const app = createApi(t.store, t.configFile, { setAutoScan: async (m) => void calls.push(m) })
    const post = (body: unknown) =>
      app.request("/api/auto-scan", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

    const ok = await post({ minutes: 30 })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ ok: true, autoScanMinutes: 30 })
    expect(calls).toEqual([30])

    expect((await post({ minutes: 0 })).status).toBe(200) // 0 = 关，是合法值
    expect((await post({ minutes: -1 })).status).toBe(400)
    expect((await post({ minutes: "30" })).status).toBe(400)
    // minutes 在这个端点是必填的。checkMinutes 把 undefined 当「patch 没带字段」放行，
    // 不先挡住的话 NaN 会一路走到落盘、写成 null，功能静默永久关闭
    expect((await post({})).status).toBe(400)
    expect((await post({ mins: 30 })).status).toBe(400) // 拼错字段名同样是缺 minutes
    expect((await post({ minutes: 0.001 })).status).toBe(400) // 小数：会装表成 60ms 死循环
    // `null` 是合法 JSON：c.req.json() 不抛，直接 body.minutes 就是对 null 取属性 → 500。
    // 必须是 400 校验错，不是 TypeError
    const rawBody = (body: string) =>
      app.request("/api/auto-scan", { method: "POST", headers: { "content-type": "application/json" }, body })
    expect((await rawBody("null")).status).toBe(400)
    expect((await rawBody("[1,2]")).status).toBe(400) // 数组同理：不是对象就该 400
    // 报错必须写 minutes（本端点的请求字段）：写配置字段名的话，照着报错重试的集成方
    // 会带着 {"autoScanMinutes": 5} 死循环撞 400
    expect(((await (await post({ minutes: -1 })).json()) as { error: string }).error).toContain("minutes")
    expect(((await (await post({ minutes: -1 })).json()) as { error: string }).error).not.toContain("autoScanMinutes")
    // 和 PUT /api/config 同口径：Infinity 和超上限都要挡住，否则 setInterval 溢出成 1ms。
    // Infinity 必须用原始 JSON 文本喂进来——JSON.stringify(Infinity) 会先变成 null，
    // 那样走的是「不是数字」那条分支，测不到真正的 Infinity 路径
    const raw = (body: string) =>
      app.request("/api/auto-scan", { method: "POST", headers: { "content-type": "application/json" }, body })
    expect((await raw('{"minutes": 1e999}')).status).toBe(400)
    expect((await post({ minutes: 43200 })).status).toBe(400)
    expect(calls).toEqual([30, 0]) // 校验失败不应调用 setAutoScan
    t.cleanup()
  })

  it("GET /api/scan reports the last full-scan time and watch coverage", async () => {
    const t = setup()
    // 未注入（还没扫完过一轮）：null + 全零覆盖，而不是报错或缺字段
    expect(await (await t.app.request("/api/scan")).json()).toEqual({
      lastScanAt: null,
      watch: { watched: 0, total: 0 },
    })

    const at = "2026-07-27T03:14:00.000Z"
    const app = createApi(t.store, t.configFile, {
      lastScanAt: () => at,
      watchCoverage: () => ({ watched: 200, total: 250 }),
    })
    expect(await (await app.request("/api/scan")).json()).toEqual({
      lastScanAt: at,
      watch: { watched: 200, total: 250 },
    })
    t.cleanup()
  })

  // 监听上限硬编码时，超出的仓库为什么不刷新是无法回答的问题——常驻托盘的应用里
  // 那条 console.log 没人看得到。上限必须可设，且设完要把真实覆盖数报回界面
  it("POST /api/watch-limit 设置上限并回报覆盖数，校验非负整数", async () => {
    const t = setup()
    const calls: number[] = []
    const app = createApi(t.store, t.configFile, {
      setWatchLimit: async (n) => void calls.push(n),
      watchCoverage: () => ({ watched: 100, total: 250 }),
    })
    const post = (body: unknown) =>
      app.request("/api/watch-limit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

    const ok = await post({ limit: 100 })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ ok: true, watchLimit: 100, watch: { watched: 100, total: 250 } })
    expect((await post({ limit: 0 })).status).toBe(200) // 0 = 无上限，是合法值

    expect((await post({})).status).toBe(400) // 缺 limit：不挡住会落盘成 null → 静默无上限
    expect((await post({ limit: -1 })).status).toBe(400)
    expect((await post({ limit: 1.5 })).status).toBe(400)
    expect((await post({ limit: "100" })).status).toBe(400)
    // body 为 JSON `null` 不能 500（对 null 取属性的 TypeError）；报错写 limit（请求字段）而非配置字段名
    const rawBody = (body: string) =>
      app.request("/api/watch-limit", { method: "POST", headers: { "content-type": "application/json" }, body })
    expect((await rawBody("null")).status).toBe(400)
    expect(((await (await post({ limit: -1 })).json()) as { error: string }).error).toContain("limit")
    expect(((await (await post({ limit: -1 })).json()) as { error: string }).error).not.toContain("watchLimit")
    expect(calls).toEqual([100, 0]) // 校验失败不应调用 setWatchLimit
    t.cleanup()
  })

  it("GET /api/repos/:id returns 404 for unknown id", async () => {
    const t = setup()
    const res = await t.app.request("/api/repos/nope")
    expect(res.status).toBe(404)
    t.cleanup()
  })

  it("POST /api/scan rescans and returns repos", async () => {
    const t = setup()
    const res = await t.app.request("/api/scan", { method: "POST" })
    expect(res.status).toBe(200)
    expect(await res.json()).toHaveLength(1)
    t.cleanup()
  })

  // autoWatch / autoScanMinutes 有运行期副作用（监听器和重扫定时器）。
  // 通用写入口只落盘的话，读回来的值和真正在跑的东西能一直不一致到进程退出——面板显示
  // 「每 10 分钟」，实际还是启动时那个间隔，且毫无迹象。applyConfig 拿到 next+prev，
  // 由它逐字段 diff、只重装真变了的——这里验证两份配置传得对
  it("PUT /api/config 落盘后携带新旧配置调用 applyConfig", async () => {
    const t = setup()
    const calls: Array<{ next: number; prev: number }> = []
    const app = createApi(t.store, t.configFile, {
      applyConfig: async (next, prev) => void calls.push({ next: next.autoScanMinutes, prev: prev.autoScanMinutes }),
    })
    const put = (body: unknown) =>
      app.request("/api/config", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

    expect((await put({ autoScanMinutes: 10 })).status).toBe(200)
    expect(calls).toEqual([{ next: 10, prev: 30 }]) // 落盘之后拿着新旧两份配置重装
    expect(loadConfig(t.configFile).autoScanMinutes).toBe(10)

    await put({ notes: { x: "hi" } }) // 无关写入：next 与 prev 相同，diff 后什么都不会重装
    expect(calls[1]).toEqual({ next: 10, prev: 10 })
    t.cleanup()
  })

  it("starts the shared remote schedule when global or per-repo auto-pull is enabled", async () => {
    const t = setup()
    try {
      const [repo] = await t.store.refreshAll()
      const applyConfig = vi.fn(async () => {})
      const app = createApi(t.store, t.configFile, { applyConfig })
      const put = (patch: Partial<Config>) => app.request("/api/config", {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(patch),
      })
      expect(await (await put({ autoPull: true })).json()).toMatchObject({ autoPull: true, autoFetchMinutes: 60 })
      await put({ autoFetchMinutes: 17 })
      expect(await (await put({ autoPull: false })).json()).toMatchObject({ autoFetchMinutes: 17 })
      expect(await (await put({ autoPull: true })).json()).toMatchObject({ autoFetchMinutes: 17 })
      await put({ autoPull: false, autoFetchMinutes: 0 })
      const response = await app.request(`/api/repos/${repo.id}/meta`, {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ autoPull: true }),
      })
      expect(response.headers.get("X-Repo-Radar-Remote-Refresh-Minutes")).toBe("60")
      expect(loadConfig(t.configFile)).toMatchObject({ autoFetchMinutes: 60, autoPull: false, autoPullOverrides: { [repo.id]: true } })
      expect(applyConfig).toHaveBeenLastCalledWith(expect.objectContaining({ autoFetchMinutes: 60 }), expect.objectContaining({ autoFetchMinutes: 0 }))
    } finally {
      t.cleanup()
    }
  })

  // 清单导入改写的是 config.manualRepos，而导入进来的仓库多半落在所有扫描根之外（跨机器清单的
  // 常见情形）——applyConfig 的 manualRepos 分支是**唯一**会给这类仓库建立监听句柄的地方。
  // 只落盘不调它的话，前端随后那次 POST /api/scan（force=false，收尾走 applyRepos）只会把它
  // 加进归属映射表：卡片出现了，内容却直到进程结束都不会实时刷新
  it("POST /api/manifest/import 落盘后携带新旧配置调用 applyConfig", async () => {
    const t = setup()
    const calls: { next: string[]; prev: string[] }[] = []
    const app = createApi(t.store, t.configFile, {
      applyConfig: async (next, prev) => void calls.push({ next: next.manualRepos, prev: prev.manualRepos }),
    })
    const imported = makeRepo()
    const manifest = { version: 1, exportedAt: "", repos: [{ name: "x", path: imported, remote: null, group: "", tags: [] }] }
    const res = await app.request("/api/manifest/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ manifest }),
    })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { added: number }).added).toBe(1)
    expect(loadConfig(t.configFile).manualRepos).toContain(imported) // 确实落了盘
    expect(calls).toHaveLength(1)
    expect(calls[0].next).toContain(imported)
    // prev 必须是导入**之前**的那一份：就地改写 cfg 再当 prev 传的话，applyConfig 逐字段
    // diff 会看到两份一模一样的 manualRepos，于是照样一个句柄都不建
    expect(calls[0].prev).not.toContain(imported)
    t.cleanup()
  })

  // 同机导入：清单里的路径已落在某个扫描根下 → 已由 scan() 跟踪，不再写进 manualRepos
  it("POST /api/manifest/import counts repos under a scan root as already tracked", async () => {
    const t = setup()
    const cfg = loadConfig(t.configFile)
    saveConfig(t.configFile, { ...cfg, roots: [dirname(t.repo)], manualRepos: [] })
    const manifest = { version: 1, exportedAt: "", repos: [{ name: "x", path: t.repo, remote: null, group: "", tags: [] }] }
    const res = await t.app.request("/api/manifest/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ manifest }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ added: 0, alreadyTracked: 1 })
    expect(loadConfig(t.configFile).manualRepos).toEqual([])
    t.cleanup()
  })

  // 落盘成功后 applyWatch 才抛错（chokidar EMFILE 等）不能整个 500：配置确实存上了，
  // 500 会让客户端以为没存上而重试/回滚 UI。以磁盘为准返回 200，错误进日志
  it("PUT /api/config 在 applyConfig 抛错时仍返回已保存的配置", async () => {
    const t = setup()
    const app = createApi(t.store, t.configFile, {
      applyConfig: async () => {
        throw new Error("EMFILE")
      },
    })
    const res = await app.request("/api/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ autoScanMinutes: 10 }),
    })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { autoScanMinutes: number }).autoScanMinutes).toBe(10)
    expect(loadConfig(t.configFile).autoScanMinutes).toBe(10) // 磁盘上确实是新值
    t.cleanup()
  })

  it("PUT /api/config 拒绝会让 setInterval 溢出/落盘成 null 的间隔", async () => {
    const t = setup()
    const put = (body: string) =>
      t.app.request("/api/config", { method: "PUT", headers: { "content-type": "application/json" }, body })

    expect((await put('{"autoScanMinutes": 1e999}')).status).toBe(400) // JSON.parse → Infinity
    expect((await put('{"autoScanMinutes": 43200}')).status).toBe(400) // 30 天，超 32 位毫秒
    expect(loadConfig(t.configFile).autoScanMinutes).toBe(30) // 一个都没落盘
    t.cleanup()
  })

  it("PUT /api/config returns 400 for malformed JSON body", async () => {
    const t = setup()
    const res = await t.app.request("/api/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: "{not json",
    })
    expect(res.status).toBe(400)
    t.cleanup()
  })

  it("GET/PUT /api/config round-trips and validates roots", async () => {
    const t = setup()
    const bad = await t.app.request("/api/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ roots: "not-an-array" }),
    })
    expect(bad.status).toBe(400)

    const ok = await t.app.request("/api/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ roots: ["D:\\somewhere"] }),
    })
    expect(ok.status).toBe(200)

    const got = (await (await t.app.request("/api/config")).json()) as Config
    expect(got.roots).toEqual(["D:\\somewhere"])
    expect(got.excludes).toEqual(DEFAULT_CONFIG.excludes) // 未提交字段保持
    t.cleanup()
  })

  it("PUT /api/config rejects wrong-typed non-roots fields with 400", async () => {
    const t = setup()
    const res = await t.app.request("/api/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tags: null }),
    })
    expect(res.status).toBe(400)
    t.cleanup()
  })

  // C1：应用自己刚往磁盘上写过东西的端点必须绕开指纹缓存（见 store.ts 的 RefreshOptions）。
  // 断言「刷新时传了 skipCache」而不是断言数据本身：本文件的 store 不带 RepoCache，
  // 数据层面两条路完全一样，要钉住的恰恰是这条线路有没有接上。少了它，用户点「清理已合并
  // 分支」→ git 真的删了 → 指纹当年不变 → 命中缓存 → 响应和广播里仍是那些已删掉的分支
  it("prune-branches / mutateRepo / commit / 批量动作 一律以 skipCache 刷新", async () => {
    const t = setup()
    git(t.repo, "branch", "feature-done")
    await t.store.refreshAll()
    const id = t.store.list()[0].id
    expect(t.store.get(id)!.mergedBranches).toEqual(["feature-done"]) // 前提：确有可删分支，否则端点会提前返回

    const spy = vi.spyOn(RepoStore.prototype, "refreshOne")
    try {
      const pruned = await t.app.request(`/api/repos/${id}/prune-branches`, { method: "POST" })
      expect(pruned.status).toBe(200)
      expect(((await pruned.json()) as { repo: { mergedBranches: string[] } }).repo.mergedBranches).toEqual([])

      const stashed = await t.app.request(`/api/repos/${id}/stash/create`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "m" }),
      })
      expect(stashed.status).toBe(200)

      const committed = await t.app.request(`/api/repos/${id}/commit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "m" }),
      })
      expect(committed.status).toBe(200)

      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(3)
      for (const call of spy.mock.calls) expect(call[1]).toEqual({ skipCache: true })
    } finally {
      spy.mockRestore()
      t.cleanup()
    }
  })

  it("requires matching fetch confirmations and updates only the reviewed tracking branch", async () => {
    const repo = makeBehindRepo()
    const bare = git(repo, "remote", "get-url", "origin").trim()
    const tip = git(bare, "rev-parse", "main").trim()
    const before = git(repo, "rev-parse", "HEAD").trim()
    git(bare, "branch", "unmapped", "main")
    git(repo, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/reviewed")
    const config = { ...structuredClone(DEFAULT_CONFIG), manualRepos: [repo] }
    const store = new RepoStore(() => config)
    await store.refreshAll()
    const id = store.list()[0].id
    const app = createApi(store, join(repo, ".git", "test.json"))
    const post = (url: string, data: object) => app.request(url, { method: "POST", body: JSON.stringify(data) })
    const single = `/api/repos/${id}/fetch`
    const batch = { action: "fetch", repoIds: [id] }
    expect((await post("/api/repos/nope/fetch", {})).status).toBe(404)
    expect((await post(single, {})).status).toBe(400)
    expect((await post("/api/batch", batch)).status).toBe(400)
    const preview = async () => {
      const res = await post("/api/fetch-preview", { repoIds: [id, "missing"] })
      const { items } = await res.json() as { items: FetchPreview[] }
      expect(items[1]).toEqual({ repoId: "missing", error: "fetchUnavailable" })
      expect(JSON.stringify(items)).not.toContain(basename(bare))
      expect(items[0]).toMatchObject({ remote: "origin", refs: [{ source: "main", tracking: "origin/reviewed", head: tip }] })
      if ("error" in items[0]) throw new Error(items[0].error)
      return [{ repoId: id, revision: items[0].revision }]
    }
    const refs = git(repo, "show-ref")
    const fetches = await preview()
    expect(git(repo, "show-ref")).toBe(refs)
    expect((await post(single, { fetches: [{ ...fetches[0], repoId: "other" }] })).status).toBe(400)
    expect((await post("/api/batch", { ...batch, repoIds: [id, "other"], fetches })).status).toBe(400)
    git(repo, "remote", "set-url", "origin", bare + "/.")
    expect((await post(single, { fetches })).status).toBe(200)
    expect((await post("/api/batch", { ...batch, fetches })).status).toBe(200)
    expect(await drainRepoLocks(15000)).toBe(true)
    expect(git(repo, "show-ref")).toBe(refs)
    const ok = await post(single, { fetches: await preview() })
    expect(((await ok.json()) as { taskId: string }).taskId).toMatch(/^batch-/)
    expect(await drainRepoLocks(15000)).toBe(true)
    expect(git(repo, "rev-parse", "origin/reviewed").trim()).toBe(tip)
    expect(git(repo, "branch", "-r", "--list", "origin/unmapped")).toBe("")
    expect(git(repo, "rev-parse", "HEAD").trim()).toBe(before)
  })

  it("POST /api/repos/:id/<malformed action> returns 404 and runs nothing", async () => {
    const t = setup()
    await t.store.refreshAll()
    const id = t.store.list()[0].id
    for (const bad of ["fetchx", "pullrequest", "xpush", "randomstring"]) {
      const res = await t.app.request(`/api/repos/${id}/${bad}`, { method: "POST" })
      expect(res.status).toBe(404)
    }
    t.cleanup()
  })

  it("requires a matching confirmation for single and batch push without exposing push URLs", async () => {
    const repo = makeRepoWithUpstream()
    const bare = git(repo, "remote", "get-url", "origin").trim()
    const before = git(bare, "rev-parse", "main")
    const config = { ...structuredClone(DEFAULT_CONFIG), manualRepos: [repo] }
    const store = new RepoStore(() => config)
    await store.refreshAll()
    const id = store.list()[0].id
    const app = createApi(store, join(repo, ".git", "test.json"))
    const post = (url: string, data: object) => app.request(url, { method: "POST", body: JSON.stringify(data) })
    const preview = await post("/api/push-preview", { repoIds: [id, "missing"] })
    const { items } = await preview.json() as { items: PushPreview[] }
    expect(items[1]).toEqual({ repoId: "missing", error: "pushUnavailable" })
    expect(JSON.stringify(items[0])).not.toContain(basename(bare))
    if ("error" in items[0]) throw new Error(items[0].error)
    const single = `/api/repos/${id}/push`
    const batch = { action: "push", repoIds: [id] }
    const pushes = [{ repoId: id, revision: items[0].revision }]
    expect((await post(single, {})).status).toBe(400)
    expect((await post("/api/batch", batch)).status).toBe(400)
    expect((await post("/api/batch", { ...batch, repoIds: [id, "other"], pushes })).status).toBe(400)
    expect((await post(single, { pushes: [{ ...pushes[0], repoId: "other" }] })).status).toBe(400)
    git(repo, "commit", "--allow-empty", "-m", "unexpected")
    expect((await post("/api/batch", { ...batch, pushes })).status).toBe(200)
    await drainRepoLocks(15000)
    expect(git(bare, "rev-parse", "main")).toBe(before)
    const fresh = await (await post("/api/push-preview", { repoIds: [id] })).json() as { items: PushPreview[] }
    expect((await post(single, { pushes: fresh.items })).status).toBe(200)
    await drainRepoLocks(15000)
    expect(git(bare, "rev-parse", "main")).toBe(git(repo, "rev-parse", "HEAD"))
  })

  it("requires reviewed pulls and reads the live upstream even with stale tracking refs", async () => {
    const repo = makeBehindRepo()
    const bare = git(repo, "remote", "get-url", "origin").trim()
    const before = git(repo, "rev-parse", "HEAD")
    const tip = git(bare, "rev-parse", "main")
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")
    const config = { ...structuredClone(DEFAULT_CONFIG), manualRepos: [repo] }
    const store = new RepoStore(() => config)
    await store.refreshAll()
    const id = store.list()[0].id
    const app = createApi(store, join(repo, ".git", "test.json"))
    const post = (url: string, data: object) => app.request(url, { method: "POST", body: JSON.stringify(data) })
    const single = `/api/repos/${id}/pull`
    const batch = { action: "pull", repoIds: [id] }
    expect((await post(single, {})).status).toBe(400)
    expect((await post("/api/batch", batch)).status).toBe(400)
    const { items } = await (await post("/api/pull-preview", batch)).json() as { items: PullPreview[] }
    expect(items[0]).toMatchObject({ branch: "main", remote: "origin", destination: "main", head: tip.trim(), localHead: before.trim() })
    expect(JSON.stringify(items)).not.toContain(basename(bare))
    expect(git(repo, "rev-parse", "origin/main")).toBe(before)
    expect((await post("/api/batch", { ...batch, pulls: [{ ...items[0], repoId: "other" }] })).status).toBe(400)
    expect((await post(single, { pulls: items })).status).toBe(200)
    await drainRepoLocks(15000)
    expect(git(repo, "rev-parse", "HEAD")).toBe(tip)
  })

  it("POST /api/batch rejects invalid actions and returns a taskId for a reviewed fetch", async () => {
    const t = setup()
    const remote = makeRepo({ commits: 2 })
    git(t.repo, "remote", "add", "origin", remote)
    await t.store.refreshAll()
    const bad = await t.app.request("/api/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "reset", repoIds: [] }),
    })
    expect(bad.status).toBe(400)
    const repoIds = [t.store.list()[0].id]
    const preview = await t.app.request("/api/fetch-preview", { method: "POST", body: JSON.stringify({ repoIds }) })
    const { items: fetches } = await preview.json() as { items: FetchPreview[] }
    const ok = await t.app.request("/api/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "fetch", repoIds, fetches }),
    })
    expect(ok.status).toBe(200)
    expect(((await ok.json()) as { taskId: string }).taskId).toMatch(/^batch-/)
    expect(await drainRepoLocks(15000)).toBe(true)
    expect(git(t.repo, "rev-parse", "origin/main")).toBe(git(remote, "rev-parse", "main"))
    t.cleanup()
  })

  it("POST /api/repos/:id/open uses the injected opener", async () => {
    const t = setup()
    await t.store.refreshAll()
    const id = t.store.list()[0].id
    const badTarget = await t.appWithOpen.request(`/api/repos/${id}/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: "browser" }),
    })
    expect(badTarget.status).toBe(400)
    const res = await t.appWithOpen.request(`/api/repos/${id}/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: "editor" }),
    })
    expect(res.status).toBe(200)
    expect(t.opened).toEqual([{ template: 'code "{path}"', path: t.store.get(id)!.path }])
    t.cleanup()
  })

  // 命令模板可以被清空——「扫描与打开方式」弹窗里就有这三个输入框。空模板必须当场拒掉：
  // 放它往下走的话 spawn("") 静默无事发生，lastOpened 却照写、接口照回 200，
  // 卡片立刻显示「刚刚打开」并跳到「最近打开」排序最前面，而根本没有程序被启动
  it("POST /api/repos/:id/open 拒绝空命令模板，且不写 lastOpened", async () => {
    const t = setup()
    await t.store.refreshAll()
    const id = t.store.list()[0].id
    const cfg = loadConfig(t.configFile)
    saveConfig(t.configFile, { ...cfg, open: { ...cfg.open, terminal: "  " } })

    const res = await t.appWithOpen.request(`/api/repos/${id}/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: "terminal" }),
    })

    expect(res.status).toBe(400)
    expect(t.opened).toEqual([]) // 没有 spawn
    expect(loadConfig(t.configFile).lastOpened[id]).toBeUndefined() // 也没有「刚刚打开」
    t.cleanup()
  })

  // 打开失败：服务端只回错误码（openFailed:<程序名>），spawn 的英文原文（含绝对路径）留日志；
  // 界面按当前语言翻成「去设置里改打开命令」
  it("POST /api/repos/:id/open 失败时回错误码而不是原始 spawn 报文", async () => {
    const t = setup()
    await t.store.refreshAll()
    const id = t.store.list()[0].id
    const app = createApi(t.store, t.configFile, {
      openFn: () => {
        throw Object.assign(new Error("spawn code ENOENT"), { path: "code", code: "ENOENT" })
      },
    })
    const res = await app.request(`/api/repos/${id}/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: "editor" }),
    })
    expect(res.status).toBe(502)
    expect(((await res.json()) as { error: string }).error).toBe("openFailed:code")
    expect(loadConfig(t.configFile).lastOpened[id]).toBeUndefined() // 失败不写「刚刚打开」
    t.cleanup()
  })

  // 手动刷新 GitHub 的结果原样回给界面（ok/reason：ghMissing / ghNotLoggedIn / noRepos）
  it("POST /api/github/refresh forwards the refresh result", async () => {
    const t = setup()
    const app = createApi(t.store, t.configFile, { refreshInbox: async () => ({ ok: false, reason: "ghNotLoggedIn" }) })
    const res = await app.request("/api/github/refresh", { method: "POST" })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: false, reason: "ghNotLoggedIn" })
    // 没有注入钩子的部署（纯服务器模式）：端点照旧可用
    expect(await (await t.app.request("/api/github/refresh", { method: "POST" })).json()).toEqual({ ok: true })
    t.cleanup()
  })

  it("GET /api/repos rejects disallowed origins and accepts allowed/absent ones", async () => {
    const t = setup()
    await t.store.refreshAll()

    const forbidden = await t.app.request("/api/repos", { headers: { origin: "https://evil.example" } })
    expect(forbidden.status).toBe(403)

    const allowed = await t.app.request("/api/repos", { headers: { origin: `http://127.0.0.1:${DEFAULT_PORT}` } })
    expect(allowed.status).toBe(200)

    const noOrigin = await t.app.request("/api/repos")
    expect(noOrigin.status).toBe(200)

    t.cleanup()
  })

  // 5173 是 vite 的默认端口，用户机器上任何别的前端项目、或一个恶意页面都可能跑在那上面。
  // Origin 校验是本服务对 API 的唯一跨站防线（全程不发 CORS 头），而破坏性端点（exec、discard、
  // pull/push、open）全是无需预检的简单请求——放行 5173 只能是开发模式下的显式选择
  it("vite dev origin 默认被拒，只有显式开 devOrigins 才放行", async () => {
    const t = setup()
    await t.store.refreshAll()

    const blocked = await t.app.request("/api/repos", { headers: { origin: "http://localhost:5173" } })
    expect(blocked.status).toBe(403)

    const dev = createApi(t.store, t.configFile, { devOrigins: true })
    const allowed = await dev.request("/api/repos", { headers: { origin: "http://localhost:5173" } })
    expect(allowed.status).toBe(200)

    t.cleanup()
  })

  it("GET /api/stats/heatmap and /api/stats/activity respond with data", async () => {
    const t = setup()
    await t.store.refreshAll()
    const heat = (await (await t.app.request("/api/stats/heatmap?days=30")).json()) as { days: unknown[] }
    expect(Array.isArray(heat.days)).toBe(true)
    const act = (await (await t.app.request("/api/stats/activity")).json()) as { repos: unknown[] }
    expect(act.repos).toHaveLength(1)
    const missing = await t.app.request("/api/stats/heatmap?repoId=nope")
    expect(missing.status).toBe(404)
    t.cleanup()
  })

  it("GET /api/repos/:id/detail returns commits and stashes; 404 unknown", async () => {
    const t = setup()
    await t.store.refreshAll()
    const id = t.store.list()[0].id
    const res = await t.app.request(`/api/repos/${id}/detail`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { recentCommits: unknown[]; stashes: unknown[] }
    expect(Array.isArray(body.recentCommits)).toBe(true)
    expect(Array.isArray(body.stashes)).toBe(true)
    expect((await t.app.request("/api/repos/nope/detail")).status).toBe(404)
    t.cleanup()
  })

  it("GET /api/repos/:id/diff returns diff/untracked keys; 404 unknown", async () => {
    const t = setup()
    await t.store.refreshAll()
    const id = t.store.list()[0].id
    writeFileSync(join(t.repo, "untracked.txt"), "x")
    const res = await t.app.request(`/api/repos/${id}/diff`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { diff: string; untracked: string[] }
    expect(typeof body.diff).toBe("string")
    expect(body.untracked).toContain("untracked.txt")
    expect((await t.app.request("/api/repos/nope/diff")).status).toBe(404)
    t.cleanup()
  })

  it("previews root and merge commits against their first parent without reading local changes", async () => {
    const t = setup()
    try {
      const root = git(t.repo, "rev-parse", "HEAD").trim()
      git(t.repo, "switch", "-q", "-c", "feature")
      writeFileSync(join(t.repo, "中文 name.txt"), "feature\n")
      git(t.repo, "add", "-A")
      git(t.repo, "commit", "-m", "feature")
      git(t.repo, "switch", "-q", "main")
      writeFileSync(join(t.repo, "f0.txt"), "main\n")
      git(t.repo, "commit", "-am", "main")
      git(t.repo, "merge", "--no-ff", "feature", "-m", "merge")
      writeFileSync(join(t.repo, "中文 name.txt"), "local only\n")
      await t.store.refreshAll()
      const id = t.store.list()[0].id
      const preview = async (sha: string) => {
        const response = await t.app.request(`/api/repos/${id}/commits/${sha}/diff`)
        expect(response.status).toBe(200)
        return ((await response.json()) as { diff: string }).diff
      }
      git(t.repo, "config", "color.diff", "always")
      git(t.repo, "config", "diff.external", "missing-diff-helper")
      expect(await preview(root.toUpperCase())).toContain("+v0")
      const merge = await preview(git(t.repo, "rev-parse", "HEAD").trim())
      expect(merge).toContain("中文 name.txt")
      expect(merge).toContain("+feature")
      expect(merge).not.toMatch(/local only|f0\.txt|\x1b/)
    } finally {
      t.cleanup()
    }
  })

  it("accepts only full object IDs shown in the registered repository's last ten commits", async () => {
    const t = setup()
    try {
      const root = git(t.repo, "rev-parse", "HEAD").trim()
      for (let i = 0; i < 10; i++) git(t.repo, "commit", "--allow-empty", "-m", String(i))
      await t.store.refreshAll()
      const id = t.store.list()[0].id
      const get = (hash: string) => t.app.request(`/api/repos/${id}/commits/${hash}/diff`)
      expect((await t.app.request(`/api/repos/nope/commits/${root}/diff`)).status).toBe(404)
      for (const invalid of ["HEAD", "--all", root.slice(0, 12), root + "~1"]) {
        expect((await get(invalid)).status).toBe(400)
      }
      expect((await get("0".repeat(64))).status).toBe(404)
      expect((await get(root)).status).toBe(404)
      expect(await (await get(git(t.repo, "rev-parse", "HEAD~9").trim())).json()).toEqual({ diff: "" })
    } finally {
      t.cleanup()
    }
  })

  it("stages and reviews one file before a staged-only commit", async () => {
    const t = setup()
    try {
      writeFileSync(join(t.repo, "one.txt"), "only this")
      writeFileSync(join(t.repo, "two.txt"), "leave this")
      await t.store.refreshAll()
      const base = `/api/repos/${t.store.list()[0].id}`
      const { head, branch } = await (await t.app.request(`${base}/index`)).json() as IndexState
      const post = (endpoint: string, fields: object) => t.app.request(`${base}/${endpoint}`, {
        method: "POST", body: JSON.stringify({ branch, head, ...fields }),
      })
      expect(await (await post("index", { action: "stage", file: "one.txt" })).json()).toMatchObject({ result: { ok: true } })
      const preview = await (await t.app.request(`${base}/diff?scope=staged`)).json() as RepoDiff
      expect(preview.diff).toContain("only this")
      expect(preview.untracked).toEqual([])
      const { revision } = preview
      expect(revision).toBeTruthy()
      expect((await post("commit", { message: "One", scope: "staged" })).status).toBe(400)
      git(t.repo, "reset", "--", "one.txt")
      git(t.repo, "add", "two.txt")
      const commit = { message: "One", scope: "staged", revision }
      expect(await (await post("commit", commit)).json()).toMatchObject({ ok: false, message: "index.stale" })
      git(t.repo, "reset", "--", "two.txt")
      git(t.repo, "add", "one.txt")
      expect(await (await post("commit", commit)).json()).toMatchObject({ ok: true })
      expect(git(t.repo, "status", "--porcelain").trim()).toBe("?? two.txt")
    } finally {
      t.cleanup()
    }
  })

  it("POST /api/repos/:id/commit commits a dirty repo; validates body and id", async () => {
    const t = setup()
    await t.store.refreshAll()
    const id = t.store.list()[0].id
    writeFileSync(join(t.repo, "dirty.txt"), "x")

    const noMessage = await t.app.request(`/api/repos/${id}/commit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    })
    expect(noMessage.status).toBe(400)

    const missing = await t.app.request("/api/repos/nope/commit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "wip" }),
    })
    expect(missing.status).toBe(404)

    const res = await t.app.request(`/api/repos/${id}/commit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "wip" }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; message: string }
    expect(body.ok).toBe(true)
    t.cleanup()
  })

  it("PATCH /api/repos/:id/meta updates favorite, tags and group override", async () => {
    const t = setup()
    await t.store.refreshAll()
    const id = t.store.list()[0].id

    const fav = await t.app.request(`/api/repos/${id}/meta`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ favorite: true, tags: ["web"], group: "手动组" }),
    })
    expect(fav.status).toBe(200)
    const body = (await fav.json()) as { favorite: boolean; tags: string[]; group: string }
    expect(body.favorite).toBe(true)
    expect(body.tags).toEqual(["web"])
    expect(body.group).toBe("手动组")

    // 落盘校验
    const cfg = loadConfig(t.configFile)
    expect(cfg.favorites).toContain(id)
    expect(cfg.tags[id]).toEqual(["web"])
    expect(cfg.groupOverrides[id]).toBe("手动组")

    // 清除分组覆盖：回退推导分组
    const cleared = await t.app.request(`/api/repos/${id}/meta`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ group: null }),
    })
    expect(cleared.status).toBe(200)
    expect(loadConfig(t.configFile).groupOverrides[id]).toBeUndefined()

    // 取消收藏 + 清空标签
    await t.app.request(`/api/repos/${id}/meta`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ favorite: false, tags: [] }),
    })
    const cfg2 = loadConfig(t.configFile)
    expect(cfg2.favorites).not.toContain(id)
    expect(cfg2.tags[id]).toBeUndefined()

    t.cleanup()
  })

  it("PATCH /api/repos/:id/meta clears group override on empty string and reverts to derived group", async () => {
    const t = setup()
    await t.store.refreshAll()
    const id = t.store.list()[0].id
    const derived = t.store.get(id)!.group // 覆盖前的推导分组
    await t.app.request(`/api/repos/${id}/meta`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ group: "临时" }),
    })
    const cleared = await t.app.request(`/api/repos/${id}/meta`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ group: "  " }), // 空白串等同清除
    })
    expect(cleared.status).toBe(200)
    expect(((await cleared.json()) as { group: string }).group).toBe(derived)
    expect(loadConfig(t.configFile).groupOverrides[id]).toBeUndefined()
    t.cleanup()
  })

  it("PATCH /api/repos/:id/meta trims and dedupes tags before persisting", async () => {
    const t = setup()
    await t.store.refreshAll()
    const id = t.store.list()[0].id
    const res = await t.app.request(`/api/repos/${id}/meta`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tags: [" web ", "web", "", "tool"] }),
    })
    expect(((await res.json()) as { tags: string[] }).tags).toEqual(["web", "tool"])
    t.cleanup()
  })

  it("PATCH /api/repos/:id/meta validates id and body", async () => {
    const t = setup()
    await t.store.refreshAll()
    const id = t.store.list()[0].id
    expect((await t.app.request("/api/repos/nope/meta", { method: "PATCH", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(404)
    const bad = (body: unknown) =>
      t.app.request(`/api/repos/${id}/meta`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    expect((await bad({ favorite: "yes" })).status).toBe(400)
    expect((await bad({ tags: "web" })).status).toBe(400)
    expect((await bad({ group: 5 })).status).toBe(400)
    expect((await bad({ archived: "yes" })).status).toBe(400)
    expect((await bad({ note: 5 })).status).toBe(400)
    t.cleanup()
  })

  it("PATCH /api/repos/:id/meta updates note and archived state", async () => {
    const t = setup()
    await t.store.refreshAll()
    const id = t.store.list()[0].id

    const set = await t.app.request(`/api/repos/${id}/meta`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ note: "下次做 X", archived: true }),
    })
    expect(set.status).toBe(200)
    const body = (await set.json()) as { note: string | null; archived: boolean }
    expect(body.note).toBe("下次做 X")
    expect(body.archived).toBe(true)

    const cfg = loadConfig(t.configFile)
    expect(cfg.notes[id]).toBe("下次做 X")
    expect(cfg.archived).toContain(id)

    // 清空便签
    const cleared = await t.app.request(`/api/repos/${id}/meta`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ note: "" }),
    })
    expect(cleared.status).toBe(200)
    expect(((await cleared.json()) as { note: string | null }).note).toBeNull()
    expect(loadConfig(t.configFile).notes[id]).toBeUndefined()

    // 取消归档
    const unarchived = await t.app.request(`/api/repos/${id}/meta`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ archived: false }),
    })
    expect(unarchived.status).toBe(200)
    expect(((await unarchived.json()) as { archived: boolean }).archived).toBe(false)
    expect(loadConfig(t.configFile).archived).not.toContain(id)

    t.cleanup()
  })

  it("GET /api/worklog returns commits in range and validates the range", async () => {
    const t = setup()
    await t.store.refreshAll()
    for (const day of ["2026-13-01", "2026-02-29", "2024-02-30", "2026-04-31"]) {
      const bad = await t.app.request(`/api/worklog?since=${day}&until=${day}`)
      expect(bad.status).toBe(400)
    }
    const leap = await t.app.request("/api/worklog?since=2024-02-29&until=2024-02-29")
    expect(leap.status).toBe(200)
    const reversed = await t.app.request("/api/worklog?since=2026-07-15&until=2026-07-10")
    expect(reversed.status).toBe(400) // since > until
    const d = new Date()
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` // 本地今天
    const ok = await t.app.request(`/api/worklog?since=2000-01-01&until=${today}`)
    expect(ok.status).toBe(200)
    const body = (await ok.json()) as { commits: { subject: string }[]; since: string; until: string }
    expect(Array.isArray(body.commits)).toBe(true)
    expect(body.commits.length).toBeGreaterThan(0) // fixture 仓库的 c0 提交（今天）应在范围内
    t.cleanup()
  })

  it("GET /api/stats/activity excludes archived repos", async () => {
    const t = setup()
    await t.store.refreshAll()
    const id = t.store.list()[0].id
    const before = (await (await t.app.request("/api/stats/activity")).json()) as { repos: { id: string }[] }
    expect(before.repos.some((r) => r.id === id)).toBe(true)

    await t.app.request(`/api/repos/${id}/meta`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ archived: true }) })
    const after = (await (await t.app.request("/api/stats/activity")).json()) as { repos: { id: string }[] }
    expect(after.repos.some((r) => r.id === id)).toBe(false)
    t.cleanup()
  })

  function stashSetup() {
    const dir = mkdtempSync(join(tmpdir(), "rr-stash-"))
    const configFile = join(dir, "config.json")
    const repo = makeRepo({ stash: true })
    saveConfig(configFile, { ...structuredClone(DEFAULT_CONFIG), manualRepos: [repo] })
    const store = new RepoStore(() => loadConfig(configFile))
    const app = createApi(store, configFile)
    return { app, store, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
  }
  type StashList = { repos: { id: string; stashes: { sha: string }[] }[] }
  const jsonPost = (app: ReturnType<typeof createApi>, url: string, body: unknown) =>
    app.request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

  it("GET /api/stashes aggregates repos that actually have stashes", async () => {
    const t = stashSetup()
    await t.store.refreshAll()
    const body = (await (await t.app.request("/api/stashes")).json()) as StashList
    expect(body.repos).toHaveLength(1)
    expect(body.repos[0].stashes).toHaveLength(1)
    expect(body.repos[0].stashes[0].sha).toMatch(/^[0-9a-f]{40}$/)
    const selected = await t.app.request(`/api/stashes?repoId=${body.repos[0].id}`)
    expect(await selected.json()).toEqual(body)
    const missing = await t.app.request("/api/stashes?repoId=missing")
    expect(await missing.json()).toEqual({ repos: [] })
    t.cleanup()
  })

  it("GET /api/repos/:id/stash/:sha/diff returns patch; validates sha; 404s unknown", async () => {
    const t = stashSetup()
    await t.store.refreshAll()
    const { id, stashes } = ((await (await t.app.request("/api/stashes")).json()) as StashList).repos[0]
    const ok = await t.app.request(`/api/repos/${id}/stash/${stashes[0].sha}/diff`)
    expect(ok.status).toBe(200)
    expect(typeof ((await ok.json()) as { diff: string }).diff).toBe("string")
    // 大写 sha 也应命中（服务端归一小写后再比对 git 的小写 %H），而非误报 404
    expect((await t.app.request(`/api/repos/${id}/stash/${stashes[0].sha.toUpperCase()}/diff`)).status).toBe(200)
    expect((await t.app.request(`/api/repos/${id}/stash/zzz/diff`)).status).toBe(400)
    expect((await t.app.request(`/api/repos/${id}/stash/${"0".repeat(40)}/diff`)).status).toBe(404)
    t.cleanup()
  })

  it("POST /api/repos/:id/stash validates action and sha, then drops", async () => {
    const t = stashSetup()
    await t.store.refreshAll()
    const { id, stashes } = ((await (await t.app.request("/api/stashes")).json()) as StashList).repos[0]
    expect((await jsonPost(t.app, `/api/repos/${id}/stash`, { action: "nope", sha: stashes[0].sha })).status).toBe(400)
    expect((await jsonPost(t.app, `/api/repos/${id}/stash`, { action: "drop", sha: "bad" })).status).toBe(400)
    const res = await jsonPost(t.app, `/api/repos/${id}/stash`, { action: "drop", sha: stashes[0].sha })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { result: { ok: boolean } }).result.ok).toBe(true)
    expect(t.store.get(id)!.stashCount).toBe(0)
    t.cleanup()
  })

  it("POST /api/stash/batch drops across repos and rejects non-drop actions", async () => {
    const t = stashSetup()
    await t.store.refreshAll()
    const { id, stashes } = ((await (await t.app.request("/api/stashes")).json()) as StashList).repos[0]
    expect((await jsonPost(t.app, "/api/stash/batch", { action: "pop", items: [] })).status).toBe(400)
    const res = await jsonPost(t.app, "/api/stash/batch", { action: "drop", items: [{ repoId: id, sha: stashes[0].sha }] })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { results: { ok: boolean }[] }
    expect(body.results).toHaveLength(1)
    expect(body.results[0].ok).toBe(true)
    expect(t.store.get(id)!.stashCount).toBe(0)
    t.cleanup()
  })

  it("POST /api/repos/:id/switch switches branch; validates body and id", async () => {
    const t = setup()
    await t.store.refreshAll()
    const id = t.store.list()[0].id
    git(t.repo, "branch", "feature") // 在 fixture 仓库里建一个分支
    const post = (body: unknown) =>
      t.app.request(`/api/repos/${id}/switch`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    expect((await post({})).status).toBe(400) // 缺 branch
    expect((await t.app.request("/api/repos/nope/switch", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(404)
    const ok = await post({ branch: "feature" })
    expect(ok.status).toBe(200)
    expect(((await ok.json()) as { result: { ok: boolean } }).result.ok).toBe(true)
    expect(t.store.get(id)!.branch).toBe("feature")
    t.cleanup()
  })

  it("GET /api/repos/:id/detail returns structured stash entries (sha/branch/stats)", async () => {
    const t = stashSetup()
    await t.store.refreshAll()
    const id = t.store.list()[0].id
    const body = (await (await t.app.request(`/api/repos/${id}/detail`)).json()) as {
      stashes: { sha: string; branch: string | null; files: number; message: string }[]
    }
    expect(body.stashes).toHaveLength(1)
    expect(body.stashes[0].sha).toMatch(/^[0-9a-f]{40}$/)
    expect(body.stashes[0].branch).toBe("main")
    expect(body.stashes[0].files).toBeGreaterThan(0)
    t.cleanup()
  })

  // createProject 很快（mkdir + git init，秒级），重新包回 withRepoLock——退出时 10 秒
  // 的排空对它绰绰有余。用带可控延时的假实现确定性地断言操作进行中 pendingRepoOps() 确实被计入
  // （而不是像早期版本那样两头落空：既不进锁、临时目录方案又没做）
  it("POST /api/new-project 进行中会被 pendingRepoOps() 计入（重新走仓库锁）", async () => {
    const t = setup()
    expect(pendingRepoOps()).toBe(0)
    const req = t.app.request("/api/new-project", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ parent: "C:\\fake\\parent", name: "demo" }),
    })
    await sleep(5) // mock 的 createProject 延时 30ms 还没到，此刻仍在进行中
    expect(pendingRepoOps()).toBe(1)
    const res = await req
    expect(res.status).toBe(200)
    expect(pendingRepoOps()).toBe(0)
    t.cleanup()
  })

  it("POST /api/clone 进行中不会被 pendingRepoOps() 计入（仍不走仓库锁，走临时目录方案）", async () => {
    const t = setup()
    expect(pendingRepoOps()).toBe(0)
    const req = t.app.request("/api/clone", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/demo.git", parent: "C:\\fake\\parent" }),
    })
    await sleep(5)
    expect(pendingRepoOps()).toBe(0)
    const res = await req
    expect(res.status).toBe(200)
    expect(pendingRepoOps()).toBe(0)
    t.cleanup()
  })

  // createProject 重新包回 withRepoLock 之后，仍要保证它与 clone 互不阻塞——两者用的是
  // 完全不同的锁键（NEW_PROJECT_LOCK_KEY vs. clone 压根不过锁），不会重蹈早期合成键 "__scaffold__"
  // 的覆辙（一个慢 clone 能把另一个新建卡到 5 分钟）。判定标准是二者的执行区间有没有重叠：
  // 串行化的话 clone 要等 new-project 完全跑完（"new:end"）才会开始（"clone:start"）；
  // 真正并发跑的话两个 "start" 都该先于任一个 "end" 出现
  it("POST /api/new-project 与 POST /api/clone 并发执行，互不等待（各自的锁键不共享）", async () => {
    const t = setup()
    scaffoldOrder.length = 0
    const [res1, res2] = await Promise.all([
      t.app.request("/api/new-project", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parent: "C:\\fake\\parent", name: "demo" }),
      }),
      t.app.request("/api/clone", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/demo.git", parent: "C:\\fake\\parent" }),
      }),
    ])
    expect(res1.status).toBe(200)
    expect(res2.status).toBe(200)
    const firstEnd = scaffoldOrder.findIndex((e) => e.endsWith(":end"))
    expect(firstEnd).toBeGreaterThanOrEqual(0)
    // 第一个 "end" 出现之前，两边的 "start" 都该已经发生——证明二者是并发执行，不是排队等来的
    expect(scaffoldOrder.slice(0, firstEnd)).toEqual(expect.arrayContaining(["new:start", "clone:start"]))
    t.cleanup()
  })

  // NEW_PROJECT_LOCK_KEY 只有 createProject 自己用，两个 new-project 请求会共用
  // 这同一把键，理应彼此串行（这是有意为之——秒级操作串行无妨，换来的是退出排空真能等到它）
  it("两个 POST /api/new-project 并发时彼此串行（共用同一把锁键），但不影响上面 clone 与它的并发", async () => {
    const t = setup()
    scaffoldOrder.length = 0
    const [res1, res2] = await Promise.all([
      t.app.request("/api/new-project", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parent: "C:\\fake\\parent", name: "a" }),
      }),
      t.app.request("/api/new-project", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parent: "C:\\fake\\parent", name: "b" }),
      }),
    ])
    expect(res1.status).toBe(200)
    expect(res2.status).toBe(200)
    // 严格串行：start → end → start → end，第二个的 start 不会抢在第一个的 end 之前发生
    expect(scaffoldOrder).toEqual(["new:start", "new:end", "new:start", "new:end"])
    t.cleanup()
  })

  it("POST /api/repos/:id/commit rejects null body and partial branch/head guards with 400", async () => {
    const repo = makeRepo({ dirty: true })
    const config = { ...structuredClone(DEFAULT_CONFIG), manualRepos: [repo] }
    const store = new RepoStore(() => config)
    await store.refreshAll()
    const id = store.list()[0].id
    const app = createApi(store, join(repo, ".git", "test.json"))
    const before = git(repo, "rev-parse", "HEAD").trim()
    const nullRes = await app.request(`/api/repos/${id}/commit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "null",
    })
    expect(nullRes.status).toBe(400)
    const partialRes = await app.request(`/api/repos/${id}/commit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "guarded", branch: "other", head: "0".repeat(40) }),
    })
    expect(partialRes.status).toBe(400)
    expect(git(repo, "rev-parse", "HEAD").trim()).toBe(before)
  })

  it("POST /api/repos/:id/remote reports remote.complex for remotes defined via include", async () => {
    const repo = makeRepo()
    const inc = join(repo, ".git", "extra.gitconfig")
    writeFileSync(inc, '[remote "origin"]\n\turl = https://github.com/example/demo.git\n')
    git(repo, "config", "include.path", inc.replace(/\\/g, "/"))
    const config = { ...structuredClone(DEFAULT_CONFIG), manualRepos: [repo] }
    const store = new RepoStore(() => config)
    await store.refreshAll()
    const id = store.list()[0].id
    const app = createApi(store, join(repo, ".git", "test.json"))
    const res = await app.request(`/api/repos/${id}/remote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "edit", name: "origin", expectedUrl: "https://github.com/example/demo.git", url: "https://github.com/example/next.git" }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ result: { ok: false, message: "remote.complex" } })
  })
})
