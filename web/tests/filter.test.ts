import { describe, expect, it } from "vitest"
import { applyFilter } from "../src/lib/filter"
import type { FilterState } from "../src/lib/filter"
import type { RepoStatus } from "../src/types"

function repo(over: Partial<RepoStatus>): RepoStatus {
  return {
    id: "x",
    path: "C:\\r",
    name: "r",
    displayName: null,
    description: null,
    language: null,
    archived: false,
    note: null,
    lastOpened: null,
    mergedBranches: [],
    group: "g",
    tags: [],
    favorite: false,
    branch: "main",
    dirty: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
    ahead: -1,
    upstream: null,
    behind: -1,
    stashCount: 0,
    remotes: [],
    lastCommit: null,
    committedAt: null,
    lastActivity: null,
    health: [],
    githubInbox: null,
    stashOldest: null,
    release: null,
    error: null,
    scannedAt: "",
    ...over,
  }
}

describe("applyFilter", () => {
  const repos = [
    repo({ id: "1", name: "alpha", path: "D:\\p\\alpha", group: "365", tags: ["web"] }),
    repo({ id: "2", name: "beta", path: "D:\\p\\beta", group: "misc", lastCommit: { hash: "h", message: "m", author: "a", date: "2026-07-01T00:00:00Z" }, lastActivity: "2026-07-01T00:00:00Z" }),
    repo({ id: "3", name: "gamma", path: "D:\\p\\gamma", group: "365", favorite: true, lastCommit: { hash: "h", message: "m", author: "a", date: "2026-01-01T00:00:00Z" }, lastActivity: "2026-01-01T00:00:00Z" }),
  ]

  it("matches query against name, path and tags (case-insensitive)", () => {
    expect(applyFilter(repos, { query: "ALPHA", group: null, sort: "name", severity: null }).map((r) => r.id)).toEqual(["1"])
    expect(applyFilter(repos, { query: "p\\beta", group: null, sort: "name", severity: null }).map((r) => r.id)).toEqual(["2"])
    expect(applyFilter(repos, { query: "web", group: null, sort: "name", severity: null }).map((r) => r.id)).toEqual(["1"])
  })

  it("filters by tags with AND semantics", () => {
    const rs = [
      repo({ id: "a", name: "a", tags: ["web", "wip"] }),
      repo({ id: "b", name: "b", tags: ["web"] }),
      repo({ id: "c", name: "c", tags: ["wip"] }),
    ]
    const ids = (tags: string[]) => applyFilter(rs, { query: "", group: null, sort: "name", severity: null, tags }).map((r) => r.id)
    expect(ids(["web"])).toEqual(["a", "b"])
    expect(ids(["web", "wip"])).toEqual(["a"]) // 须同时带两个标签
    expect(ids([])).toEqual(["a", "b", "c"])
  })

  it("filters by group", () => {
    expect(applyFilter(repos, { query: "", group: "365", sort: "name", severity: null }).map((r) => r.id)).toEqual(["3", "1"]) // 收藏优先
  })

  it("sorts favorites first, then by name", () => {
    expect(applyFilter(repos, { query: "", group: null, sort: "name", severity: null }).map((r) => r.id)).toEqual(["3", "1", "2"])
  })

  it("sorts by recent activity, null last", () => {
    expect(applyFilter(repos, { query: "", group: null, sort: "activity", severity: null }).map((r) => r.id)).toEqual(["3", "2", "1"])
  })

  // 这个改动的全部意义：改了一整天却没提交的仓库，按提交口径会沉到「上周提交过」的那批下面，
  // 而它恰恰是最该浮上来的那个。lastActivity 已在服务端与提交时间取过晚者，前端只按它排。
  // 同一组数据在 commit 档下必须给出**相反**的次序——两档不是同义词，否则留两个没有意义
  it("activity ranks uncommitted work first; commit ranks the newer commit first", () => {
    const rs = [
      repo({ id: "committed", name: "committed", lastCommit: { hash: "h", message: "m", author: "a", date: "2026-07-01T00:00:00Z" }, lastActivity: "2026-07-01T00:00:00Z" }),
      // 上次提交是一月，但工作区里躺着今天改的文件
      repo({ id: "working", name: "working", lastCommit: { hash: "h", message: "m", author: "a", date: "2026-01-01T00:00:00Z" }, lastActivity: "2026-08-25T09:00:00Z" }),
    ]
    const ids = (sort: FilterState["sort"]) => applyFilter(rs, { query: "", group: null, sort, severity: null }).map((r) => r.id)
    expect(ids("activity")).toEqual(["working", "committed"])
    expect(ids("commit")).toEqual(["committed", "working"]) // 卡片上显示的「最后提交」是七月 > 一月
  })

  // commit 档排的是卡片上直接显示的那个时间（lastCommit.date），不是服务端排序用的 %cI——
  // 用户要能把列表次序和自己看到的「x 天前」逐个对上
  it("commit sort follows the date shown on the card, ignoring lastActivity", () => {
    const rs = [
      repo({ id: "a", name: "a", lastCommit: { hash: "h", message: "m", author: "a", date: "2026-01-01T00:00:00Z" }, lastActivity: "2026-12-01T00:00:00Z" }),
      repo({ id: "b", name: "b", lastCommit: { hash: "h", message: "m", author: "a", date: "2026-06-01T00:00:00Z" }, lastActivity: "2026-06-01T00:00:00Z" }),
    ]
    expect(applyFilter(rs, { query: "", group: null, sort: "commit", severity: null }).map((r) => r.id)).toEqual(["b", "a"])
  })

  // 从未提交过的仓库（git init 之后还没 commit）在 commit 档里排最后，而不是靠 lastActivity 插队
  it("commit sort puts repos with no commit last", () => {
    const rs = [
      repo({ id: "fresh", name: "fresh", lastActivity: "2026-08-25T09:00:00Z" }), // 有改动，无提交
      repo({ id: "old", name: "old", lastCommit: { hash: "h", message: "m", author: "a", date: "2020-01-01T00:00:00Z" }, lastActivity: "2020-01-01T00:00:00Z" }),
    ]
    expect(applyFilter(rs, { query: "", group: null, sort: "commit", severity: null }).map((r) => r.id)).toEqual(["old", "fresh"])
  })

  // 「最近打开」这一档的两行在这轮改动里都被重写过（字符串比较 → 绝对时间），而整个仓库
  // 一条覆盖都没有。它有两层：先按打开时间，都没打开过再按最近活跃兜底
  it("sorts by last opened, falling back to activity when never opened", () => {
    const rs = [
      repo({ id: "never-a", name: "never-a", lastActivity: "2026-01-01T00:00:00Z" }),
      repo({ id: "opened-old", name: "opened-old", lastOpened: "2026-02-01T00:00:00Z" }),
      repo({ id: "never-b", name: "never-b", lastActivity: "2026-08-01T00:00:00Z" }),
      repo({ id: "opened-new", name: "opened-new", lastOpened: "2026-07-01T00:00:00Z" }),
    ]
    // 打开过的在前（按打开时间倒序），从未打开的在后（按最近活跃倒序）
    expect(applyFilter(rs, { query: "", group: null, sort: "opened", severity: null }).map((r) => r.id)).toEqual([
      "opened-new",
      "opened-old",
      "never-b",
      "never-a",
    ])
  })

  // 服务端两个来源的 ISO 形式不同（mtime 是 `…Z`，`%aI` 带 `+08:00`），字符串比较会把
  // 同一时刻的两种写法排反。这两条恰好是逐字符比时顺序相反的一对
  it("orders by absolute time across differing timezone offsets", () => {
    const rs = [
      repo({ id: "later", name: "later", lastActivity: "2026-07-01T05:00:00Z" }), // UTC 05:00
      repo({ id: "earlier", name: "earlier", lastActivity: "2026-07-01T10:00:00+08:00" }), // 实为 UTC 02:00
    ]
    expect(applyFilter(rs, { query: "", group: null, sort: "activity", severity: null }).map((r) => r.id)).toEqual(["later", "earlier"])
  })

  it("matches query against displayName and description", () => {
    const rs = [repo({ id: "9", name: "027", displayName: "repo-radar", description: "本地面板" })]
    expect(applyFilter(rs, { query: "radar", group: null, sort: "name", severity: null })).toHaveLength(1)
    expect(applyFilter(rs, { query: "面板", group: null, sort: "name", severity: null })).toHaveLength(1)
  })

  it("filters by severity", () => {
    const rs = [
      repo({ id: "e1", health: [{ rule: "conflicted", severity: "error", message: "x" }] }),
      repo({ id: "e2", error: "broken", health: [{ rule: "dirty", severity: "warn", message: "x" }] }),
      repo({ id: "w1", health: [{ rule: "dirty", severity: "warn", message: "x" }] }),
      repo({ id: "ok" }),
    ]
    const f = (severity: FilterState["severity"]) =>
      applyFilter(rs, { query: "", group: null, sort: "name", severity }).map((r) => r.id)
    expect(f("error").sort()).toEqual(["e1", "e2"])
    expect(f("warn")).toEqual(["w1"])
    expect(f("ok")).toEqual(["ok"])
    expect(f(null)).toHaveLength(4)
  })
})
