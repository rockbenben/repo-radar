/** @vitest-environment jsdom */
import { App as AntApp, ConfigProvider } from "antd"
import type { ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { DetailPanel } from "../src/components/DetailPanel"
import { RepoCard } from "../src/components/RepoCard"
import { I18nProvider } from "../src/i18n"
import type { DirtyCounts, RepoStatus } from "../src/types"

/**
 * 详情面板里「实时的改动计数」与「拉一次就冻住的 diff 正文」并排显示的那条链。
 *
 * 每一步单看都对：diff 按需拉取是对的，改动计数跟着 repo:updated 实时走也是对的，
 * 面板按 repo.id 重挂载同样是对的（切仓库不串台）。错在同一个仓库内部——面板不会重挂，
 * 而 diff 只在打开那一刻取过一次。屏幕上于是同时出现「改动 / 提交（4）」和一份两个文件的
 * diff，**而这块正下方就是提交输入框和「提交」按钮**：用户照着自己刚看过的 diff 写提交
 * 信息，提交进去的却是当前工作区的另一批内容。
 */
const stub = (dirty: DirtyCounts, hash = "aaa"): RepoStatus => ({
  id: "r1", path: "D:\\repos\\demo", name: "demo", group: "", tags: [], favorite: false, branch: "main",
  displayName: null, description: null, language: null, archived: false, note: null, lastOpened: null,
  mergedBranches: [], dirty, ahead: 0, behind: 0, upstream: null, stashCount: 0, stashOldest: null, release: null,
  remotes: [], lastCommit: { hash, message: "m", author: "a", date: "2026-01-01T00:00:00Z" }, committedAt: "2026-01-01T00:00:00Z", lastActivity: "2026-01-01T00:00:00Z",
  health: [], githubInbox: null, error: null, scannedAt: "",
})
const dirty = (unstaged: number): DirtyCounts => ({ staged: 0, unstaged, untracked: 0, conflicted: 0 })

const emptyIndex = { branch: "main", head: "aaa", revision: "v1", merging: false, conflicted: [], staged: [], unstaged: [], untracked: [] }
const noop = () => {}
const panel = (repo: RepoStatus, onLog: (ok: boolean, text: string) => void = noop) => (
  <ConfigProvider>
    <I18nProvider lang="zh-Hans" setLang={() => {}}>
      <AntApp>
        <DetailPanel
          repo={repo}
          groups={[]}
          allTags={[]}
          onPatchMeta={noop}
          onOpen={noop}
          onCopyPath={noop}
          onSync={async () => null}
          onLog={onLog}
          onClose={noop}
        />
      </AntApp>
    </I18nProvider>
  </ConfigProvider>
)

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver

/** 计数版 fetch 替身：diff 端点每次返回 diffBody() 当下的值，并记下被请求了几次 */
function stubFetch(diffBody: () => string): { diffCalls: () => number } {
  let diffCalls = 0
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown) => {
      const u = String(url)
      if (u.includes("/diff")) {
        diffCalls++
        return new Response(JSON.stringify({ diff: diffBody(), untracked: [], revision: "v1" }), { status: 200 })
      }
      const body = u.includes("/heatmap") ? { days: [] } : { recentCommits: [], stashes: [], branches: [], remoteBranches: [] }
      return new Response(JSON.stringify(body), { status: 200 })
    }),
  )
  return { diffCalls: () => diffCalls }
}

/**
 * 可控时序的 fetch 替身：diff 端点每次调用都挂起，把「兑现它」的函数按发出顺序收进 settle，
 * 由测试决定谁先返回。**不能用 sleep 撞运气**——要验的正是「先发后到」这个顺序本身。
 */
function stubDeferredFetch(): { settle: ((body: string) => void)[] } {
  const settle: ((body: string) => void)[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown) => {
      const u = String(url)
      if (u.includes("/diff")) {
        return new Promise<Response>((resolve) => {
          settle.push((body) => resolve(new Response(JSON.stringify({ diff: body, untracked: [], revision: "v1" }), { status: 200 })))
        })
      }
      const body = u.includes("/heatmap") ? { days: [] } : { recentCommits: [], stashes: [], branches: [], remoteBranches: [] }
      return new Response(JSON.stringify(body), { status: 200 })
    }),
  )
  return { settle }
}

/** 把已经兑现的响应链（Response → .json() → setState）彻底跑完：宏任务一定排在所有微任务之后 */
const flush = () => act(async () => {
  await new Promise((r) => setTimeout(r, 0))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it("从非 origin 的 GitHub 远程查询详情并链接到具体 CI 运行", async () => {
  const url = "https://github.com/u/demo/actions/runs/123"
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const path = String(input)
    const body = path.endsWith("/github")
      ? { ok: true, prs: [], prsTruncated: false, run: { workflowName: "Build", status: "completed", conclusion: "failure", url } }
      : { recentCommits: [], stashes: [], branches: [], remoteBranches: [], days: [] }
    return new Response(JSON.stringify(body), { status: 200 })
  }))
  render(panel({ ...stub(dirty(0)), remotes: [
    { name: "origin", url: "https://gitlab.com/u/demo.git" },
    { name: "upstream", url: "https://www.github.com/u/demo.git/" },
  ] }))
  fireEvent.click(await screen.findByRole("button", { name: "查询 PR / Issue / CI（用 gh）" }))
  expect((await screen.findByRole("link", { name: /Build/ })).getAttribute("href")).toBe(url)
})

it("按需查询 Issue，部分失败保留成功项，换远程后清空旧结果", async () => {
  const query = vi.fn(() => ({ ok: true, prs: [], prsError: "ghQueryFailed", run: null,
    issues: [{ number: 7, title: "检查登录" }] }))
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => new Response(JSON.stringify(
    String(input).endsWith("/github") ? query() : { recentCommits: [], stashes: [], branches: [], remoteBranches: [], days: [] },
  ))))
  const repo = (owner: string) => ({ ...stub(dirty(0)), remotes: [{ name: "origin", url: `git@github.com:${owner}/demo.git` }] })
  const view = render(panel(repo("u")))
  expect(query).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: /查询 PR/ }))
  expect((await screen.findByRole("link", { name: /检查登录/ })).getAttribute("href")).toBe("https://github.com/u/demo/issues/7")
  expect(screen.getByText(/GitHub 查询失败/)).toBeTruthy()
  fireEvent.click(await screen.findByRole("button", { name: "刷新状态" }))
  await waitFor(() => expect(query).toHaveBeenCalledTimes(2))
  view.rerender(panel(repo("new-owner")))
  expect(screen.queryByText("检查登录")).toBeNull()
})

it("隐藏含凭证的地址，确认移除前不修改远程", async () => {
  const url = "https://user:secret@gitlab.com/u/demo.git?token=private"
  const mutate = vi.fn()
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    if (String(input).endsWith("/remote")) mutate(JSON.parse(String(init?.body)))
    return new Response(JSON.stringify({ recentCommits: [], stashes: [], branches: [], remoteBranches: [], days: [],
      result: { ok: false, message: "remote.stale" } }))
  }))
  render(panel({ ...stub(dirty(0)), remotes: [{ name: "origin", url }] }))
  fireEvent.click(screen.getByRole("button", { name: "移除 origin" }))
  expect(document.body.innerHTML).not.toMatch(/secret|token=private/)
  expect(mutate).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: /^移\s*除$/ }))
  expect(await screen.findByText(/远程配置已变化/)).toBeTruthy()
  expect(mutate).toHaveBeenCalledWith({ action: "remove", name: "origin", expectedUrl: url })
})

describe("详情面板的 diff 不会与实时的改动计数脱节", () => {
  it("面板开着时仓库又变了 → diff 重取，不停在第一次那份", async () => {
    let body = "--- OLD DIFF ---"
    const calls = stubFetch(() => body)
    const view = render(panel(stub(dirty(2))))

    fireEvent.click(await screen.findByText("查看 diff"))
    expect(await screen.findByText("--- OLD DIFF ---")).toBeTruthy()
    expect(calls.diffCalls()).toBe(1)

    // 用户继续在编辑器里改文件 → watcher 推 repo:updated → 只有 repo 这个 prop 换掉
    body = "--- NEW DIFF ---"
    view.rerender(panel(stub(dirty(4))))

    expect(await screen.findByText("改动 / 提交（4）")).toBeTruthy()
    expect(await screen.findByText("--- NEW DIFF ---")).toBeTruthy()
    expect(screen.queryByText("--- OLD DIFF ---")).toBeNull() // 4 个改动配 2 个文件的 diff = 照着它写的提交信息是错的
  })

  it("收起再展开一定重取（记忆化过的版本全程只请求 1 次）", async () => {
    let body = "--- OLD DIFF ---"
    const calls = stubFetch(() => body)
    render(panel(stub(dirty(2))))

    fireEvent.click(await screen.findByText("查看 diff"))
    expect(await screen.findByText("--- OLD DIFF ---")).toBeTruthy()
    fireEvent.click(await screen.findByText("收起 diff"))
    body = "--- NEW DIFF ---"
    fireEvent.click(await screen.findByText("查看 diff"))

    expect(await screen.findByText("--- NEW DIFF ---")).toBeTruthy()
    expect(calls.diffCalls()).toBe(2)
  })

  it("改动清零（丢弃/入 stash）后再改文件，旧 diff 不会自己展开", async () => {
    const calls = stubFetch(() => "--- OLD DIFF ---")
    const view = render(panel(stub(dirty(2))))

    fireEvent.click(await screen.findByText("查看 diff"))
    expect(await screen.findByText("--- OLD DIFF ---")).toBeTruthy()

    // 「丢弃改动」/「收进 stash」→ changes 归 0 → 整块 section 卸载，但 diffOpen/diff 留在 state 里
    view.rerender(panel(stub(dirty(0))))
    await waitFor(() => expect(screen.queryByText("查看 diff")).toBeNull())

    // 之后随便改一个文件，section 回来——用户一次都没点，不能自动展开一份已经不存在的改动
    view.rerender(panel(stub(dirty(1))))
    expect(await screen.findByText("查看 diff")).toBeTruthy() // 按钮回到「查看」而不是「收起」
    expect(screen.queryByText("--- OLD DIFF ---")).toBeNull()
    expect(calls.diffCalls()).toBe(1) // 没人点就不该再发请求
  })
})

/**
 * 「每次都重取」把在途请求变成了常态，随之而来的是顺序问题：两次 diff 请求谁先返回没有保证
 * （同一台机器上仓库大小、git 的冷热缓存差一个数量级）。晚到的那份旧 diff 一旦覆盖上去，
 * 屏幕上就是「改动数是新的、diff 正文是旧的」——而这块正下方就是提交输入框和「提交」按钮，
 * 正是上面那三条用例要修的那类错配，只是换了个入口。
 * fetchDiff 里的 seq 令牌就是挡这个的；令牌全删掉时这两条必须转红，否则等于没有防线。
 */
describe("在途 diff 请求的令牌：晚到的旧响应不许覆盖新内容", () => {
  it("先发的后返回：屏幕上留下的是后发那次的 diff", async () => {
    const { settle } = stubDeferredFetch()
    const view = render(panel(stub(dirty(2))))

    fireEvent.click(await screen.findByText("查看 diff"))
    await waitFor(() => expect(settle.length).toBe(1)) // 第 1 次请求已发出，挂着不返回

    // 仓库又变了（watcher 推 repo:updated）→ 指纹变化触发第 2 次请求
    view.rerender(panel(stub(dirty(4), "bbb")))
    await waitFor(() => expect(settle.length).toBe(2))

    settle[1]("--- NEW DIFF ---") // 后发的先返回
    expect(await screen.findByText("--- NEW DIFF ---")).toBeTruthy()

    settle[0]("--- OLD DIFF ---") // 先发的姗姗来迟
    await flush()

    expect(screen.queryByText("--- OLD DIFF ---")).toBeNull() // 4 个改动配一份过期 diff = 照着它写的提交信息是错的
    expect(screen.getByText("--- NEW DIFF ---")).toBeTruthy()
  })

  it("已经收起（改动清零）之后才返回的那份，不会在下次展开时先闪出来", async () => {
    const { settle } = stubDeferredFetch()
    const view = render(panel(stub(dirty(2))))

    fireEvent.click(await screen.findByText("查看 diff"))
    await waitFor(() => expect(settle.length).toBe(1))

    // 「丢弃改动」/「收进 stash」：改动清零 → closeDiff 作废这份在途请求
    view.rerender(panel(stub(dirty(0), "bbb")))
    await waitFor(() => expect(screen.queryByText("查看 diff")).toBeNull())
    // 之后又改了一个文件，整块 section 回来（用户一次都没点，diff 仍是收起的）
    view.rerender(panel(stub(dirty(1), "ccc")))
    expect(await screen.findByText("查看 diff")).toBeTruthy()

    // 这份被作废的请求现在才返回——它描述的那批改动磁盘上已经不存在了
    settle[0]("--- OLD DIFF ---")
    await flush()

    // 用户点开：必须是「加载中」等新的那份，而不是先闪一下那份已经作废的旧正文
    fireEvent.click(screen.getByText("查看 diff"))
    await flush()

    expect(screen.queryByText("--- OLD DIFF ---")).toBeNull()
    expect(screen.getByText("加载中…")).toBeTruthy()
  })
})

// 同一模式的兄弟实例，后果轻些：卡片「⋯」预览的提交列表拉一次后永不重取，
// 而它就贴在实时更新的改动数旁边
describe("卡片「⋯」预览的最近提交", () => {
  it("每次点开都重取，不停在第一次那份", async () => {
    let subject = "旧提交"
    const seen: string[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown) => {
        seen.push(String(url))
        return new Response(JSON.stringify({ recentCommits: [{ hash: "h1", message: subject, author: "a", date: "2026-01-01T00:00:00Z" }] }), { status: 200 })
      }),
    )
    render(
      <ConfigProvider>
        <I18nProvider lang="zh-Hans" setLang={() => {}}>
          <AntApp>
            <RepoCard
              repo={stub(dirty(1))}
              clock={0}
              selected={false}
              onToggleSelect={noop}
              onOpen={noop}
              onShowDetail={noop}
              onToggleFavorite={noop}
              onQuickFilter={noop}
              onFilterTag={noop}
              onCopyPath={noop}
              onRebindSuspect={noop}
              onDismissSuspect={noop}
            />
          </AntApp>
        </I18nProvider>
      </ConfigProvider>,
    )

    const peek = screen.getByTitle("最近提交")
    fireEvent.click(peek)
    expect(await screen.findByText("旧提交")).toBeTruthy()
    fireEvent.click(peek) // 收起
    subject = "新提交" // 期间用户在这个仓库里提交了
    fireEvent.click(peek)

    expect(await screen.findByText("新提交")).toBeTruthy()
    expect(seen.filter((u) => u.includes("basic=1")).length).toBe(2)
  })
})

it("shows a read error and retries a failed diff request", async () => {
  let diffCalls = 0
  const posts: string[] = []
  let fail!: () => void
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
    const path = String(url)
    if (init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)).revision)
      return Response.json({ ok: true })
    }
    if (path.endsWith("/index")) return Response.json({ ...emptyIndex, unstaged: ["a.ts"] })
    if (path.endsWith("/diff")) {
      if (++diffCalls === 1) return new Promise<Response>(resolve => {
        fail = () => resolve(new Response(null, { status: 500 }))
      })
      return Response.json({ diff: "+recovered", untracked: [], revision: "recovered" })
    }
    return Response.json(path.includes("/heatmap")
      ? { days: [] }
      : { recentCommits: [], stashes: [], branches: [], remoteBranches: [] })
  }))
  render(panel(stub(dirty(1))))
  await screen.findByRole("button", { name: "暂存 · a.ts" })
  const input = screen.getByLabelText(/提交信息/)
  fireEvent.change(input, { target: { value: "Review" } })
  const submit = () => fireEvent.keyDown(input, { key: "Enter", ctrlKey: true })
  fireEvent.click(await screen.findByText("查看 diff"))
  submit()
  expect(posts).toEqual([])
  fail()
  expect(await screen.findByText(/HTTP 500/)).toBeTruthy()
  submit()
  expect(posts).toEqual([])
  fireEvent.click(await screen.findByRole("button", { name: "重试" }))
  expect(await screen.findByText("+recovered")).toBeTruthy()
  expect(diffCalls).toBe(2)
  submit()
  await waitFor(() => expect(posts).toEqual(["recovered"]))
})

it("does not label a failed detail request as an empty repository", async () => {
  let attempts = 0
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    if (String(input).includes("/heatmap")) return Response.json({ days: [] })
    if (String(input).endsWith("/index")) return Response.json(emptyIndex)
    if (++attempts === 1) return new Response(null, { status: 503 })
    return Response.json({ recentCommits: [], stashes: [], branches: [], remoteBranches: [] })
  }))
  render(panel(stub(dirty(0))))
  await screen.findByText("查询失败")
  expect(screen.queryByText("空仓库")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: /重\s*试/ }))
  await screen.findByText("空仓库")
  expect(attempts).toBe(2)
})

it("reviews tracked and untracked files without narrowing the scope of the commit", async () => {
  const patch = [
    "diff --git a/index.ts b/index.ts", "--- a/index.ts", "+++ b/index.ts",
    "@@ -12 +12 @@", "-const before = 1", "+const after = 2",
    "diff --git a/docs.txt b/docs.txt", "--- a/docs.txt", "+++ b/docs.txt",
    "@@ -1 +1 @@", "-before docs", "+after docs",
    "diff --git a/new.txt b/new.txt", "new file mode 100644", "--- /dev/null", "+++ b/new.txt",
    "@@ -0,0 +1 @@", "+fresh content", "… (diff 已截断)",
  ].join("\n")
  const untracked = ["new.txt", "notes.md"]
  const posts: unknown[] = []
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/index")) return Response.json({ ...emptyIndex, unstaged: ["index.ts", "docs.txt"], untracked })
    if (url.endsWith("/diff")) return Response.json({ diff: patch, untracked, revision: "reviewed" })
    if (init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)))
      return Response.json({ ok: true })
    }
    return Response.json(url.includes("/heatmap") ? { days: [] } : { branches: [], remoteBranches: [], stashes: [], recentCommits: [] })
  }))
  render(panel(stub({ ...dirty(2), untracked: 2 })))
  fireEvent.click(await screen.findByText("查看 diff"))
  expect(await screen.findByText("+const after = 2")).toBeTruthy()
  fireEvent.click(screen.getByText("并排"))
  expect(document.querySelector(".rr-code-pair")?.textContent).toContain("const before")
  fireEvent.click(screen.getByRole("button", { name: /^(?!暂存).*docs.txt/ }))
  expect(screen.getByText("+after docs")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: /^(?!暂存).*new.txt/ }))
  expect(screen.getByText("+fresh content")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: /^(?!暂存).*notes.md/ }))
  expect(screen.queryByText("+fresh content")).toBeNull()
  expect(screen.getByText(/这里只显示文件名/)).toBeTruthy()
  fireEvent.click(screen.getByText("收起 diff"))
  fireEvent.click(screen.getByText(/刷新文件/))
  await screen.findByRole("button", { name: "暂存 · notes.md" })
  const input = screen.getByLabelText(/提交信息/)
  fireEvent.change(input, { target: { value: "Update docs\n\nDetails" } })
  fireEvent.keyDown(input, { key: "Enter" })
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true, isComposing: true })
  expect(posts).toEqual([])
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true })
  await waitFor(() => expect(posts).toEqual([{ message: "Update docs\n\nDetails", push: false, scope: "all", branch: "main", head: "aaa", revision: "reviewed" }]))
})

it("只提交暂存内容，取消最后一项后不会自动扩大提交范围", async () => {
  const calls: unknown[] = []
  let staged = true
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/index")) {
      if (init?.method === "POST") {
        calls.push(JSON.parse(String(init.body)))
        staged = false
        return Response.json({ result: { ok: true } })
      }
      return Response.json({ ...emptyIndex, staged: staged ? ["a.ts"] : [], unstaged: staged ? ["b.ts"] : ["b.ts", "a.ts"] })
    }
    if (url.endsWith("/diff?scope=staged")) return Response.json({ diff: "+staged change", untracked: [], revision: "staged" })
    return Response.json({ branches: [], remoteBranches: [], recentCommits: [], stashes: [], days: [] })
  }))
  render(panel(stub({ ...dirty(1), staged: 1 })))
  const button = await screen.findByRole("button", { name: "取消暂存 · a.ts" })
  fireEvent.click(screen.getByText("查看 diff"))
  await screen.findByText("+staged change")
  fireEvent.change(screen.getByLabelText(/提交信息/), { target: { value: "One" } })
  fireEvent.click(button)
  await screen.findByRole("button", { name: "暂存 · a.ts" })
  fireEvent.keyDown(screen.getByLabelText(/提交信息/), { key: "Enter", ctrlKey: true })
  expect(calls).toEqual([{ action: "unstage", file: "a.ts", branch: "main", head: "aaa", revision: "v1" }])
  expect(screen.getByText(/未暂存的改动不会/)).toBeTruthy()
})

it("冲突解决前阻止快捷提交，标记解决后只提交合并暂存区", async () => {
  const calls: unknown[] = []
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      calls.push(JSON.parse(String(init.body)))
      return Response.json({ result: { ok: true }, ok: true })
    }
    if (url.endsWith("/index")) return Response.json({ ...emptyIndex, merging: true, conflicted: calls.length ? [] : ["a.ts"] })
    return Response.json({ branches: [], remoteBranches: [], recentCommits: [], stashes: [], days: [] })
  }))
  render(panel(stub({ ...dirty(0), conflicted: 1 })))
  const resolve = await screen.findByRole("button", { name: "标记已解决 · a.ts" })
  const input = screen.getByLabelText(/提交信息/)
  fireEvent.change(input, { target: { value: "Merge work" } })
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true })
  expect(calls).toEqual([])
  fireEvent.click(resolve)
  await screen.findByText(/合并中，检查暂存区/)
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true })
  await waitFor(() => expect(calls).toEqual([
    { action: "resolve", file: "a.ts", branch: "main", head: "aaa", revision: "v1" },
    { message: "Merge work", push: false, scope: "staged", branch: "main", head: "aaa", revision: "v1" },
  ]))
})

it("手动完成合并被拦截后保留说明，重新预览再提交最新的暂存区版本", async () => {
  const posts: unknown[] = []
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)))
      return Response.json(posts.length === 1 ? { ok: false, message: "index.stale" } : { ok: true, code: "committed" })
    }
    if (url.endsWith("/index")) return Response.json({ ...emptyIndex, merging: posts.length < 2, staged: ["a.ts"] })
    if (url.endsWith("/diff?scope=staged")) return Response.json({
      diff: posts.length ? "+revised" : "+resolved", untracked: [], revision: posts.length ? "second" : "first",
    })
    return Response.json({ branches: [], remoteBranches: [], recentCommits: [], stashes: [], days: [] })
  }))
  render(panel(stub({ ...dirty(0), staged: 1 })))
  await screen.findByText(/合并中，检查暂存区/)
  fireEvent.click(screen.getByText("查看 diff"))
  await screen.findByText("+resolved")
  fireEvent.change(screen.getByLabelText(/提交信息/), { target: { value: "Merge auth" } })
  fireEvent.click(screen.getByRole("button", { name: /完成合并/ }))
  await screen.findByText(/仓库状态已变化/, { selector: '[role="alert"]' })
  expect(screen.queryByText("+resolved")).toBeNull()
  expect(screen.getByDisplayValue("Merge auth")).toBeTruthy()
  fireEvent.click(screen.getByText("查看 diff"))
  await screen.findByText("+revised")
  expect(screen.queryByText(/仓库状态已变化/, { selector: '[role="alert"]' })).toBeNull()
  fireEvent.keyDown(screen.getByDisplayValue("Merge auth"), { key: "Enter", ctrlKey: true })
  const payload = { message: "Merge auth", scope: "staged", branch: "main", head: "aaa", push: false }
  await waitFor(() => expect(posts).toEqual([{ ...payload, revision: "first" }, { ...payload, revision: "second" }]))
  await waitFor(() => expect(screen.queryByDisplayValue("Merge auth")).toBeNull())
})

it("暂存区预览缺少版本时禁止提交，重试并收起后仍提交预览的版本", async () => {
  let retry = false
  const posts: unknown[] = []
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/index")) return Response.json({ ...emptyIndex, staged: ["a.ts"] })
    if (url.endsWith("/diff?scope=staged")) return Response.json({
      diff: "+staged", untracked: [], revision: retry ? "reviewed" : undefined,
    })
    if (init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)))
      return Response.json({ ok: true })
    }
    return Response.json({ branches: [], remoteBranches: [], recentCommits: [], stashes: [], days: [] })
  }))
  render(panel(stub({ ...dirty(0), staged: 1 })))
  await screen.findByRole("button", { name: "取消暂存 · a.ts" })
  const input = screen.getByLabelText(/提交信息/)
  fireEvent.change(input, { target: { value: "Review" } })
  fireEvent.click(screen.getByText("查看 diff"))
  await screen.findByText(/仓库状态已变化/)
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true })
  expect(posts).toEqual([])
  retry = true
  fireEvent.click(screen.getByRole("button", { name: "重试" }))
  await screen.findByText("+staged")
  fireEvent.click(screen.getByText("收起 diff"))
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true })
  await waitFor(() => expect(posts).toEqual([expect.objectContaining({ scope: "staged", revision: "reviewed" })]))
})

it("暂存文件被替换时关闭旧预览并保留提交信息，重试后如实记录推送失败", async () => {
  const log = vi.fn()
  const revisions: string[] = []
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/index")) return Response.json({
      ...emptyIndex, staged: [revisions.length ? "b.ts" : "a.ts"], revision: revisions.length ? "v2" : "v1",
    })
    if (url.endsWith("/diff?scope=staged")) return Response.json({ diff: "+previous", untracked: [], revision: "previous" })
    if (init?.method === "POST") {
      revisions.push(JSON.parse(String(init.body)).revision)
      return Response.json(revisions.length === 1
        ? { ok: false, message: "index.stale" }
        : { ok: true, code: "pushFailed", detail: "offline" })
    }
    return Response.json({ branches: [], remoteBranches: [], recentCommits: [], stashes: [], days: [] })
  }))
  render(panel(stub({ ...dirty(0), staged: 1 }), log))
  await screen.findByRole("button", { name: "取消暂存 · a.ts" })
  fireEvent.click(screen.getByText("查看 diff"))
  await screen.findByText("+previous")
  const input = screen.getByLabelText(/提交信息/)
  fireEvent.change(input, { target: { value: "One" } })
  fireEvent.click(document.querySelector(".rr-d-pushend input")!)
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true })
  await screen.findByRole("button", { name: "取消暂存 · b.ts" })
  expect(screen.queryByText("+previous")).toBeNull()
  fireEvent.keyDown(screen.getByDisplayValue("One"), { key: "Enter", ctrlKey: true })
  await waitFor(() => expect(log).toHaveBeenLastCalledWith(false, expect.stringContaining("已提交，推送失败：offline")))
  expect(revisions).toEqual(["previous", "v2"])
})

it.each([false, true])("仅在明确选择合并并提交时发送预览树 (auto=%s)", async auto => {
  const posts: unknown[] = []
  const log = vi.fn()
  const source = "feat/a+b"
  const request = { source, target: "main", head: "aaa", tip: "bbb" }
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/index")) return Response.json({ ...emptyIndex, merging: !!posts.length, staged: posts.length ? ["a.ts"] : [] })
    if (url.endsWith("/merge-preview?source=feat%2Fa%2Bb&target=main&head=aaa")) {
      return Response.json({ tip: "bbb", tree: "preview-tree", diff: "+incoming" })
    }
    if (url.endsWith("/merge")) {
      posts.push(JSON.parse(String(init?.body)))
      return Response.json({ result: { ok: !auto, message: auto ? "merge.changed" : "merge.pending" } })
    }
    return Response.json({ branches: ["main", source], remoteBranches: [], recentCommits: [], stashes: [], days: [] })
  }))
  render(panel(stub(dirty(0)), log))
  const toggle = screen.getByRole("button", { name: /切换分支/ })
  await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false))
  fireEvent.click(toggle)
  fireEvent.click(await screen.findByRole("button", { name: "合并 · feat/a+b → main" }))
  await screen.findByText("+incoming")
  const check = screen.getByRole("checkbox", { name: /合并并提交/ }) as HTMLInputElement
  expect(check.checked).toBe(false)
  if (auto) fireEvent.click(check)
  fireEvent.click(screen.getByRole("button", { name: auto ? /合并并提交/ : /^合\s*并$/ }))
  await screen.findByDisplayValue("Merge branch 'feat/a+b' into main")
  expect(posts).toEqual([auto ? { ...request, tree: "preview-tree" } : request])
  expect(log).toHaveBeenCalledWith(!auto, expect.stringContaining("feat/a+b → main"))
  if (auto) expect(screen.getByRole("alert").textContent).toContain("自动提交已停止")
})

it("无自动合并预览时只能手动合并，来源变化时提示重新预览", async () => {
  const posts: unknown[] = []
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/index")) return Response.json(emptyIndex)
    if (url.includes("/merge-preview?")) return Response.json({ tip: "old" })
    if (url.endsWith("/merge")) {
      posts.push(JSON.parse(String(init?.body)))
      return Response.json({ result: { ok: false, message: "merge.stale" } })
    }
    return Response.json({ branches: ["main", "feature"], remoteBranches: [], recentCommits: [], stashes: [], days: [] })
  }))
  render(panel(stub(dirty(0))))
  const toggle = screen.getByRole("button", { name: /切换分支/ })
  await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false))
  fireEvent.click(toggle)
  fireEvent.click(await screen.findByRole("button", { name: "合并 · feature → main" }))
  const action = await screen.findByRole("button", { name: /^合\s*并$/ })
  await waitFor(() => expect(action.hasAttribute("disabled")).toBe(false))
  expect(screen.queryByRole("checkbox", { name: /合并并提交/ })).toBeNull()
  fireEvent.click(action)
  await screen.findByText(/分支或合并结果已变化/)
  expect(screen.queryByLabelText(/提交信息/)).toBeNull()
  expect(posts).toEqual([{ source: "feature", target: "main", head: "aaa", tip: "old" }])
})

it.each([
  ["push.changed", "已在本地提交，未推送。分支或推送目标已变化，请核对后再推送。"],
  ["push.unsafe", "已在本地提交，未推送。无法确定唯一的推送目标，请检查远程仓库和目标分支。"],
])("提交后停止推送时在提示和日志中说明原因 (%s)", async (detail, warning) => {
  const log = vi.fn()
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/index")) return Response.json({ ...emptyIndex, staged: ["a.ts"] })
    if (init?.method === "POST" && JSON.parse(String(init.body)).push) {
      return Response.json({ ok: true, code: "pushFailed", detail })
    }
    return Response.json({ branches: [], remoteBranches: [], recentCommits: [], stashes: [], days: [] })
  }))
  render(panel(stub({ ...dirty(0), staged: 1 }), log))
  await screen.findByRole("button", { name: "取消暂存 · a.ts" })
  const input = screen.getByLabelText(/提交信息/)
  fireEvent.change(input, { target: { value: "Update" } })
  fireEvent.click(document.querySelector(".rr-d-pushend input")!)
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true })
  expect(await screen.findByText(warning)).toBeTruthy()
  expect(log).toHaveBeenCalledWith(false, expect.stringContaining(warning))
  expect(screen.queryByDisplayValue("Update")).toBeNull()
})

it("合并预览失败时禁用合并按钮，避免绕过 tip 校验", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.endsWith("/index")) return Response.json(emptyIndex)
    if (url.includes("/merge-preview?")) return new Response("blocked", { status: 409 })
    return Response.json({ branches: ["main", "feature"], remoteBranches: [], recentCommits: [], stashes: [], days: [] })
  }))
  render(panel(stub(dirty(0))))
  const toggle = screen.getByRole("button", { name: /切换分支/ })
  await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false))
  fireEvent.click(toggle)
  fireEvent.click(await screen.findByRole("button", { name: "合并 · feature → main" }))
  await screen.findByRole("button", { name: /重\s*试/ })
  expect(screen.getByRole("button", { name: /^合\s*并$/ }).hasAttribute("disabled")).toBe(true)
})

it("提交返回非 2xx 错误对象时展示真实错误而非 undefined", async () => {
  const log = vi.fn()
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/index")) return Response.json({ ...emptyIndex, staged: ["a.ts"] })
    if (init?.method === "POST" && url.endsWith("/commit")) {
      return Response.json({ error: "worktree moved" }, { status: 409 })
    }
    return Response.json({ branches: [], remoteBranches: [], recentCommits: [], stashes: [], days: [] })
  }))
  render(panel(stub({ ...dirty(0), staged: 1 }), log))
  await screen.findByRole("button", { name: "取消暂存 · a.ts" })
  const input = screen.getByLabelText(/提交信息/)
  fireEvent.change(input, { target: { value: "Update" } })
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true })
  await waitFor(() => expect(log).toHaveBeenCalledWith(false, expect.stringContaining("worktree moved")))
  expect(log).not.toHaveBeenCalledWith(false, expect.stringContaining("undefined"))
})

it("清理已合并分支后重新拉取 detail，移除已删分支", async () => {
  let pruned = false
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/index")) return Response.json(emptyIndex)
    if (init?.method === "POST" && url.endsWith("/prune-branches")) {
      pruned = true
      return Response.json({ results: [{ name: "old-feat", ok: true, message: "已删除" }] })
    }
    return Response.json({
      branches: pruned ? ["main"] : ["main", "old-feat"],
      remoteBranches: [], recentCommits: [], stashes: [], days: [],
    })
  }))
  render(panel({ ...stub(dirty(0)), mergedBranches: ["old-feat"] }))
  const toggle = screen.getByRole("button", { name: /切换分支/ })
  await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false))
  fireEvent.click(toggle)
  await screen.findByText("old-feat")
  fireEvent.click(screen.getByRole("button", { name: /清理已合并分支（1）/ }))
  const confirm = (await screen.findAllByRole("button", { name: /清理已合并分支（1）/ })).at(-1)!
  fireEvent.click(confirm)
  await waitFor(() => expect(screen.queryByRole("button", { name: /切换 · old-feat/ })).toBeNull())
})
