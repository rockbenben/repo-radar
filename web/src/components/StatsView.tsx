import { Button } from "antd"
import { useEffect, useState } from "react"
import { useT } from "../i18n"
import { relativeTime } from "../lib/time"
import type { ActivityItem, ActivityResponse, HeatmapDay, HeatmapResponse } from "../types"
import { Heatmap } from "./Heatmap"
import { StatePanel } from "./StatePanel"

export function StatsView({ lastScanAt, onOpenRepo }: { lastScanAt: string | null; onOpenRepo: (id: string) => void }) {
  const t = useT()
  const [days, setDays] = useState<HeatmapDay[] | null>(null)
  const [activity, setActivity] = useState<ActivityItem[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0) // 失败后手动重试：自增触发重取

  // biome-ignore-start lint/correctness/useExhaustiveDependencies: reload 与 lastScanAt 分别触发重试和扫描后刷新。
  // t/语言不进依赖，避免切语言重复请求
  useEffect(() => {
    let cancelled = false
    setError(null)
    setDays(null)
    setActivity(null)
    Promise.all([
      fetch("/api/stats/heatmap?days=365").then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))),
      fetch("/api/stats/activity").then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))),
    ])
      .then(([heat, act]: [HeatmapResponse, ActivityResponse]) => {
        if (cancelled) return
        setDays(heat.days)
        setActivity(act.repos)
      })
      .catch((err) => !cancelled && setError(String(err)))
    return () => {
      cancelled = true
    }
  }, [reload, lastScanAt])
  // biome-ignore-end lint/correctness/useExhaustiveDependencies: 重试心跳豁免块结束

  const total = (days ?? []).reduce((sum, d) => sum + d.count, 0)
  const activeDays = (days ?? []).filter((d) => d.count > 0).length
  // 上面那排读数讲的是**提交**（热力图、活跃天数），所以「空仓库」按有没有提交过判：
  // git init 完写了两个文件的目录工作区是有 mtime 的，拿活跃口径判会把它算成活跃仓库
  const nonEmpty = (activity ?? []).filter((a) => a.lastCommitDate !== null)
  const empty = (activity?.length ?? 0) - nonEmpty.length
  // 下面两个榜单按**活跃**筛，与看板卡片的排序同一口径——两处的标题在 18 种语言里是同一个词
  // （sort.activity 与 stats.recentActive；ja/ko 的排序项按该语言习惯带「…順/…순」后缀）。
  // 用提交口径筛的话，两块地方对同一个仓库给出不同
  // 答案，而榜单照样凑满 15 行，看不出少了谁。
  //
  // 注意举例时别拿「git init 之后还没提交、改了一整天」当典型：那种仓库整棵树是一条
  // `? src/`，worktreeTouchedAt 只能取到目录 mtime——新建/删除文件算数，改文件内容不算
  // （见 git.ts worktreeTouchedAt 的少报清单）。它仍然属于这里要照顾的一类，只是不完整
  const dated = (activity ?? []).filter((a) => a.lastActivityDate !== null)
  const top = dated.slice(0, 15)
  const topIds = new Set(top.map((a) => a.id))
  const stale = dated
    .filter((a) => !topIds.has(a.id))
    .slice(-10)
    .reverse()

  const gauge = (v: number, k: string, icon: string, cls = "") => (
    <span className="cell">
      <span className="k">{k}</span>
      <span className={`v${cls ? ` ${cls}` : ""}`}>{v}</span>
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d={icon} />
      </svg>
    </span>
  )
  const row = (a: ActivityItem, i: number) => (
    <button key={a.id} type="button" className="r rr-r-clk" onClick={() => onOpenRepo(a.id)} title={t("common.openRepoTip")}>
      <span className="rank">{i + 1}</span>
      <span className="nm" title={a.displayName ?? a.name}>{a.displayName ?? a.name}</span>
      {/* 目录名：看板卡片上的标题是**目录名**，这里的主标题是 displayName
          （package.json 名或远程名）——同一个仓库在两处两个名字。把目录名补在后面，
          用户不必猜「repo-radar」对应磁盘上哪个文件夹 */}
      {a.displayName && a.displayName !== a.name && <span className="dir" title={a.name}>{a.name}</span>}
      <span className="ago">{a.lastActivityDate ? relativeTime(a.lastActivityDate) : t("stats.emptyRepo")}</span>
    </button>
  )
  // 两块榜单行式相同、排序方向相反，方向原本只写在标题里——各挂一行列头，最右那列一眼可知是「最后活跃」（C-S1）
  const listHead = (
    <div className="rr-actlist-hd" aria-hidden="true">
      <span className="rank">#</span>
      <span className="nm">{t("stats.colProject")}</span>
      <span className="ago">{t("stats.colLastActive")}</span>
    </div>
  )

  return (
    <main className="rr-main rr-secondary rr-stats">
      <div className="rr-board-head"><h1>{t("nav.stats")}</h1></div>
      {error ? (
        <StatePanel kind="error" title={t("stats.loadFail", { err: error })}>
          <Button type="primary" onClick={() => setReload((n) => n + 1)}>{t("common.retry")}</Button>
        </StatePanel>
      ) : days === null || activity === null ? (
        <StatePanel kind="loading" title={t("stats.loading")} />
      ) : (
        <>
          <div className="rr-readout rr-stat-gauges">
            {gauge(total, t("stats.commits"), "M2 12h5m10 0h5M7 12a5 5 0 1 0 10 0 5 5 0 1 0-10 0", "sig")}
            {gauge(activeDays, t("stats.activeDays"), "M4 5h16v16H4zM8 3v4m8-4v4M4 10h16M9 15l2 2 4-4")}
            {gauge(nonEmpty.length, t("stats.activeRepos"), "M2 12h5l3-9 4 18 3-9h5", "ok")}
            {gauge(empty, t("stats.emptyRepos"), "M3 5h7l2 3h9v12H3z", "dim")}
            {gauge(activity.length, t("stats.totalRepos"), "M12 3 2 8l10 5 10-5zM2 12l10 5 10-5M2 16l10 5 10-5")}
          </div>

          <section className="rr-stat-heatmap">
            <h2>{t("stats.heatmapTitle")}</h2>
            {/* legend 不能只给详情面板那张小图：这张才是主图（371 格、五档绿），
                没有色阶说明的话深浅只是装饰，读者无从判断"深一点"到底多多少 */}
            <Heatmap days={days} legend months />
          </section>
          <div className="rr-stat-lists">
            <section>
              <h2>{t("stats.recentActive")}</h2>
              {top.length > 0 && <div className="rr-actlist">{listHead}{top.map(row)}</div>}
              {stale.length === 0 && <div className="rr-actlist-empty">{t("stats.noStale")}</div>}
            </section>
            {stale.length > 0 && (
              <section>
                <h2>{t("stats.staleTop", { n: stale.length })}</h2>
                <div className="rr-actlist">{listHead}{stale.map(row)}</div>
              </section>
            )}
          </div>
        </>
      )}
    </main>
  )
}
