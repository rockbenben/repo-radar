/** @vitest-environment jsdom */
import { App as AntApp, ConfigProvider } from "antd"
import { useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import App from "../src/App"
import { I18nProvider, type LangCode } from "../src/i18n"
import type { BatchProgress, RepoStatus } from "../src/types"

// jsdom 不实现这两个；antd 的 Select/Segmented/Popover 内部会用到
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver
globalThis.matchMedia ??= ((q: string) => ({
  matches: false, media: q, onchange: null,
  addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  dispatchEvent: () => false,
})) as unknown as typeof matchMedia

/**
 * 假 WebSocket：connectEvents 直接 `new WebSocket(...)` 并把 onmessage 挂在实例上，
 * 测试要能从外面把服务端事件推进去，所以把最近一个实例存下来。
 * 不触发 onopen——onopen 会额外拉一轮 /api/repos + /api/scan，与本文件要验的东西无关。
 */
class FakeWebSocket {
  static last: FakeWebSocket | null = null
  onopen: (() => void) | null = null
  onmessage: ((m: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  constructor(_url: string) {
    FakeWebSocket.last = this
  }
  close() {}
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })

const CONFIG = { roots: ["D:\\repos"], manualRepos: [], autoWatch: true, autoScanMinutes: 30, watchLimit: 200, autoPull: false, notifications: false }

function stubFetch(repos: RepoStatus[], manualUpdates = false): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: { method?: string }) => {
      const url = String(input)
      if (url === "/api/push-preview") return json({ items: repos.map(repo => ({ repoId: repo.id, error: "pushUnavailable" })) })
      // POST /api/scan 是 rescan（返回整份 repos），GET 是扫描时刻 + 监听覆盖数
      if (url.includes("/api/scan")) return (init?.method ?? "GET").toUpperCase() === "POST" ? json(repos) : json({ lastScanAt: null, watch: { watched: 0, total: 0 } })
      if (url.includes("/api/repos")) return json(repos)
      if (url.includes("/api/config")) return json(CONFIG)
      if (url.includes("/api/version")) return json({ version: "test", canQuit: false, manualUpdates, port: 17420 })
      if (url.includes("/api/autostart")) return json({ supported: false, enabled: false })
      return json({})
    }),
  )
}

const repo = (over: Partial<RepoStatus>): RepoStatus => ({
  id: "r1", path: "D:\\repos\\demo", name: "demo", group: "repos", tags: [], favorite: false, branch: "main",
  displayName: null, description: null, language: null, archived: false, note: null, lastOpened: null,
  mergedBranches: [], dirty: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
  ahead: 0, behind: 0, upstream: null, stashCount: 0, stashOldest: null, release: null,
  remotes: [{ name: "origin", url: "https://github.com/u/demo.git" }], lastCommit: null, committedAt: null, lastActivity: null,
  health: [], githubInbox: null, error: null, scannedAt: "2026-01-01T00:00:00Z",
  ...over,
})

/** 外壳把语言状态提到 App 之上，用一个按钮切换——复刻 main.tsx 的 Root，
 *  只有经过真实的 I18nProvider，t 才会像线上那样在语言变化时被 useMemo 重建。 */
function Harness() {
  const [lang, setLang] = useState<LangCode>("zh-Hans")
  return (
    <ConfigProvider>
      <I18nProvider lang={lang} setLang={setLang}>
        <AntApp>
          <button type="button" onClick={() => setLang("en")}>
            switch-to-en
          </button>
          <App themePreference="dark" onThemeChange={() => {}} />
        </AntApp>
      </I18nProvider>
    </ConfigProvider>
  )
}

const switchToEnglish = () => act(() => void screen.getByText("switch-to-en").click())
const textsOf = (sel: string): string[] => [...document.querySelectorAll(sel)].map((e) => e.textContent ?? "")
// 活动日志的条目文本；不用 getByText 是因为同一句话还会出现在批量进度条上（那处直接用 t()
// 渲染，本来就跟随语言），只查日志列表才验得准
const logTexts = () => textsOf(".rr-actlist .nm")
// 分组标题；仓库卡片上也有语言名 chip，同样要按选择器限定范围
const groupNames = () => textsOf(".rr-ghd .nm")

beforeEach(() => {
  localStorage.clear()
  FakeWebSocket.last = null
  vi.stubGlobal("WebSocket", FakeWebSocket)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

it("keeps the command palette shortcut from opening over settings", async () => {
  stubFetch([repo({})])
  render(<Harness />)
  fireEvent.click(screen.getByRole("button", { name: "设置" }))
  const settings = await screen.findByRole("dialog", { name: "设置" })
  fireEvent.keyDown(settings, { key: "k", ctrlKey: true })
  expect(screen.queryByRole("dialog", { name: "命令面板" })).toBeNull()
})

it("opens the add menu with button activation and exposes its expanded state", async () => {
  stubFetch([])
  render(<Harness />)
  const trigger = screen.getByRole("button", { name: /新增/ })
  expect(trigger.getAttribute("aria-expanded")).toBe("false")

  fireEvent.click(trigger)
  const scan = await screen.findByRole("menuitem", { name: "添加扫描目录" })
  expect(trigger.getAttribute("aria-expanded")).toBe("true")

  fireEvent.click(scan)
  expect(trigger.getAttribute("aria-expanded")).toBe("false")
  expect(await screen.findByRole("dialog", { name: "设置" })).toBeTruthy()
})

/**
 * C3：WebSocket 事件处理器定义在依赖数组为空的 effect 里（连接要活整个会话，t 不能进依赖，
 * 否则每切一次语言就重连），于是 t 被永久闭包在挂载时那个语言上。批量操作的完成回执因此
 * 用旧语言写进活动日志，而日志会落 localStorage 长期留着——一条永久的混语言记录。
 */
describe("活动日志的批量完成回执跟随当前界面语言", () => {
  const finished: BatchProgress = {
    taskId: "task-1", action: "push", done: 1, total: 1, current: null, finished: true,
    results: [{ repoId: "r1", name: "demo", ok: true, message: "ok" }],
  }
  const emitFinished = () =>
    act(() => {
      FakeWebSocket.last!.onmessage!({ data: JSON.stringify({ type: "batch:progress", payload: finished }) })
    })

  it("中文进页面 → 切成英文 → 批量完成：日志是英文", async () => {
    localStorage.setItem("rr.view", "log") // 直接停在活动日志视图，日志文本才渲染得出来
    stubFetch([repo({})])
    render(<Harness />)
    await waitFor(() => expect(FakeWebSocket.last).not.toBeNull())

    switchToEnglish()
    emitFinished()

    expect(logTexts()).toEqual(["Batch push done: 1 ok"])
  })

  it("对照：不切语言时仍然是中文（修复不能把正常路径一起改掉）", async () => {
    localStorage.setItem("rr.view", "log")
    stubFetch([repo({})])
    render(<Harness />)
    await waitFor(() => expect(FakeWebSocket.last).not.toBeNull())

    emitFinished()

    expect(logTexts()).toEqual(["批量推送完成：1 成功"])
  })
})

/**
 * C4：「按语言」分组时，没有 language 的仓库那一组的**组名**来自 t("group.unidentified")，
 * 而 sections 的依赖数组里没有 t——切换界面语言后这个组名会一直停在旧语言，
 * 只有下次仓库更新（repo:updated / 重扫）才纠正，没有 git 活动时就是永久错。
 */
describe("「按语言」分组的「未识别语言」组名跟随当前界面语言", () => {
  it("切成英文后组名变成 Unidentified", async () => {
    localStorage.setItem("rr.group", "language")
    stubFetch([repo({ language: null })])
    render(<Harness />)
    await waitFor(() => expect(groupNames()).toEqual(["未识别语言"]))

    switchToEnglish()

    expect(groupNames()).toEqual(["Unidentified"])
  })

  it("对照：有 language 的仓库组名是语言名本身，不受界面语言影响", async () => {
    localStorage.setItem("rr.group", "language")
    stubFetch([repo({ language: "TypeScript" })])
    render(<Harness />)
    await waitFor(() => expect(groupNames()).toEqual(["TypeScript"]))

    switchToEnglish()

    expect(groupNames()).toEqual(["TypeScript"])
  })
})

it("offers the release page instead of an automatic-update toggle on macOS", async () => {
  stubFetch([], true)
  render(<Harness />)
  switchToEnglish()
  act(() => screen.getByRole("button", { name: "Settings" }).click())
  fireEvent.click(await screen.findByRole("button", { name: "System" }))
  const button = await screen.findByRole("button", { name: "Open releases" })
  expect(screen.queryByRole("switch", { name: "Check for new versions" })).toBeNull()
  await act(async () => button.click())
  expect(fetch).toHaveBeenCalledWith("/api/update/check", expect.objectContaining({ method: "POST" }))
})

it("saves a custom remote refresh interval independently of automatic pull", async () => {
  stubFetch([])
  render(<Harness />)
  act(() => screen.getByRole("button", { name: "设置" }).click())
  fireEvent.click(await screen.findByRole("button", { name: "联网与提醒" }))
  const interval = await screen.findByRole("spinbutton", { name: "远程刷新间隔（分钟）" })
  await waitFor(() => expect((interval as HTMLInputElement).disabled).toBe(false))
  fireEvent.focus(interval)
  fireEvent.change(interval, { target: { value: "60" } })
  fireEvent.blur(interval)
  await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/config", expect.objectContaining({
    method: "PUT",
    body: JSON.stringify({ autoFetchMinutes: 60 }),
  })))
  expect(screen.getByRole("switch", { name: "自动拉取" }).getAttribute("aria-checked")).toBe("false")
})

it("enables auto-pull without entering an interval and shows the saved shared schedule", async () => {
  stubFetch([])
  render(<Harness />)
  act(() => screen.getByRole("button", { name: "设置" }).click())
  fireEvent.click(await screen.findByRole("button", { name: "联网与提醒" }))
  const toggle = await screen.findByRole("switch", { name: "自动拉取" })
  await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false))
  vi.mocked(fetch).mockResolvedValueOnce(json({ ...CONFIG, autoPull: true, autoFetchMinutes: 60 }))
  fireEvent.click(toggle)
  const interval = screen.getByRole("spinbutton", { name: "远程刷新间隔（分钟）" }) as HTMLInputElement
  await waitFor(() => expect(interval.value).toBe("60"))
  expect(toggle.getAttribute("aria-checked")).toBe("true")
})

it("combines the log status and text filters and offers a reset when nothing matches", async () => {
  localStorage.setItem("rr.view", "log")
  localStorage.setItem("rr.log", JSON.stringify([
    { t: 3, ok: true, text: "Pulled alpha" },
    { t: 2, ok: false, text: "Conflict in alpha" },
    { t: 1, ok: false, text: "Conflict in beta" },
  ]))
  stubFetch([])
  render(<Harness />)
  fireEvent.click(await screen.findByRole("radio", { name: /失败/ }))
  const search = screen.getByRole("textbox", { name: "搜索操作日志" })
  fireEvent.change(search, { target: { value: "ALPHA" } })
  expect(logTexts()).toEqual(["Conflict in alpha"])
  fireEvent.change(search, { target: { value: "gamma" } })
  fireEvent.click(screen.getByRole("button", { name: "清除筛选" }))
  expect(logTexts()).toEqual(["Pulled alpha", "Conflict in alpha", "Conflict in beta"])
})

it("opens the selected repository in the terminal even after the pointer passes another result", async () => {
  stubFetch([repo({}), repo({ id: "r2", name: "second", path: "D:/repos/second" })])
  render(<Harness />)
  fireEvent.keyDown(window, { key: "k", ctrlKey: true })
  const palette = within(await screen.findByRole("dialog", { name: "命令面板" }))
  fireEvent.click(await palette.findByRole("button", { name: /更多操作.*second/ }))
  fireEvent.mouseEnter(palette.getByRole("option", { name: /demo/ }))
  fireEvent.click(palette.getByRole("button", { name: /终\s*端/ }))
  expect(fetch).toHaveBeenCalledWith("/api/repos/r2/open", expect.objectContaining({
    body: JSON.stringify({ target: "terminal" }),
  }))
})

it("previews a clone destination and submits the parent directory separately", async () => {
  stubFetch([repo({})])
  render(<Harness />)
  await screen.findByRole("checkbox", { name: "demo" })
  fireEvent.click(screen.getByRole("button", { name: /新增/ }))
  fireEvent.click(await screen.findByRole("menuitem", { name: /克隆仓库/ }))
  const dialog = within(await screen.findByRole("dialog"))
  const url = "git@github.com:example/widget.git"
  fireEvent.change(dialog.getByLabelText("远程 URL"), { target: { value: url } })
  await dialog.findByText("D:\\repos\\widget")
  const clone = dialog.getByRole("button", { name: /克\s*隆$/ })
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ error: "Folder exists" }), { status: 409 }))
  fireEvent.click(clone)
  await dialog.findByRole("alert")
  expect(dialog.getByDisplayValue(url)).toBeTruthy()
  fireEvent.submit(dialog.getByDisplayValue(url).closest("form")!)
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(vi.mocked(fetch).mock.calls.filter(([path]) => path === "/api/clone")).toHaveLength(2)
  await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/clone", expect.objectContaining({
    body: JSON.stringify({ url, parent: CONFIG.roots[0] }),
  })))
})

it("includes hidden selections in review and previews commands on Enter", async () => {
  stubFetch([repo({}), repo({ id: "r2", name: "widget", path: "D:\\repos\\widget" })])
  render(<Harness />)
  fireEvent.click(await screen.findByRole("checkbox", { name: "demo" }))
  fireEvent.click(screen.getByRole("checkbox", { name: "widget" }))
  fireEvent.change(document.querySelector(".rr-search input")!, { target: { value: "demo" } })
  await screen.findByText(/1 个已选仓库不在当前列表中/)
  fireEvent.click(screen.getByRole("button", { name: /推\s*送$/ }))
  const review = within(await screen.findByRole("dialog"))
  expect(await review.findByText("D:\\repos\\widget")).toBeTruthy()
  fireEvent.click(review.getByRole("button", { name: /取\s*消/ }))
  expect(fetch).not.toHaveBeenCalledWith("/api/batch", expect.anything())
  fireEvent.click(screen.getByRole("button", { name: /运行命令/ }))
  const command = within(await screen.findByRole("dialog")).getByRole("textbox")
  fireEvent.change(command, { target: { value: "git status" } })
  fireEvent.keyDown(command, { key: "Enter", keyCode: 13 })
  const calls = vi.mocked(fetch).mock.calls.filter(([url]) => url === "/api/exec")
  expect(calls).toHaveLength(1)
  expect(JSON.parse(String(calls[0][1]?.body))).toEqual({ command: "git status", repoIds: ["r1", "r2"], dryRun: true })
})

it("keeps the first folder on save failure and merges it with newly configured roots on retry", async () => {
  stubFetch([])
  const fallback = fetch
  const writes: unknown[] = []
  let roots: string[] = []
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    if (url !== "/api/config") return fallback(url, init)
    if (init?.method === "PUT") {
      const patch = JSON.parse(String(init.body))
      writes.push(patch)
      if (writes.length === 1) return new Response(null, { status: 503 })
      roots = patch.roots
    }
    return json({ ...CONFIG, roots })
  })
  render(<Harness />)
  const input = await screen.findByLabelText("扫描目录")
  fireEvent.change(input, { target: { value: "  D:/work  " } })
  const save = screen.getByRole("button", { name: "保存并重新扫描" })
  fireEvent.click(save)
  await screen.findByText(/HTTP 503/)
  expect((input as HTMLInputElement).value).toBe("  D:/work  ")
  roots = ["D:/other"]
  fireEvent.submit(input.closest("form")!)
  await screen.findByText("未发现 Git 仓库")
  expect(writes).toEqual([{ roots: ["D:/work"] }, { roots: ["D:/other", "D:/work"] }])
})

it("retains the last scan on error and offers an inline retry", async () => {
  stubFetch([repo({})])
  render(<Harness />)
  await screen.findByRole("checkbox", { name: "demo" })
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 503 }))
  fireEvent.click(await screen.findByRole("button", { name: "重新扫描" }))
  await screen.findByText("扫描失败")
  expect(screen.getByRole("checkbox", { name: "demo" })).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: /重\s*试/ }))
  await screen.findByText("扫描完成，共 1 个仓库")
  expect(screen.queryByText("扫描失败")).toBeNull()
})

it("routes a repository context action to the clicked card without opening its details", async () => {
  stubFetch([repo({}), repo({ id: "r2", name: "second", path: "D:\\repos\\second" })])
  render(<Harness />)
  fireEvent.contextMenu(await screen.findByRole("button", { name: "second" }))
  const menu = within(await screen.findByRole("menu"))
  expect(menu.getByText("D:\\repos\\second")).toBeTruthy()
  fireEvent.click(menu.getByText("用终端打开"))
  await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/repos/r2/open", expect.objectContaining({
    body: JSON.stringify({ target: "terminal" }),
  })))
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("preserves typed slashes and ignores composing input when opening shortcut help", async () => {
  stubFetch([repo({})])
  render(<Harness />)
  await screen.findByRole("checkbox", { name: "demo" })
  const input = document.querySelector<HTMLInputElement>(".rr-search input")!
  expect(fireEvent.keyDown(input, { key: "/" })).toBe(true)
  fireEvent.keyDown(input, { key: "/", ctrlKey: true, isComposing: true })
  expect(screen.queryByRole("dialog")).toBeNull()
  fireEvent.keyDown(input, { key: "/", ctrlKey: true })
  const help = await screen.findByRole("dialog")
  expect(within(help).getAllByText("键盘快捷键").length).toBeGreaterThan(0)
  expect(within(help).getByText("F10")).toBeTruthy()
  fireEvent.keyDown(help, { key: ",", ctrlKey: true })
  expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull()
})

it("leaves an active settings form intact when the tray asks to open the palette", async () => {
  stubFetch([])
  const onTrayAction = vi.fn(() => vi.fn())
  window.repoRadarWindow = { setTheme: vi.fn(), onTrayAction }
  try {
    render(<Harness />)
    expect(onTrayAction).toHaveBeenCalledWith("zh-Hans", expect.any(Function))
    const handler = vi.mocked(window.repoRadarWindow.onTrayAction).mock.calls.at(-1)![1]
    act(() => handler("settings"))
    await screen.findByRole("dialog", { name: "设置" })
    act(() => handler("palette"))
    expect(screen.queryByRole("dialog", { name: "命令面板" })).toBeNull()
  } finally {
    delete window.repoRadarWindow
  }
})

function syncSetup(action: "fetch" | "push" | "pull", repos: RepoStatus[]) {
  const calls: { url: string; body: unknown }[] = []
  const preview = {
    repoId: "r1", branch: "review", remote: "fork", destination: "topic", head: "abcd".repeat(10), revision: "reviewed",
    localHead: action === "pull" ? "ef01".repeat(10) : undefined,
  }
  const target = action === "fetch" ? {
    repoId: preview.repoId, remote: preview.remote, revision: preview.revision,
    refs: [
      { source: "main", tracking: "mirror/release", head: preview.head },
      { source: "topic", tracking: "mirror/topic", head: "4567".repeat(10) },
    ],
  } : preview
  stubFetch(repos)
  const fallback = fetch
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === `/api/${action}-preview`) {
      const { repoIds } = JSON.parse(String(init?.body)) as { repoIds: string[] }
      return json({ items: repoIds.map(repoId => repoId === "r1" ? target : { repoId, error: `${action}Unavailable` }) })
    }
    if (url === "/api/batch" || url.endsWith(`/${action}`)) {
      calls.push({ url, body: JSON.parse(String(init?.body)) })
      return json({ taskId: "sync-task" })
    }
    if (url.includes("/heatmap")) return json({ days: [] })
    if (url.endsWith("/index")) return json({ branch: "main", conflicted: [], unstaged: [], untracked: [], staged: [] })
    if (url.endsWith("/detail")) return json({ branches: [], remoteBranches: [], stashes: [], recentCommits: [] })
    return fallback(url, init)
  })
  render(<Harness />)
  return { calls, preview }
}

const syncCases = [
  { action: "fetch", field: "fetches", title: "确认获取", label: /获\s*取/, confirm: "获取 1 个仓库", tip: "只下载远程更新，不动当前分支" },
  { action: "push", field: "pushes", title: "确认推送", label: /推\s*送/, confirm: "推送 1 个仓库", tip: "把本地提交推送到远程" },
  { action: "pull", field: "pulls", title: "确认拉取", label: /拉\s*取/, confirm: "拉取 1 个仓库", tip: "只允许快进拉取，不创建合并提交" },
] as const

it.each(syncCases)("reviews live $action branches and sends only eligible targets from a mixed selection", async ({ action, field, title, label, confirm }) => {
  const { calls, preview } = syncSetup(action, [repo({}), repo({ id: "r2", name: "empty", path: "D:/repos/empty" })])
  for (const name of ["demo", "empty"]) fireEvent.click(await screen.findByRole("checkbox", { name }))
  const actions = document.querySelector<HTMLElement>(".rr-batch-actions")!
  fireEvent.click(within(actions).getByRole("button", { name: label }))
  const dialog = within((await screen.findByText(title)).closest<HTMLElement>('[role="dialog"]')!)
  await dialog.findByText(preview.head)
  if (action === "pull") expect(dialog.getByText("ef01".repeat(10))).toBeTruthy()
  if (action === "fetch") {
    expect(dialog.getByText("fork")).toBeTruthy()
    const branches = dialog.getAllByText(/^(main|topic|mirror\/.+)$/).map(node => node.textContent)
    expect(branches).toEqual(["main", "mirror/release", "topic", "mirror/topic"])
    expect(dialog.getByText("4567".repeat(10))).toBeTruthy()
  } else {
    const branches = dialog.getAllByText(/^(review|fork\/topic)$/).map(node => node.textContent)
    expect(branches).toEqual(action === "pull" ? ["fork/topic", "review"] : ["review", "fork/topic"])
  }
  expect(dialog.getByText(/已跳过/)).toBeTruthy()
  act(() => FakeWebSocket.last!.onmessage!({ data: JSON.stringify({ type: "repo:updated", payload: { repo: repo({ branch: "switched" }) } }) }))
  expect(calls).toEqual([])
  fireEvent.click(dialog.getByRole("button", { name: confirm }))
  await waitFor(() => expect(calls).toEqual([{ url: "/api/batch", body: {
    action, repoIds: ["r1"], [field]: [{ repoId: "r1", revision: "reviewed" }],
  } }]))
})

it.each(syncCases)("canceling a detail $action does not start a task or show unknown status", async ({ action, field, title, tip, confirm }) => {
  const { calls, preview } = syncSetup(action, [repo({ ahead: action === "push" ? 1 : 0, behind: action === "pull" ? 1 : 0, upstream: "origin/main" })])
  fireEvent.click(await screen.findByRole("button", { name: "demo" }))
  const button = await screen.findByTitle(tip)
  fireEvent.click(button)
  const dialog = within((await screen.findByText(title)).closest<HTMLElement>('[role="dialog"]')!)
  await dialog.findByText(preview.head)
  fireEvent.click(dialog.getByRole("button", { name: /取\s*消/ }))
  await waitFor(() => expect(document.querySelector(".rr-d-syncmsg")).toBeNull())
  expect(calls).toEqual([])
  fireEvent.click(button)
  fireEvent.click(await screen.findByRole("button", { name: confirm }))
  await waitFor(() => expect(calls).toEqual([{ url: `/api/repos/r1/${action}`, body: { [field]: [{ repoId: "r1", revision: "reviewed" }] } }]))
  act(() => FakeWebSocket.last!.onmessage!({ data: JSON.stringify({ type: "batch:progress", payload: {
    taskId: "sync-task", action, done: 1, total: 1, current: null, finished: true, scope: "single",
    results: [{ repoId: "r1", name: "demo", ok: false, message: `${action}Changed` }],
  } }) }))
  expect(await screen.findByText(/请重新确认/, { selector: ".rr-d-syncmsg .d" })).toBeTruthy()
})

it("requires a retry after a failed dashboard push review and skips unavailable repositories", async () => {
  const { calls } = syncSetup("push", [repo({ id: "r2", ahead: 1, upstream: "origin/main" })])
  const fallback = fetch
  let offline = true
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    url === "/api/push-preview" && offline ? Response.json({}, { status: 503 }) : fallback(url, init))
  fireEvent.click(await screen.findByRole("button", { name: "推送" }))
  await screen.findByText(/HTTP 503/)
  const button = screen.getByRole("button", { name: "推送 0 个仓库" })
  expect(button.hasAttribute("disabled")).toBe(true)
  offline = false
  fireEvent.click(screen.getByRole("button", { name: /重\s*试/ }))
  await screen.findByText(/已跳过/)
  expect(button.hasAttribute("disabled")).toBe(true)
  expect(calls).toEqual([])
})
