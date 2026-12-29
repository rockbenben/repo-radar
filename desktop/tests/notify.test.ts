import { describe, expect, it, vi } from "vitest"
import { showNotification, summarizeInboxChanges } from "../src/notify"
import type { InboxChange } from "../../server/src/backend"

const notification = vi.hoisted(() => ({ create: vi.fn(), on: vi.fn(), show: vi.fn() }))
vi.mock("electron", () => ({
  Notification: class {
    static isSupported() { return true }
    constructor(options: unknown) { notification.create(options) }
    show = notification.show
    on = notification.on
  },
}))

const inbox = (prs: number, issues: number, ciFailed = false, ciSha = "abc", byViewer = true) => ({ prs, issues, ciFailed, ciSha, byViewer })
const change = (name: string, before: InboxChange["before"], after: InboxChange["after"]): InboxChange => ({
  repoId: name,
  name,
  slug: `owner/${name}`,
  before,
  after,
})

it("点击合并通知打开最新的 GitHub 条目，即使仓库名原来会被截断", () => {
  const r = summarizeInboxChanges([
    ...["a", "b", "c"].map((name) => change(name, inbox(0, 0), inbox(1, 0))),
    change("z", inbox(0, 0), {
      ...inbox(1, 1),
      latestPr: { number: 41, createdAt: "2026-04-01T00:00:00Z" },
      latestIssue: { number: 42, createdAt: "2026-04-02T00:00:00Z" },
    }),
  ], "zh-CN")!
  expect(r.title).toBe("z · Issue +1 · PR +1")
  expect(r.body).toBe("在 GitHub 打开 · Issue #42\na · PR +1  •  b · PR +1  •  另有 1 个仓库")
  const openUrl = vi.fn()
  showNotification(r, "icon.png", openUrl)
  expect(notification.create).toHaveBeenCalledWith({ title: r.title, body: r.body, icon: "icon.png" })
  expect(notification.show).toHaveBeenCalledOnce()
  expect(openUrl).not.toHaveBeenCalled()
  const [event, click] = notification.on.mock.lastCall!
  expect(event).toBe("click")
  click()
  expect(openUrl).toHaveBeenCalledWith("https://github.com/owner/z/issues/42")
})

it("用最新 PR 编号直达条目，编号未变化时打开 PR 列表", () => {
  const latestPr = { number: 42, createdAt: "2026-04-01T00:00:00Z" }
  const after = { ...inbox(2, 0), latestPr }
  expect(summarizeInboxChanges([change("z", inbox(1, 0), after)])).toEqual({
    title: "z · PR +1", body: "Open on GitHub · PR #42", url: "https://github.com/owner/z/pull/42",
  })
  expect(summarizeInboxChanges([change("z", { ...inbox(1, 0), latestPr }, after)])).toEqual({
    title: "z · PR +1", body: "Open on GitHub · PR", url: "https://github.com/owner/z/pulls",
  })
})

it("CI 通知直达失败提交的检查", () => {
  const sha = "abc123".repeat(6) + "1234"
  const r = summarizeInboxChanges([change("z", inbox(0, 0), inbox(0, 0, true, sha))], "zh-Hans")
  expect(r?.title).toBe("z · CI 失败")
  expect(r?.body).toBe("在 GitHub 打开 · CI")
  expect(r?.url).toBe(`https://github.com/owner/z/commit/${sha}/checks`)
})

describe("summarizeInboxChanges — 该不该弹", () => {
  it("空输入 → 不弹", () => {
    expect(summarizeInboxChanges([])).toBeNull()
  })

  // 全新安装/换远程后首次拿到缓存：此时「所有 PR」都是新的，全弹一遍就是灾难
  it("首次拿到某仓库的 inbox（before 为 null）→ 不弹", () => {
    expect(summarizeInboxChanges([change("foo", null, inbox(5, 3, true))])).toBeNull()
  })

  it("计数没变 → 不弹", () => {
    expect(summarizeInboxChanges([change("foo", inbox(2, 1), inbox(2, 1))])).toBeNull()
  })

  // PR 被合并、issue 被关掉是好事，不该打扰
  it("计数下降 → 不弹", () => {
    expect(summarizeInboxChanges([change("foo", inbox(3, 2), inbox(1, 0))])).toBeNull()
  })

  it("CI 一直是失败状态 → 不弹（只在「由通过变失败」时提醒一次）", () => {
    expect(summarizeInboxChanges([change("foo", inbox(0, 0, true), inbox(0, 0, true))])).toBeNull()
  })

  it("CI 由失败恢复为通过 → 不弹", () => {
    expect(summarizeInboxChanges([change("foo", inbox(0, 0, true), inbox(0, 0, false))])).toBeNull()
  })
})

describe("summarizeInboxChanges — 文案", () => {
  it("单仓库 PR 增加：标题显示仓库与增量，正文提示点击目标", () => {
    const r = summarizeInboxChanges([change("my-app", inbox(1, 0), inbox(3, 0))])!
    expect(r.title).toBe("my-app · PR +2")
    expect(r.body).toBe("Open on GitHub · PR")
  })

  it("同一仓库多类变化无时间戳时按 PR、Issue、CI 排列", () => {
    const r = summarizeInboxChanges([change("my-app", inbox(1, 1, false), inbox(2, 3, true))])!
    expect(r.title).toBe("my-app · PR +1 · Issue +2 · CI failed")
  })

  it("只有 CI 由通过变失败", () => {
    const r = summarizeInboxChanges([change("my-app", inbox(0, 0, false), inbox(0, 0, true))])!
    expect(r.title).toBe("my-app · CI failed")
    expect(r.body).toBe("Open on GitHub · CI")
  })

  it("多仓库：标题显示点击目标，正文列出其他仓库", () => {
    const r = summarizeInboxChanges([
      change("a", inbox(0, 0), inbox(1, 0)),
      change("b", inbox(0, 0, false), inbox(0, 0, true)),
    ])!
    expect(r.title).toBe("a · PR +1")
    expect(r.body).toBe("Open on GitHub · PR\nb · CI failed")
  })

  // changes 的顺序是并发拉取完成的顺序，每轮都可能不同——输入故意乱序，断言截断后是排序过的确定结果
  it("超过 3 个仓库时按仓库名排序后截断，保证结果确定（不依赖并发完成顺序）", () => {
    const r = summarizeInboxChanges(
      ["e", "c", "a", "d", "b"].map((n) => change(n, inbox(0, 0), inbox(1, 0))),
    )!
    expect(r.title).toBe("a · PR +1")
    expect(r.body).toBe("Open on GitHub · PR\nb · PR +1  •  c · PR +1  •  +2 more")
  })

  it("没有变化的仓库不进入文案（只弹真正有新增的那些）", () => {
    const r = summarizeInboxChanges([
      change("changed", inbox(0, 0), inbox(1, 0)),
      change("unchanged", inbox(2, 2), inbox(2, 2)),
    ])!
    expect(r.title).toBe("changed · PR +1")
    expect(r.body).toBe("Open on GitHub · PR")
  })

  it("同一仓库计数有升有降：只报升的（PR +2 但 issue −1 → 只报 PR +2）", () => {
    const r = summarizeInboxChanges([
      change("my-app", inbox(0, 3), inbox(2, 2)),
    ])!
    expect(r.title).toBe("my-app · PR +2")
    expect(r.body).toBe("Open on GitHub · PR")
  })

  it("恰好 3 个仓库：不出现 +N", () => {
    const r = summarizeInboxChanges(
      ["a", "b", "c"].map((n) => change(n, inbox(0, 0), inbox(1, 0))),
    )!
    expect(r.title).toBe("a · PR +1")
    expect(r.body).toBe("Open on GitHub · PR\nb · PR +1  •  c · PR +1")
  })

  it("恰好 4 个仓库：3 个 + +1", () => {
    const r = summarizeInboxChanges(
      ["a", "b", "c", "d"].map((n) => change(n, inbox(0, 0), inbox(1, 0))),
    )!
    expect(r.title).toBe("a · PR +1")
    expect(r.body).toBe("Open on GitHub · PR\nb · PR +1  •  c · PR +1  •  +1 more")
  })
})

describe("summarizeInboxChanges — CI 通知（ciSha 变化）", () => {
  it("ciFailed 两侧都为 true 且 ciSha 不同 → 通知（新提交上的新失败）", () => {
    const r = summarizeInboxChanges([
      change("my-app", inbox(0, 0, true, "abc"), inbox(0, 0, true, "def")),
    ])!
    expect(r.title).toBe("my-app · CI failed")
    expect(r.body).toBe("Open on GitHub · CI")
  })

  it("ciFailed 两侧都为 true 且 ciSha 相同 → 不通知（同一提交上一直失败）", () => {
    expect(summarizeInboxChanges([
      change("my-app", inbox(0, 0, true, "abc"), inbox(0, 0, true, "abc")),
    ])).toBeNull()
  })

  it("ciFailed 两侧都为 true 但 before.ciSha 为 undefined（旧缓存） → 不通知", () => {
    const before = { prs: 0, issues: 0, ciFailed: true }
    const after = { prs: 0, issues: 0, ciFailed: true, ciSha: "abc" }
    const r = summarizeInboxChanges([change("my-app", before, after)])
    expect(r).toBeNull()
  })

  it("ciFailed 两侧都为 true 但 after.ciSha 为 null → 不通知", () => {
    const after = { prs: 0, issues: 0, ciFailed: true, ciSha: null }
    const r = summarizeInboxChanges([
      change("my-app", inbox(0, 0, true, "abc"), after as unknown as ReturnType<typeof inbox>),
    ])
    expect(r).toBeNull()
  })
})

describe("summarizeInboxChanges — 口径标记 byViewer（Important 2：重启后 me 解析失败误弹回归用例）", () => {
  it("口径相同（两侧都是 byViewer:true）→ 正常按计数差弹", () => {
    const r = summarizeInboxChanges([change("my-app", inbox(1, 0, false, "abc", true), inbox(3, 0, false, "abc", true))])!
    expect(r.title).toBe("my-app · PR +2")
    expect(r.body).toBe("Open on GitHub · PR")
  })

  it("口径不同（byViewer 由 true 变 false，典型为重启后 viewer 查询失败）→ 跳过计数差，不弹", () => {
    expect(summarizeInboxChanges([change("my-app", inbox(1, 0, false, "abc", true), inbox(3, 0, false, "abc", false))])).toBeNull()
  })

  it("口径不同但 CI 由通过变失败 → CI 判定不受口径影响，只报 CI 不报计数", () => {
    const r = summarizeInboxChanges([change("my-app", inbox(1, 0, false, "abc", true), inbox(3, 0, true, "def", false))])!
    expect(r.title).toBe("my-app · CI failed")
    expect(r.body).toBe("Open on GitHub · CI")
  })

  it("旧缓存无 byViewer 字段（undefined）vs 本轮 true → 视为口径不同，不弹计数（升级后第一轮更安全的代价）", () => {
    const before = { prs: 1, issues: 0, ciFailed: false, ciSha: "abc" } // 无 byViewer 字段，模拟老缓存
    const after = { prs: 3, issues: 0, ciFailed: false, ciSha: "abc", byViewer: true }
    const r = summarizeInboxChanges([change("my-app", before, after)])
    expect(r).toBeNull()
  })
})
