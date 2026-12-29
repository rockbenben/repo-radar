import { currentGitIdentity, LOG_UTF8, NO_SHOW_SIGNATURE, runGit, splitLines } from "./git"
import { localDay } from "./local-date"
import { mapLimit } from "./map-limit"
import type { RepoStatus, WorklogCommit, WorklogResponse } from "./types"
import { type History, SEP, WORKLOG_MAX_COMMITS, type WorklogIndex, type WorklogRows } from "./worklog-index"
import type { WorklogVersion } from "./worklog-inputs"

type WorklogRepo = Pick<RepoStatus, "id" | "name" | "displayName" | "path">
type WorklogResult = Pick<WorklogResponse, "commits" | "failed">

/**
 * 各仓库的「有效 user.email」并集（仓库本地覆盖优先于全局，git config 自动就近取）。
 * 「只看我」按整组邮箱匹配——只用全局邮箱的话，本地覆盖了 user.email 的仓库（如工作机 work@corp）
 * 里你的提交会被默认筛选静默漏掉。git config 不走对象库，70 仓库并发读也只要零点几秒。
 */
async function collectUserEmails(paths: string[]): Promise<string[]> {
  const emails = await mapLimit(paths, 8, (p) => runGit(p, ["config", "user.email"]).then((r) => r.stdout.trim()).catch(() => ""))
  return [...new Set(emails.filter((e) => e !== ""))]
}

export async function queryWorklog(repos: RepoStatus[], since: string, until: string, index?: WorklogIndex): Promise<WorklogResponse> {
  const active: RepoStatus[] = []
  const scanFailures: string[] = []
  for (const repo of repos) {
    if (repo.archived) continue
    if (repo.error === null) active.push(repo)
    else scanFailures.push(repo.displayName ?? repo.name)
  }
  const prepared = await index?.prepare(active)
  async function readIdentity() {
    const cached = await prepared?.identity()
    if (cached !== undefined) return cached
    const [identity, emails] = await Promise.all([
      currentGitIdentity(active[0]?.path ?? process.cwd()),
      collectUserEmails(active.map(repo => repo.path)),
    ])
    return identity ? { ...identity, emails: [...new Set([identity.email, ...emails])] } : null
  }
  const [{ commits, failed }, me] = await Promise.all([
    readWorklog(active, since, until, index, prepared?.versions),
    readIdentity(),
  ])
  return { commits, since, until, failed: [...scanFailures, ...failed], me }
}

const WORKLOG_TIMEOUT_MS = 120_000 // 全量遍历各分支历史可能较久（大仓库），给足超时，避免默认 30s 误判成读取失败
const p2 = (n: number) => String(n).padStart(2, "0")

/**
 * 汇总一组仓库在 [since, until] 天范围内的提交（含全部本地分支、排除 merge），新→旧。
 * since/until 为 YYYY-MM-DD，按机器本地时区取两端整天闭区间。day/time 用 Node 从 %cI 按本机本地时区算
 * （不依赖 git 的 --date=format-local，老版本 git 也稳）。某仓库 git log 失败则计入 failed，绝不静默吞掉。
 *
 * 范围过滤放到 Node 里按 day 做（不用 git 的 --since/--until）：git 的 --since 遇到比截止点更旧的提交就停止
 * 沿该父链回溯，若历史里存在非单调的 committer 时间（rebase/cherry-pick/graft 把旧时间戳放到了上面），
 * 夹在区间内、却位于那条更旧提交之后的提交会被漏掉。全量遍历各分支再按日期筛，才不会静默少报。
 */
export async function getWorklog(repos: WorklogRepo[], since: string, until: string): Promise<WorklogResult> {
  return readWorklog(repos, since, until)
}

async function readWorklog(repos: WorklogRepo[], since: string, until: string, index?: WorklogIndex, versions?: Map<string, WorklogVersion | undefined>) {
  const per = await mapLimit(repos, 8, async (r) => {
    const version = versions?.get(r.id)
    const name = r.displayName ?? r.name
    try {
      // --branches HEAD：连游离 HEAD 上的提交一起算（只给 --branches 会漏掉 detached 状态下做的提交，且不报 partial）。
      // HEAD 未出生（orphan 分支刚 checkout、init+fetch 未检出）时带 HEAD 会 exit 128——退回只查 --branches，别把好仓库误报成读取失败。
      // %s 放最后一列：subject 里若混进字面 \x1f 不会把 author/email 串位，多出的段在解析时并回 subject
      const args = (revs: string[]) => [
        ...NO_SHOW_SIGNATURE,
        ...LOG_UTF8, // 少了它，工作记录页的 subject/作者名会与详情面板同屏矛盾：那边已是中文，这边是 U+FFFD
        "--no-optional-locks",
        "log",
        ...revs,
        "--no-merges",
        `--max-count=${WORKLOG_MAX_COMMITS}`,
        `--format=%h${SEP}%cI${SEP}%an${SEP}%ae${SEP}%s`,
      ]
      const load = async (): Promise<History> => {
        let fallback = false
        const res = await runGit(r.path, args(["--branches", "HEAD"]), WORKLOG_TIMEOUT_MS).catch(() => {
          fallback = true
          return runGit(r.path, args(["--branches"]), WORKLOG_TIMEOUT_MS)
        })
        const lines = splitLines(res)
        return { lines, fallback, truncatedAt: lines.length >= WORKLOG_MAX_COMMITS ? lines[lines.length - 1].split(SEP)[1] ?? "" : undefined }
      }
      const hit = version && index?.read(r, version, since, until, history => parseHistory(r, history, since, until).rows)
      if (hit) return hit
      const history = await load()
      const { rows, days } = parseHistory(r, history, since, until, Boolean(version))
      if (days && version) await index?.publish(r, version, history, days)
      return rows
    } catch {
      // 区分「空仓库（一个提交都没有）」与「真读取失败」：前者不算失败，后者才计入 failed。
      // 用 rev-list --all 判定——空仓库 git log --branches 会非零退出但并非错误；rev-list 本身失败则保守当作有提交（记失败）。
      const hasAny = await runGit(r.path, ["--no-optional-locks", "rev-list", "-n", "1", "--all"]).then((x) => x.stdout.trim() !== "").catch(() => true)
      return { matches: [], failed: hasAny ? [name] : [] }
    }
  })
  // 按绝对时刻排序（新→旧）：%cI 带各自时区偏移，字符串比较会按墙钟文本排错序，须解析成时间戳
  const commits = per.flatMap(r => r.matches).sort((a, b) => b.timestamp - a.timestamp).map(({ commit }) => commit)
  return { commits, failed: per.flatMap(r => r.failed) }
}

function parseHistory(r: WorklogRepo, { lines, truncatedAt }: History, since: string, until: string, build = false) {
  let days = build ? new Map<string, string[]>() : undefined
  // 命中上限且截断处（最老一条）仍不早于 since：更深处可能还有窗口内的提交没扫到 → 计入 failed，
  // 前端会亮「结果可能不全」；截断处已早于窗口则说明窗口内已扫全，无需提示
  let partial = false
  if (truncatedAt !== undefined) {
    const oldest = new Date(truncatedAt)
    partial = Number.isNaN(oldest.getTime()) || localDay(oldest) >= since
  }
  const matches: { timestamp: number; commit: WorklogCommit }[] = []
  for (const line of lines) {
    const [hash, date, author, authorEmail, ...rest] = line.split(SEP)
    const d = new Date(date)
    const timestamp = d.getTime()
    const valid = !Number.isNaN(timestamp)
    const day = valid ? localDay(d) : (date ?? "").slice(0, 10)
    if (!valid) days = undefined
    if (days) {
      const group = days.get(day)
      if (group) group.push(line)
      else days.set(day, [line])
    }
    if (day < since || day > until) continue
    matches.push({
      timestamp,
      commit: {
        repoId: r.id,
        repoName: r.displayName ?? r.name,
        // 目录名：repoName 用的是 displayName（package.json 名 / 远程名），而看板卡片上的
        // 标题是目录名——同一个仓库两处两个名字。把目录名一起带上去，前端补一个副标题
        repoDir: r.name,
        hash,
        date,
        day,
        time: valid ? `${p2(d.getHours())}:${p2(d.getMinutes())}` : "",
        subject: rest.join(SEP),
        author: author ?? "",
        authorEmail: authorEmail ?? "",
      },
    })
  }
  const rows: WorklogRows = { matches, failed: partial ? [r.displayName ?? r.name] : [] }
  return { rows, days }
}
