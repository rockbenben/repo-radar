import { App as AntdApp, Button, Segmented, Select } from "antd"
import { useEffect, useMemo, useRef, useState } from "react"
import { useT } from "../i18n"
import { pref, savePref } from "../lib/prefs"
import { ymd } from "../lib/time"
import type { WorklogCommit, WorklogResponse } from "../types"
import { StatePanel } from "./StatePanel"

const ALL = "" // 提交人筛选：空串 = 全部

const daysAgo = (n: number) => {
  const d = new Date()
  d.setDate(d.getDate() - n)
  return ymd(d)
}
// 转义 markdown 行内特殊字符，避免 commit 信息里的 `*_[]#|<>~ 破坏导出格式
const escMd = (s: string) => s.replace(/([\\`*_[\]#|<>~])/g, "\\$1")

const PRESETS = [0, 2, 6, 29] // 今天 / 近3天 / 近7天 / 近30天（含今天）

// 上次的工作记录筛选（日期区间 + 提交人）。键经 prefs 加 rr. 前缀 → localStorage 里的 rr.worklog
const FILTER_KEY = "worklog"
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/

/** 读取上次的筛选。只接受形状合法的值：日期必须是 YYYY-MM-DD 且先后有序，
 *  坏了就整体退回默认值——localStorage 是用户可手改的，坏数据不该把界面卡在空区间上。 */
function readSavedFilter(): { since?: string; until?: string; author?: string } {
  const raw = pref(FILTER_KEY, "")
  if (raw === "") return {}
  try {
    const saved = JSON.parse(raw) as Record<string, unknown>
    const since = typeof saved.since === "string" && ISO_DAY.test(saved.since) ? saved.since : undefined
    const until = typeof saved.until === "string" && ISO_DAY.test(saved.until) ? saved.until : undefined
    const rangeOk = since !== undefined && until !== undefined && since <= until
    return {
      ...(rangeOk ? { since, until } : {}),
      ...(typeof saved.author === "string" ? { author: saved.author } : {}),
    }
  } catch {
    return {}
  }
}

export function WorklogView({ lastScanAt, onOpenRepo, onOpenExport }: {
  lastScanAt: string | null
  onOpenRepo: (id: string) => void
  onOpenExport: () => void
}) {
  const t = useT()
  const { message } = AntdApp.useApp()
  const [saved] = useState(readSavedFilter) // 只读一次：重渲不重读，避免覆盖用户刚做的修改
  const [since, setSince] = useState(() => saved.since ?? daysAgo(6))
  const [until, setUntil] = useState(() => saved.until ?? ymd(new Date()))
  const [data, setData] = useState<WorklogCommit[] | null>(null)
  const [failed, setFailed] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [me, setMe] = useState<WorklogResponse["me"]>(null)
  const [author, setAuthor] = useState<string>(() => saved.author ?? ALL) // 选中的提交人邮箱；ALL = 全部
  // 只在首个响应把默认设成「只看我」，之后尊重用户选择；上次存过选择（哪怕是「全部」）就不再改
  const authorInited = useRef(saved.author !== undefined)

  // 变更写回：下次打开仍停在同一个人、同一段时间上；首次访问写入的就是当天的默认区间
  useEffect(() => {
    savePref(FILTER_KEY, JSON.stringify({ since, until, author }))
  }, [since, until, author])

  // biome-ignore-start lint/correctness/useExhaustiveDependencies: 扫描完成或手动重试时重新读取相同日期范围。
  useEffect(() => {
    // 范围为空（清空了日期框）或反转时别发请求、别卡转圈，直接清成空态
    if (since === "" || until === "" || since > until) {
      setData([])
      setFailed([])
      setError(null)
      return
    }
    setData(null)
    setError(null)
    setFailed([])
    let cancelled = false
    fetch(`/api/worklog?since=${since}&until=${until}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((body: WorklogResponse) => {
        if (cancelled) return
        setData(body.commits)
        setFailed(body.failed ?? [])
        const m = body.me ?? null
        setMe(m)
        if (!authorInited.current) {
          authorInited.current = true
          setAuthor(m?.email ?? ALL) // 默认「只看我」；拿不到 git 身份则退回「全部」
        }
      })
      .catch((err) => !cancelled && setError(String(err)))
    return () => {
      cancelled = true
    }
  }, [since, until, lastScanAt, reload])
  // biome-ignore-end lint/correctness/useExhaustiveDependencies: 扫描完成触发集豁免块结束

  const applyPreset = (n: number) => {
    setSince(daysAgo(n))
    setUntil(ymd(new Date()))
  }
  const activePreset = useMemo(() => {
    if (until !== ymd(new Date())) return -1
    return PRESETS.indexOf(PRESETS.find((n) => daysAgo(n) === since) ?? -1)
  }, [since, until])

  // 提交人下拉：从当前结果按邮箱汇总（去重）；「只看我」与「全部」始终在最前
  const authorOptions = useMemo(() => {
    const byEmail = new Map<string, string>() // email -> name
    for (const c of data ?? []) if (c.authorEmail && !byEmail.has(c.authorEmail)) byEmail.set(c.authorEmail, c.author)
    const opts: { value: string; label: string }[] = [{ value: ALL, label: t("worklog.authorAll") }]
    if (me) opts.push({ value: me.email, label: t("worklog.authorMe") })
    // 除主邮箱外其余仍单列——「只看我」是并集视图（含各仓库本地覆盖的邮箱），但每个邮箱保留可单独查看的入口，
    // 万一某仓库配了别人/bot 的邮箱被并进来，用户还能把它挑出来看
    for (const [email, name] of byEmail) if (email !== me?.email) opts.push({ value: email, label: name || email })
    return opts
  }, [data, me, t])

  // 按选中的提交人（邮箱）筛选；ALL = 不筛。「只看我」按整组邮箱匹配（全局 + 各仓库本地覆盖），
  // 不然本地覆盖了 user.email 的仓库里你的提交会被漏掉
  const shown = useMemo(() => {
    if (author === ALL) return data ?? []
    const mine = me && author === me.email ? new Set(me.emails ?? [me.email]) : new Set([author])
    return (data ?? []).filter((c) => mine.has(c.authorEmail))
  }, [data, author, me])

  // 已按新→旧排序；相邻同一天归组
  const groups = useMemo(() => {
    const gs: [string, WorklogCommit[]][] = []
    for (const c of shown) {
      const day = c.day // 服务端本地时区算好的日期，和范围过滤同一时区
      const last = gs[gs.length - 1]
      if (last && last[0] === day) last[1].push(c)
      else gs.push([day, [c]])
    }
    return gs
  }, [shown])
  const repoCount = useMemo(() => new Set(shown.map((c) => c.repoId)).size, [shown])

  const toMarkdown = () => {
    let s = `# ${t("nav.worklog")} ${since} ~ ${until}\n`
    for (const [day, cs] of groups) {
      s += `\n## ${day}\n`
      for (const c of cs) s += `- **${escMd(c.repoName)}** ${c.time} ${escMd(c.subject)}\n`
    }
    return s
  }
  const copyMd = async () => {
    try {
      await navigator.clipboard.writeText(toMarkdown())
      message.success(t("worklog.copied"))
    } catch {
      message.error(t("worklog.copyFail"))
    }
  }

  return (
    <main className="rr-main rr-secondary rr-worklog">
      <div className="rr-board-head">
        <h1>{t("nav.worklog")}</h1>
        {shown.length > 0 && (
          <span className="sum" aria-live="polite">{t("worklog.summary", { commits: shown.length, repos: repoCount, days: groups.length })}</span>
        )}
        <div className="rr-board-links">
          <Button onClick={onOpenExport}>{t("settings.worklogExport")}</Button>
          {shown.length > 0 && <Button type="primary" onClick={copyMd}>{t("worklog.copyMd")}</Button>}
        </div>
      </div>
      <div className="rr-wl-bar">
        <Segmented
          value={activePreset}
          onChange={(v) => applyPreset(PRESETS[v as number])}
          options={PRESETS.map((n, i) => ({ value: i, label: n === 0 ? t("worklog.today") : t("worklog.lastDays", { n: n + 1 }) }))}
        />
        <span className="range">
          {/* 清空日期框会传空串：忽略之，保留原值，避免范围变空导致整片空态 */}
          {/* biome-ignore lint/complexity/useMathMinMax: ISO 日期字符串不能用 Math.min/max */}
          <input type="date" aria-label={t("worklog.startDate")} value={since} max={until} onChange={(e) => e.target.value !== "" && setSince(e.target.value > until ? until : e.target.value)} />
          <span className="sep" aria-hidden="true">–</span>
          {/* biome-ignore lint/complexity/useMathMinMax: ISO 日期字符串不能用 Math.min/max */}
          <input type="date" aria-label={t("worklog.endDate")} value={until} min={since} max={ymd(new Date())} onChange={(e) => e.target.value !== "" && setUntil(e.target.value < since ? since : e.target.value)} />
        </span>
        <Select
          className="rr-wl-author"
          aria-label={authorOptions.find((option) => option.value === author)?.label ?? author}
          prefix={
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <circle cx="8" cy="5" r="3" />
              <path d="M2.5 14a5.5 4.5 0 0 1 11 0" />
            </svg>
          }
          value={author}
          onChange={setAuthor}
          options={authorOptions}
          popupMatchSelectWidth={false}
        />
      </div>

      {failed.length > 0 && (
        <StatePanel kind="error" compact={!!data?.length} title={t("worklog.partial", { n: failed.length, names: failed.join(", ") })}>
          <Button onClick={() => setReload((n) => n + 1)}>{t("common.retry")}</Button>
        </StatePanel>
      )}
      {error ? (
        <StatePanel kind="error" title={t("worklog.loadFail", { err: error })}>
          <Button type="primary" onClick={() => setReload((n) => n + 1)}>{t("common.retry")}</Button>
        </StatePanel>
      ) : data === null ? (
        <StatePanel kind="loading" title={t("worklog.loading")} />
      ) : data.length === 0 ? (
        failed.length === 0 && <StatePanel kind="empty" title={t("worklog.empty")} />
      ) : shown.length === 0 ? (
        <StatePanel kind="search" title={t("worklog.emptyFiltered", { all: t("worklog.authorAll") })}>
          <Button onClick={() => setAuthor(ALL)}>{t("worklog.authorAll")}</Button>
        </StatePanel>
      ) : (
        groups.map(([day, cs]) => (
          <section key={day} className="rr-wl-day">
            <div className="rr-ghd">
              <h2 className="nm">{day}</h2>
              <span className="ct">{cs.length}</span>
            </div>
            {cs.map((c) => (
              <div className="rr-wl-row" key={`${c.repoId}-${c.hash}`}>
                <span className="time">{c.time}</span>
                <span className="project">
                  <button type="button" className="repo rr-repo-clk" onClick={() => onOpenRepo(c.repoId)} title={t("common.openRepoTip")}>
                    {c.repoName}
                  </button>
                  {c.repoDir && c.repoDir !== c.repoName && <span className="dir" title={c.repoDir}>{c.repoDir}</span>}
                </span>
                <span className="msg" dir="auto">{c.subject}</span>
                <bdi className="hash">{c.hash}</bdi>
              </div>
            ))}
          </section>
        ))
      )}
    </main>
  )
}
