// JSON contracts shared by the backend and renderer. Keep this module type-only.
export interface RemoteInfo {
  name: string
  url: string
}

export interface CommitInfo {
  hash: string
  message: string
  author: string
  date: string // ISO 8601
}

export interface DirtyCounts {
  staged: number
  unstaged: number
  untracked: number
  conflicted: number
}

export interface HealthIssue {
  rule: string
  severity: "error" | "warn" | "info"
  message: string
}

export interface GithubInboxItem {
  number: number
  createdAt: string
}

// GitHub 待办汇总：跨仓库「等我的」——后台限流用 gh 拉取并缓存
export interface GithubInbox {
  prs: number // 开放 PR 数
  issues: number // 开放 issue 数
  ciFailed: boolean // 最近一次工作流运行失败
  ciSha?: string | null // 远程默认分支 HEAD oid（CI「已处理」按它记；旧缓存无此字段）
  ciCommittedAt?: string | null
  latestPr?: GithubInboxItem | null
  latestIssue?: GithubInboxItem | null
  // prs/issues 的计数口径：true = 已减去当前登录用户自己开的；旧缓存无此字段（undefined）视同「不确定」。
  // desktop/src/notify.ts 用它判断前后两轮的计数是否可比——口径切换时直接做差会全线虚高，必须能识别出来
  byViewer?: boolean
  // 累计「新到达」数：每轮 max(0, 本轮 - 上轮) 累加，只增不减。**不是 GitHub 返回的字段**，
  // 由 InboxCache.getWithArrivals 附加（缓存条目上记账，见 inbox-cache.ts）。
  //
  // 存在的理由：前端队列的「已处理」水位存在浏览器 localStorage 里，而把水位往下调只发生在
  // 渲染进程活着、且恰好观察到那次下探的时候（web/src/App.tsx 的清理 effect）。托盘常驻
  // （--tray / 开机自启）恰恰是「没有渲染进程」的形态：4 个 PR 全被合掉（差值 ≤ 0，不弹通知，
  // 也没有任何人下调水位）、随后来了 2 个新的 → 系统通知「PR +2」照弹，用户点进来，前端却按
  // 2 ≤ 4 判定为已处理，「该你了」里根本没有这条，而且清理 effect 紧接着把水位降到 2，
  // 2 ≤ 2 依然成立——再也不会出现。计数在服务端累加之后，通知与队列读的是同一条数据链。
  prsAdded?: number
  issuesAdded?: number
}

export interface RepoStatus {
  id: string
  path: string
  name: string
  displayName: string | null // package.json name → origin URL 末段 → null（前端回退 name）
  description: string | null // GitHub 描述（有远程且已补全时优先）→ package.json description → README 首段 → null
  language: string | null // 从标志文件识别的主要语言/技术栈，如 TypeScript / Rust / Python；null = 未识别
  group: string
  tags: string[]
  favorite: boolean
  archived: boolean // 归档：默认从主看板收起
  note: string | null // 项目便签 / 待办，null = 无
  lastOpened: string | null // 上次通过编辑器/终端/目录打开的 ISO 时间；null = 从未
  autoPull?: boolean | null // null 或缺省时跟随全局
  mergedBranches: string[] // 已合并进 HEAD、可安全清理的本地分支（不含当前分支与 main/master）
  branch: string | null // null = detached HEAD
  dirty: DirtyCounts
  ahead: number // -1 = 无 upstream，或配了上游但远程分支已被删（此时 upstream 非 null）
  behind: number // -1 = 同上
  upstream: string | null // 配置的上游分支名；null = 真的没配上游
  stashCount: number
  stashOldest: string | null // 最老一条 stash 的提交时间（ISO）；null = 无 stash。用于「搁了多久」提醒
  // 发版雷达：最新 tag 之后主干堆了多少提交。null = 从未打过 tag（没有发版习惯的仓库不提醒）
  release: { tag: string; ahead: number; tagDate: string } | null
  remotes: RemoteInfo[]
  lastCommit: CommitInfo | null
  // 最后一次提交的**提交者**时间（%cI）；lastCommit.date 是作者时间（%aI）。
  // stale 体检规则与 lastActivity 都按它算——rebase / cherry-pick / amend 保留作者时间，
  // 只有 %cI 反映「提交是什么时候落下的」。null = 没有提交，或读不到
  committedAt: string | null
  // 「最近一次动过这个仓库」的 ISO 时间：工作区未提交改动的最新 mtime 与最后提交时间取晚者。
  // null = 空仓库且工作区干净。排序/统计的「最近活跃」按它，**不按 lastCommit**——改了一天
  // 没提交的仓库按提交时间会沉到「三个月前提交过」的那批下面，而它恰恰是最该浮上来的。
  // 被 .gitignore 忽略的文件不算数（git status 本来就不报），构建产物不会伪造活跃。
  lastActivity: string | null
  health: HealthIssue[]
  githubInbox: GithubInbox | null // 跨仓库「等我的」：PR/issue/CI（后台补全，无 GitHub 远程或未拉到为 null）
  error: string | null // git 命令失败时的摘要或可本地化的错误码（如 manualReposGone:<路径>），正常为 null
  scannedAt: string // ISO 8601
  // 疑似旧身份（搬移提示，见 repo-identity.ts 的 suspect）：这条卡片是新铸的 id，但账本里
  // 恰有一条已失联、origin URL 相同的老条目——标签可能还挂在那边。null/undefined = 没有线索。
  // 提示不是结论：只有用户在卡片上确认后才会发生身份迁移（rebind）
  suspect?: { oldId: string; oldPath: string } | null
}

export type FetchPreview =
  | { repoId: string; remote: string; refs: { source: string; tracking: string; head: string }[]; revision: string }
  | { repoId: string; error: "fetchUnavailable" }

export type PushPreview =
  | { repoId: string; branch: string; head: string; remote: string; destination: string; revision: string }
  | { repoId: string; error: "pushUnavailable" }

export type PullPreview =
  | { repoId: string; branch: string; localHead: string; head: string; remote: string; destination: string; revision: string }
  | { repoId: string; error: "pullUnavailable" }

export interface BatchResultItem {
  repoId: string
  name: string
  ok: boolean
  message: string
  output?: string // 批量执行命令时的输出尾部（fetch/pull/push 不含）
  code?: number | null // 命令退出码
}

export interface BatchProgress {
  taskId: string
  action: string
  done: number
  total: number
  current: string | null // 正在处理的仓库名
  results: BatchResultItem[]
  finished: boolean
  // "single" = 单仓库动作（详情面板里的 拉取/更新/推送），"batch" = 用户在看板上手动发起的批量。
  // 两者复用同一条 batch:progress 通道（单仓库动作也要靠它的回执兑现弹窗里的 ✓/✗），
  // 但只有后者才该在顶栏弹「批量…完成」的横幅——单仓库的结果就地显示在详情面板里。
  scope?: "batch" | "single"
  // 批量执行命令时为 true（只预演、不执行）。前端据此给动作名加一个本地化的「预演」前缀——
  // 服务端过去直接拼中文「预演: 」，英文/日文界面里会漏出中文。
  dryRun?: boolean
}

export interface HeatmapDay {
  date: string // YYYY-MM-DD
  count: number
}

export interface ActivityItem {
  id: string
  name: string
  displayName: string | null
  lastActivityDate: string | null // ISO；排序与列表上显示的相对时间都按它。见 RepoStatus.lastActivity
  // 仍然保留：统计面板的「空仓库」计数问的是「有没有提交过」，那是提交口径的问题，
  // 不能被「工作区有未跟踪文件」顶掉——否则 git init 完写了两个文件的目录不再算空仓库
  lastCommitDate: string | null // ISO；null = 空仓库
}

export interface StashEntry {
  ref: string // 当前的 stash@{n}；仅用于就地 diff/统计，操作一律按 sha 定位（不受丢弃/弹出后重新编号影响）
  sha: string // stash 提交 id；稳定不变。几乎唯一——仅当两条 stash 内容+时间戳(秒)+父提交全同才会撞 sha（罕见，且此时两者可互换）
  branch: string | null // 从 "WIP on <branch>:" 解析出的分支
  message: string // stash 描述，如 "WIP on main: e728679 2"
  date: string // ISO 8601 提交时间
  files: number
  insertions: number
  deletions: number
}

export interface ConflictVersion {
  oid: string
  size: number
  text?: string
}

export interface SideConflict {
  file: string
  revision: string
  kind: "binary" | "delete"
  ours: ConflictVersion | null
  theirs: ConflictVersion | null
  base: ConflictVersion | null
}

export interface ConflictFile {
  file: string
  base: string
  ours: string
  theirs: string
  working: string
  diff3?: string
  revision: string
  markerSize: number
}

export interface IndexState {
  revision: string
  staged: string[]
  unstaged: string[]
  untracked: string[]
  conflicted: string[]
  merging: boolean
  branch: string | null
  head: string | null
}

export interface RepoDetail {
  recentCommits: CommitInfo[]
  stashes: StashEntry[]
  branches: string[] // 本地分支名（含当前分支），main/master 置顶，供详情面板切换
  remoteBranches: string[] // 远程独有分支（本地没有同名的），检出时 git 自动建跟踪分支
}

export interface RepoStashes {
  id: string
  name: string
  displayName: string | null
  path: string
  stashes: StashEntry[]
}

export interface GithubStatus {
  ok: boolean
  error: string | null // 错误码（ghMissing / ghNotLoggedIn / ghQueryFailed），由 web/src/lib/errText.ts 本地化
  prs: { number: number; title: string; url: string; isDraft: boolean }[]
  prsTruncated: boolean // prs 被服务端上限截断：计数要显示成「N+」，否则与「恰好 N 个」无从区分
  prsError?: string
  issues?: { number: number; title: string; url: string }[]
  issuesTruncated?: boolean
  issuesError?: string
  runError?: string
  run: { status: string; conclusion: string | null; workflowName: string; headBranch: string; url?: string } | null
}

export interface WorklogCommit {
  repoId: string
  repoName: string
  repoDir: string // 目录名（repoName 是 displayName，两个名字都带上前端才能对上看板卡片）
  hash: string
  date: string // committer ISO 8601（含时区偏移），已在服务端按绝对时刻排好序
  day: string // 本地日期 YYYY-MM-DD（服务端本地时区，分组用）
  time: string // 本地 HH:mm
  subject: string
  author: string // 作者名 %an
  authorEmail: string // 作者邮箱 %ae（按提交人筛选用）
}

export interface DiffPreview {
  diff: string
}

export interface RepoDiff extends DiffPreview {
  revision?: string
  untracked: string[]
}

export interface StashesResponse {
  repos: RepoStashes[]
}

export interface HeatmapResponse {
  days: HeatmapDay[]
}

export interface ActivityResponse {
  repos: ActivityItem[]
}

export interface WorklogResponse {
  commits: WorklogCommit[]
  since: string
  until: string
  failed: string[]
  me: { name: string; email: string; emails?: string[] } | null
}

export interface WorklogExportStatus {
  archiveDir: string
  ready: boolean
  running: boolean
  pendingDates: string[] | null
  lastSuccessAt: string | null
  lastFailure: { at: string; reason: string } | null
}

export interface ScanStatus {
  lastScanAt: string | null
  watch: { watched: number; total: number }
}

export interface TaskStarted {
  taskId: string
}

export interface ServerEventPayloads {
  "repo:updated": { repo: RepoStatus }
  "batch:progress": BatchProgress
  "scan:progress": { scanned: number; total: number }
  "scan:done": { at: string; repos: RepoStatus[] }
}

export type ServerEvent = {
  [Type in keyof ServerEventPayloads]: { type: Type; payload: ServerEventPayloads[Type] }
}[keyof ServerEventPayloads]

// code 与 CommitCode 同一约定：稳定枚举供前端按语言组装文案，message 保留中文原文作日志/回退
type DiscardCode = "discarded" | "outOfScope" | "unbornHead" | "error"
export interface DiscardResult {
  ok: boolean
  code: DiscardCode
  message: string
}

// code 是稳定枚举，供前端按语言组装文案；message 保留中文原文作日志/回退；detail 是 git 原始报错
type CommitCode = "committed" | "committedPushed" | "pushFailed" | "commitError"
export interface CommitResult {
  ok: boolean
  code: CommitCode
  message: string
  detail?: string
}


export interface StashActionResult {
  ok: boolean
  message: string
  conflict?: boolean
}

export type RepoMutation<Result> = { result: Result; repo: RepoStatus }
