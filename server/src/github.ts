import { spawn } from "node:child_process"
import { gitEnvironment } from "./git-env"
import type { GithubInbox, GithubInboxItem, GithubStatus } from "./types"

export { githubRemoteUrl, githubSlug } from "../../shared/src/github"

const GH_TIMEOUT_MS = 15_000

interface GhResult {
  code: number | null
  stdout: string
  stderr: string
}

function runGh(cwd: string, args: string[]): Promise<GhResult> {
  return new Promise((resolve) => {
    const child = spawn("gh", args, { cwd, windowsHide: true, env: gitEnvironment() })
    let stdout = ""
    let stderr = ""
    const timer = setTimeout(() => child.kill(), GH_TIMEOUT_MS)
    // 同 git.ts 的 runGit：无人监听的管道 error 会变成进程级 uncaughtException
    child.stdout?.on("error", () => {})
    child.stderr?.on("error", () => {})
    child.stdout?.on("data", (d: Buffer) => (stdout += d.toString("utf8")))
    child.stderr?.on("data", (d: Buffer) => (stderr += d.toString("utf8")))
    child.on("error", (err) => {
      clearTimeout(timer)
      resolve({ code: null, stdout, stderr: err.message })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

/** 本机是否装了 gh（后台补全前的探测）。装了就不会中途消失——正结果缓存，免得每轮轮询都白 spawn 一次；失败不缓存（可能刚在装）。 */
let ghOk: true | undefined
export async function ghAvailable(): Promise<boolean> {
  if (ghOk) return true
  const v = await runGh(process.cwd(), ["--version"])
  if (v.code === 0) ghOk = true
  return v.code === 0
}

/**
 * 本机 gh 是否已登录。用 `gh auth token` 而不是 `gh auth status`：前者只读本地凭据，
 * 不联网——手动刷新是用户点了才触发的，网络抖动不该被误报成「没登录」。
 * 不缓存失败（可能刚登录完），成功也不缓存：每次只 spawn 一次、只发生在手动刷新路径上。
 */
export async function ghLoggedIn(): Promise<boolean> {
  const res = await runGh(process.cwd(), ["auth", "token"])
  return res.code === 0 && res.stdout.trim() !== ""
}

/**
 * 取指定 GitHub 仓库（owner/repo）的描述。显式传仓库、不依赖 cwd 的默认远程，
 * 避免多远程时 gh 选错仓库、与缓存键不一致。
 * 区分两种「拿不到」：查询失败（未登录/网络/限流）返回 null——调用方**不要缓存**，下次重试；
 * 查询成功但确认无描述返回 { description: null }——可以放心缓存 7 天。
 * 混为一谈的话，一次未登录启动会把全部仓库落盘成「无描述」，登录后 7 天内都不重拉。
 */
export async function getGithubDescription(slug: string): Promise<{ description: string | null } | null> {
  const res = await runGh(process.cwd(), ["repo", "view", slug, "--json", "description"])
  if (res.code !== 0) return null
  try {
    const obj = JSON.parse(res.stdout || "{}") as { description?: unknown }
    const d = typeof obj.description === "string" ? obj.description.trim() : ""
    return { description: d === "" ? null : d }
  } catch {
    return null
  }
}

const INBOX_FIELDS =
  "defaultBranchRef{target{... on Commit{oid committedDate statusCheckRollup{state}}}}"
const OPEN_NEWEST = "states:OPEN,first:1,orderBy:{field:CREATED_AT,direction:DESC}"
const INBOX_QUERY = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${INBOX_FIELDS} ` +
  `pullRequests(${OPEN_NEWEST}){totalCount nodes{number createdAt}} issues(${OPEN_NEWEST}){totalCount nodes{number createdAt}}}}`
// 已知当前登录用户时：issue 减掉我自己开的（filterBy）；PR 没有 createdBy 过滤，用 search 直接数「别人开的 open PR」。
// 「等我的」应是别人提的——自己开的 issue 是备忘、自己开的 PR 是 WIP，都不算
const INBOX_QUERY_ME =
  `query($owner:String!,$name:String!,$me:String!,$prq:String!,$issueq:String!){repository(owner:$owner,name:$name){${INBOX_FIELDS} ` +
  "pullRequests(states:OPEN){totalCount} issues(states:OPEN){totalCount} mine:issues(states:OPEN,filterBy:{createdBy:$me}){totalCount}} " +
  "prOthers:search(query:$prq,type:ISSUE,first:1){issueCount nodes{... on PullRequest{number createdAt}}} " +
  "issueOthers:search(query:$issueq,type:ISSUE,first:1){nodes{... on Issue{number createdAt}}}}"

// 当前登录用户名：只在真拿到时才记死；失败不缓存（下次重试，避免一次抖动永久关掉自开 issue 过滤）。
// viewerInFlight 去重首轮并发（同一批仓库并发开跑时只查一次登录名）。
let viewerLogin: string | undefined
let viewerInFlight: Promise<string | null> | null = null
async function ensureViewer(): Promise<string | null> {
  if (viewerLogin !== undefined) return viewerLogin
  if (viewerInFlight) return viewerInFlight
  viewerInFlight = (async () => {
    try {
      const res = await runGh(process.cwd(), ["api", "graphql", "-f", "query={viewer{login}}"])
      if (res.code !== 0) return null // 本次失败：不缓存，下次再试
      const login = (JSON.parse(res.stdout) as { data?: { viewer?: { login?: string } } }).data?.viewer?.login
      if (typeof login === "string" && login !== "") {
        viewerLogin = login
        return login
      }
      return null // 解析不出：不缓存
    } catch {
      return null
    } finally {
      viewerInFlight = null
    }
  })()
  return viewerInFlight
}

interface InboxNodes {
  nodes?: (GithubInboxItem | null)[] | null
}

interface RawInboxResponse {
  errors?: { path?: (string | number)[] }[]
  data?: {
    repository?: {
      pullRequests?: InboxNodes & { totalCount?: number }
      issues?: InboxNodes & { totalCount?: number }
      mine?: { totalCount?: number }
      defaultBranchRef?: { target?: { oid?: string; committedDate?: string; statusCheckRollup?: { state?: string } | null } | null } | null
    } | null
    prOthers?: (InboxNodes & { issueCount?: number }) | null
    issueOthers?: InboxNodes | null
  }
}

function latestInboxItem(source?: InboxNodes | null): GithubInboxItem | null {
  const item = source?.nodes?.[0]
  return item && Number.isSafeInteger(item.number) && item.number > 0 && Number.isFinite(Date.parse(item.createdAt)) ? item : null
}

/**
 * 把 gh 返回的原始 stdout/退出码解析成 GithubInbox。从 getGithubInbox 里单独抽出来，
 * 是为了脱离真实 gh 子进程即可单测——限流兜底、口径标记这些分支只有这样才有办法被测试钉死。
 * 不看退出码只看数据：gh 对含 errors 的 GraphQL 响应会非零退出，但 stdout 仍带部分数据——
 * search 被二级限流时 repository 字段往往是好的，别因此把整个仓库的 PR/issue/CI 置 null（会冻住旧缓存）
 * me：本次是否已知登录用户名，决定 prs/issues 走「不含自己」还是「含自己」的口径（见 byViewer）。
 * previous：上次缓存的 PR/issue 数和 CI 状态——search（prOthers）与 mine 字段都可能被二级限流单独置空，
 * 缺失时各自沿用对应的上次计数，避免在「不含自己/含自己的总数」间来回震荡，或把「自己开的」误算成 0。
 */
export function parseInboxResponse(
  stdout: string,
  code: number | null,
  me: string | null,
  previous?: GithubInbox,
): GithubInbox | null {
  try {
    const j = JSON.parse(stdout) as RawInboxResponse
    const repo = j.data?.repository
    // pullRequests/issues 字段本身缺失 = 该字段被 GraphQL 错误置空（限流/权限），不是「0 个」——
    // 返回 null 保留旧缓存，绝不把查询失败落盘成 prs:0/issues:0 的假干净（会顶掉之前正确的数据，还带新 TTL）
    if (!repo?.pullRequests || !repo.issues) return null
    const target = repo.defaultBranchRef?.target
    const state = target?.statusCheckRollup?.state
    const errors = j.errors ?? []
    const ciFieldFailed = errors.some(({ path }) => path?.[0] === "repository" && path[1] === "defaultBranchRef")
    const unscopedFailure = code !== 0 && (!errors.length || errors.some(({ path }) => !path?.length))
    let ci = { ciFailed: state === "FAILURE" || state === "ERROR", ciSha: target?.oid ?? null, ciCommittedAt: target?.committedDate ?? null }
    if (ciFieldFailed || (unscopedFailure && state == null)) {
      if (!previous) return null
      // CI 状态和提交是一对。读取失败时一起保留，避免把旧失败算到新提交上。
      ci = { ciFailed: previous.ciFailed, ciSha: previous.ciSha ?? null, ciCommittedAt: previous.ciCommittedAt ?? null }
    }
    const totalIssues = repo.issues.totalCount ?? 0
    // 只算别人开的：PR 用 search 计数（-author:me）。search 字段失败（限流）时沿用上次值防震荡；
    // 取不到登录名（me=null）时必须用**新鲜总数**——这时每轮都会走 prevPrs 的话，
    // 旧值带着新 TTL 反复回写、自我固化，合并/新开 PR 永远反映不出来
    const prOthers = j.data?.prOthers?.issueCount
    // mine（自己开的 issue 数）与 prOthers 同样会被二级限流单独置空——之前这里缺失时直接按 0 算，
    // 等于把「自己开的 issue 数」算成 0，issues 总数虚高同样多，弹一条假的「Issue +N」，
    // 下次刷新又跌回去且没有任何更正。用上一轮缓存的 issues 数直接顶上（它已经是「减去自己」之后
    // 的口径，可以直接复用，不必再减一次）；没有旧缓存兜底时退回未减的总数——首次查询就撞上限流属实少见，
    // 且此时上层的 before 必为 null，notify.ts 本就不会为「首次」弹通知，退回总数不会造成误报
    const mine = repo.mine?.totalCount
    const prs = me ? (typeof prOthers === "number" ? prOthers : (previous?.prs ?? repo.pullRequests.totalCount ?? 0)) : (repo.pullRequests.totalCount ?? 0)
    const issues = !me ? totalIssues : typeof mine === "number" ? Math.max(0, totalIssues - mine) : (previous?.issues ?? totalIssues)
    return {
      prs,
      issues,
      latestPr: prs > 0 ? latestInboxItem(me ? j.data?.prOthers : repo.pullRequests) : null,
      latestIssue: issues > 0 ? latestInboxItem(me ? j.data?.issueOthers : repo.issues) : null,
      ...ci,
      // 口径标记：me 已知即代表 prs/issues 本轮都按「减去自己」口径计算（哪怕某个字段触发了上面的
      // 限流兜底，兜底用的缓存计数 本身也是「减去自己」口径的旧值，口径依然成立）。
      // notify.ts 靠它判断前后两轮的计数是否可比——viewerLogin 一旦解析成功进程内不会再失效，
      // 所以危险方向是重启之后：上一次会话缓存的是「减去自己」，这次会话首个 viewer 查询失败
      // （me=null，开机自启/网络刚上时常见）而仓库查询成功，全部仓库会同时切回「含自己」口径，
      // 直接做差会全线虚高，必须能分辨出口径切换了
      byViewer: me !== null,
    }
  } catch {
    return null // stdout 不是 JSON（gh 未装/未登录的报错文本）
  }
}

/**
 * 汇总某 GitHub 仓库的「等我的」：开放 PR 数、别人开的 open issue 数、默认分支最新提交的 CI 是否失败。
 * 一次 GraphQL 拿齐（比三条 gh 子命令快约 3 倍），供后台限流轮询用。查询失败 / 仓库取不到返回 null（上层保留旧值）。
 * previous：上次缓存的 PR/issue 数和 CI 状态，见 parseInboxResponse 的兜底说明。
 */
export async function getGithubInbox(slug: string, previous?: GithubInbox): Promise<GithubInbox | null> {
  const [owner, name] = slug.split("/")
  if (!owner || !name) return null
  const me = await ensureViewer()
  const args = me
    ? [
        "api",
        "graphql",
        "-f",
        `query=${INBOX_QUERY_ME}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-f",
        `me=${me}`,
        "-f",
        `prq=repo:${slug} is:pr is:open -author:${me} sort:created-desc`,
        "-f",
        `issueq=repo:${slug} is:issue is:open -author:${me} sort:created-desc`,
      ]
    : ["api", "graphql", "-f", `query=${INBOX_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`]
  const res = await runGh(process.cwd(), args)
  return parseInboxResponse(res.stdout, res.code, me, previous)
}

const LIST_LIMIT = 100

type Issue = NonNullable<GithubStatus["issues"]>[number] & { createdAt?: string }
type PullRequest = Issue & { isDraft: boolean }

function isGithubUrl(value: unknown): boolean {
  return typeof value === "string" && value.startsWith("https://github.com/")
}

function isIssue(row: Partial<Issue>): row is Issue {
  return Number.isSafeInteger(row?.number) && (row.number ?? 0) > 0 && typeof row.title === "string" &&
    isGithubUrl(row.url) && (row.createdAt === undefined || typeof row.createdAt === "string")
}

function isRun(row: Partial<NonNullable<GithubStatus["run"]>>): row is NonNullable<GithubStatus["run"]> {
  return typeof row?.status === "string" && typeof row.workflowName === "string" &&
    typeof row.headBranch === "string" && (row.conclusion === null || typeof row.conclusion === "string") &&
    (row.url === undefined || isGithubUrl(row.url))
}

async function listGithub<T>(
  cwd: string,
  slug: string,
  kind: "pr" | "issue" | "run",
  fields: string,
  valid: (row: Partial<T>) => row is T,
): Promise<{ rows: T[]; error?: "ghNotLoggedIn" | "ghQueryFailed" }> {
  const options = kind === "run" ? ["--limit", "1"] : ["--state", "open", "--limit", String(LIST_LIMIT)]
  const res = await runGh(cwd, [kind, "list", "--repo", slug, ...options, "--json", fields])
  if (res.code !== 0) {
    console.error(`[repo-radar] gh ${kind} list failed for ${slug}: ${res.stderr.trim().split("\n").pop()}`)
    return { rows: [], error: /auth|logged in|login/i.test(res.stderr) ? "ghNotLoggedIn" : "ghQueryFailed" }
  }
  try {
    const rows: unknown = JSON.parse(res.stdout)
    if (Array.isArray(rows) && rows.every(valid)) return { rows }
  } catch {
    return { rows: [], error: "ghQueryFailed" }
  }
  return { rows: [], error: "ghQueryFailed" }
}

function newestFirst(a: Issue, b: Issue): number {
  return (Date.parse(b.createdAt ?? "") || 0) - (Date.parse(a.createdAt ?? "") || 0)
}

/** 仅在用户主动查询时取开放 PR、Issue 和最近一次 Actions 运行，任一项失败都保留其他结果。 */
export async function getGithubStatus(cwd: string, slug: string | null): Promise<GithubStatus> {
  const empty: GithubStatus = { ok: false, error: null, prs: [], prsTruncated: false, run: null }
  if (!(await ghAvailable())) return { ...empty, error: "ghMissing" }
  if (!slug) return { ...empty, error: "ghQueryFailed" }

  const [prs, issues, runs] = await Promise.all([
    listGithub<PullRequest>(cwd, slug, "pr", "number,title,url,isDraft,createdAt",
      (row): row is PullRequest => typeof row?.isDraft === "boolean" && isIssue(row)),
    listGithub<Issue>(cwd, slug, "issue", "number,title,url,createdAt", isIssue),
    listGithub<NonNullable<GithubStatus["run"]>>(cwd, slug, "run", "status,conclusion,workflowName,headBranch,url", isRun),
  ])
  if (prs.error && issues.error && runs.error) {
    const needsLogin = [prs.error, issues.error, runs.error].includes("ghNotLoggedIn")
    return { ...empty, error: needsLogin ? "ghNotLoggedIn" : "ghQueryFailed" }
  }
  return {
    ok: true,
    error: null,
    prs: prs.rows.sort(newestFirst),
    prsTruncated: prs.rows.length >= LIST_LIMIT,
    prsError: prs.error,
    issues: issues.rows.sort(newestFirst),
    issuesTruncated: issues.rows.length >= LIST_LIMIT,
    issuesError: issues.error,
    run: runs.rows[0] ?? null,
    runError: runs.error,
  }
}
