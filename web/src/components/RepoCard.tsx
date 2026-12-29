import { Card, Checkbox, Dropdown, Popover } from "antd"
import { type MouseEvent, memo, useEffect, useState } from "react"
import { gt, useT } from "../i18n"
import { errText } from "../lib/errText"
import { healthMessage } from "../lib/healthText"
import { isSideBranch, langColor, remoteWeb } from "../lib/meta"
import { relativeTime } from "../lib/time"
import type { CommitInfo, HealthIssue, RepoDetail, RepoStatus } from "../types"

// 按需预览最近提交，不用打开详情弹窗。
function CommitPreview({ repoId, changes }: { repoId: string; changes: number }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [commits, setCommits] = useState<CommitInfo[] | null>(null)
  // 每次打开都重取。拉过一次就不再拉的话，卡片其余部分（改动数、领先落后）跟着 repo:updated
  // 实时走，这份提交列表却停在**第一次点开**那一刻——之后在这个仓库里提交多少次，
  // 预览里都还是那几条旧提交，而它就贴在实时数字旁边
  useEffect(() => {
    if (!open) return
    let cancelled = false
    setCommits(null) // 先回到「加载中」：宁可空一下，也别把旧列表当成新的展示
    fetch(`/api/repos/${repoId}/detail?basic=1`) // 只要最近提交，跳过 stash/分支重活
      .then((r) => (r.ok ? r.json() : null))
      .then((d: RepoDetail | null) => {
        if (!cancelled) setCommits(d?.recentCommits ?? [])
      })
      .catch(() => {
        if (!cancelled) setCommits([])
      })
    return () => {
      cancelled = true
    }
  }, [open, repoId])
  // biome-ignore-start lint/a11y/noStaticElementInteractions: onClick 只为挡冒泡——预览浮层里点任何
  // 东西都不该顺手打开详情面板；浮层自身无操作语义，可交互控件都在其内部各行
  const content = (
    <div className="rr-preview" role="presentation" onClick={(e) => e.stopPropagation()}>
      {changes > 0 && <div className="ch">{t("preview.dirty", { n: changes })}</div>}
      {commits === null ? (
        <div className="dim">{t("preview.loading")}</div>
      ) : commits.length === 0 ? (
        <div className="dim">{t("preview.empty")}</div>
      ) : (
        commits.map((c) => (
          <div key={c.hash} className="row">
            <span className="t">{relativeTime(c.date)}</span>
            <span className="m">{c.message}</span>
          </div>
        ))
      )}
    </div>
  )
  // biome-ignore-end lint/a11y/noStaticElementInteractions: 预览浮层豁免块结束
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger="click"
      placement="bottomRight"
      title={<span className="mono" style={{ fontSize: 12 }}>{t("preview.title")}</span>}
      content={content}
    >
      <button type="button" className="rr-c-peek" onClick={(e) => e.stopPropagation()} title={t("preview.title")} aria-label={t("preview.title")}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 4.8v3.5l2.3 1.3" />
        </svg>
      </button>
    </Popover>
  )
}

export interface RepoCardProps {
  repo: RepoStatus
  clock: number // 每分钟 +1 的钟摆：让 memo 化的卡片定期重渲，相对时间（「5 分钟前」）才不会在长开页面里冻住
  compact?: boolean
  selected: boolean
  onToggleSelect: (id: string) => void
  onOpen: (id: string, target: "editor" | "terminal" | "explorer") => void
  onShowDetail: (id: string) => void
  onToggleFavorite: (id: string, next: boolean) => void
  onQuickFilter: (term: string) => void
  onFilterTag: (tag: string) => void
  onCopyPath: (path: string) => void
  onRebindSuspect: (id: string) => void
  onDismissSuspect: (id: string) => void
}

function severity(r: RepoStatus): "ok" | "warn" | "crit" {
  if (r.error || r.health.some((h) => h.severity === "error")) return "crit"
  if (r.health.some((h) => h.severity === "warn")) return "warn"
  return "ok"
}

// 365 每日项目的三位编号是真实序列结构——拆出来做成仪表"频道号"，其余为项目名
function splitName(name: string): [string, string] {
  const m = /^(\d{3})-(.+)$/.exec(name)
  return m ? [m[1], m[2]] : ["", name]
}

const OPENS = [
  { key: "editor", tk: "card.editor" },
  { key: "terminal", tk: "card.terminal" },
  { key: "explorer", tk: "card.dir" },
] as const

// 这些健康规则已在状态行以字形显示，不再重复成 chip
const GLYPH_RULES = new Set(["dirty", "unpushed", "behind", "detached-head", "no-upstream"])
const SEV_CHIP: Record<"error" | "warn" | "info", string> = { error: "c", warn: "w", info: "i" }

// chip 只求一眼可读：把服务端整句压成仪表化短标签，数字从原文里取（用全局 gt，非组件上下文）
function shortHealth(h: HealthIssue): string {
  const n = h.message.match(/\d+/)?.[0] ?? ""
  switch (h.rule) {
    case "conflicted":
      return gt("health.conflicted", { n })
    case "no-remote":
      return gt("health.noRemote")
    case "stash-left":
      return gt("health.stash", { n })
    case "stale":
      return n ? gt("health.stale", { n }) : gt("health.staleLong")
    default:
      return h.message
  }
}

// 卡片 chip 的 title：和详情共用 healthText，服务端中文 message 只作兜底
// memo：仅当自身 props 变化才重渲。配合 App 里稳定的回调 + mergeRepo 保留未变仓库引用，
// 一条 repo:updated / 一次选择 / 打字搜索只重渲受影响的卡，而非全部卡片。
export const RepoCard = memo(function RepoCard({
  repo,
  compact = false,
  selected,
  onToggleSelect,
  onOpen,
  onShowDetail,
  onToggleFavorite,
  onQuickFilter,
  onFilterTag,
  onCopyPath,
  onRebindSuspect,
  onDismissSuspect,
}: RepoCardProps) {
  const t = useT()
  const sev = severity(repo)
  const [slot, baseName] = splitName(repo.name)
  // 必须算上 conflicted：只有冲突文件时 status --porcelain=v2 只有 u 行，staged/unstaged/untracked
  // 全是 0，漏掉它这张卡就一边显示「✓ clean」一边挂着红色「N 个文件处于冲突状态」chip。
  // 与 DetailPanel 的同名计算必须同时改，否则会变成「卡片说脏、面板说干净」
  const changes = repo.dirty.staged + repo.dirty.unstaged + repo.dirty.untracked + repo.dirty.conflicted
  // 工作区里比最后一次提交更新的改动时间；没有则 null（干净仓库两者相等，没什么可补充的）。
  // 按绝对时间比而不是比字符串：两边的 ISO 形式不同（mtime 是 `…Z`，提交带 `+08:00`）
  const touchedAt =
    repo.lastActivity !== null && repo.lastCommit !== null && new Date(repo.lastActivity) > new Date(repo.lastCommit.date)
      ? repo.lastActivity
      : null
  const web = remoteWeb(repo.remotes)
  const desc = repo.description ?? (repo.displayName && repo.displayName !== repo.name ? repo.displayName : null)
  const chips = repo.health.filter((h) => !GLYPH_RULES.has(h.rule))
  const stop = (e: MouseEvent) => e.stopPropagation()

  return (
    <Card
      data-repo-id={repo.id}
      className={`rr-card${compact ? " rr-card-compact" : ""} ${sev}${selected ? " sel" : ""}${repo.archived ? " arch" : ""}`}
      variant="borderless"
      onClick={() => onShowDetail(repo.id)}
    >
      <div className="rr-c-top">
        <span className="rr-c-check">
          <Checkbox aria-label={repo.name} checked={selected} onClick={stop} onChange={() => onToggleSelect(repo.id)} />
        </span>
        {slot && (
          <span className="rr-c-slot" title={`#${slot}`}>
            {slot}
          </span>
        )}
        <button type="button" className="rr-c-name" title={repo.name} onClick={(e) => { stop(e); onShowDetail(repo.id) }}>
          {baseName}
        </button>
        {!compact && repo.archived && <span className="rr-c-arch" title={t("annun.archivedViewTip")}>{t("card.archived")}</span>}
        {!compact && repo.language && (
          <button type="button"
            className="rr-c-lang"
            title={t("card.filterLang", { lang: repo.language })}
            onClick={(e) => {
              stop(e)
              onQuickFilter(repo.language!)
            }}
          >
            <span className="ld" style={{ background: langColor(repo.language) }} />
            {repo.language}
          </button>
        )}
        <button type="button"
          className={`rr-c-fav${repo.favorite ? " on" : ""}`}
          onClick={(e) => {
            stop(e)
            onToggleFavorite(repo.id, !repo.favorite)
          }}
          aria-pressed={repo.favorite}
          aria-label={repo.favorite ? t("card.favOff") : t("card.favOn")}
          title={repo.favorite ? t("card.favOff") : t("card.favOn")}
        >
          {repo.favorite ? "★" : "☆"}
        </button>
      </div>

      {!compact && repo.note && (
        <div className="rr-c-notetext" title={repo.note}>
          📝 {repo.note}
        </div>
      )}
      {!compact && desc && <div className="rr-c-desc">{desc}</div>}

      <div className="rr-c-signals">
        <div className="rr-c-status">
          {repo.branch === null ? (
            repo.error === null && <span className="br det" title={t("lamp.detachedTip")}>✖ {t("card.detached")}</span>
          ) : (
            <span className="br" title={repo.branch}>
              ⎇ {repo.branch}
              {!compact && isSideBranch(repo.branch) && <span className="side"> ({t("card.nonMain")})</span>}
            </span>
          )}
          {changes === 0 && repo.branch !== null ? (
            <span className="clean">✓ {t("card.clean")}</span>
          ) : (
            <>
              {repo.dirty.staged > 0 && <span className="stg">+{repo.dirty.staged}</span>}
              {repo.dirty.unstaged > 0 && <span className="mod">~{repo.dirty.unstaged}</span>}
              {repo.dirty.untracked > 0 && <span className="mod">?{repo.dirty.untracked}</span>}
            </>
          )}
          {repo.ahead > 0 && <span className="ahead">↑{repo.ahead}</span>}
          {repo.behind > 0 && <span className="behind">↓{repo.behind}</span>}
          {/* 判据必须与 health.ts 的 no-upstream 逐条对齐——那边有 branch !== null，这里漏了它就会在
              游离 HEAD 上挂出「未跟踪上游」，而同一仓库的体检区不列这条，两处直说矛盾；游离时也压根
              没有分支可跟踪，照提示去 git push -u 直接报错。upstream 非 null = 上游分支已被删 */}
          {repo.ahead === -1 && repo.upstream === null && repo.branch !== null && repo.remotes.length > 0 && (
            <span className="rr-chip i" title={t("card.noUpstream")}>{t("card.noUpstream")}</span>
          )}
        </div>

        {(chips.length > 0 || repo.mergedBranches.length > 0) && (
          <div className="rr-c-chips">
            {chips.map((h) => (
              <span key={h.rule} className={`rr-chip ${SEV_CHIP[h.severity]}`} title={healthMessage(t, h)}>
                {shortHealth(h)}
              </span>
            ))}
            {repo.mergedBranches.length > 0 && (
              <span className="rr-chip i" title={t("health.cleanBranchesTip", { list: repo.mergedBranches.join("、") })}>
                {t("health.cleanBranches", { n: repo.mergedBranches.length })}
              </span>
            )}
          </div>
        )}

      </div>

      {/* 弹簧：网格里矮内容的卡片被拉到同排高度时，多余空间吸收在这里——
          「最近提交 + 底部控制条」因此永远锚成页脚，而不是提交行悬在半空 */}
      {!compact && <div className="rr-c-spring" />}
      <div className="rr-c-last">
        {repo.error ? (
          <span className="msg" title={errText(t, repo.error)} style={{ color: "var(--crit)" }}>
            {errText(t, repo.error)}
          </span>
        ) : repo.lastCommit ? (
          <>
            <span className="msg" title={repo.lastCommit.message}>
              <span className="q">“</span>
              {repo.lastCommit.message}
              <span className="q">”</span>
            </span>
            {/* 默认排序是「最近活跃」，而卡片上唯一的时间是**提交**时间——于是一张写着
                「3 个月前」的卡片排在「昨天」上面，屏幕上没有任何东西解释这个次序。
                工作区有更新的改动时，把那个时间挂进 title：不动版面、不加样式，
                悬停就能看到排在前面的理由。相等时不挂，免得每张干净卡片都多一句废话 */}
            <span className="ago" title={touchedAt === null ? undefined : t("card.lastTouched", { t: relativeTime(touchedAt) })}>
              {relativeTime(repo.lastCommit.date)}
            </span>
            <CommitPreview repoId={repo.id} changes={changes} />
          </>
        ) : (
          <span className="msg" style={{ color: "var(--dim)" }}>
            {t("card.emptyRepo")}
          </span>
        )}
      </div>

      {!compact && (
        <div className="rr-c-foot">
          {web && (
            <a className="rem" href={web.url} target="_blank" rel="noreferrer" onClick={stop} title={web.url}>
              {web.label}
            </a>
          )}
          {repo.tags.length > 0 && (
            <span className="tags">
              {repo.tags.map((tag) => (
                <button type="button"
                  key={tag}
                  title={t("card.filterTag", { tag })}
                  onClick={(e) => {
                    stop(e)
                    onFilterTag(tag)
                  }}
                >
                  {tag}
                </button>
              ))}
            </span>
          )}
        </div>
      )}

      {repo.suspect && (
        <div className="rr-c-suspect">
          <span className="tx">{t("card.suspectHint", { path: repo.suspect.oldPath })}</span>
          <button type="button" className="mv" onClick={(e) => { stop(e); onRebindSuspect(repo.id) }}>
            {t("card.suspectMigrate")}
          </button>
          <button type="button" className="ig" onClick={(e) => { stop(e); onDismissSuspect(repo.id) }}>
            {t("card.suspectIgnore")}
          </button>
        </div>
      )}

      {/* biome-ignore lint/a11y/noStaticElementInteractions: onClick 只为挡冒泡——操作栏空白处
          点到不该触发「打开详情」，栏内按钮各有自己的 handler */}
      <div className="rr-c-acts" role="presentation" onClick={stop}>
        {compact ? (
          <>
            <button type="button" className="rr-row-action" onClick={() => onOpen(repo.id, "editor")}>
              {t("card.editor")}
            </button>
            <Dropdown
              trigger={["click"]}
              menu={{
                items: [
                  { key: "terminal", label: t("card.terminal"), onClick: () => onOpen(repo.id, "terminal") },
                  { key: "explorer", label: t("card.dir"), onClick: () => onOpen(repo.id, "explorer") },
                  { key: "copy", label: t("card.copy"), onClick: () => onCopyPath(repo.path) },
                ],
              }}
            >
              <button type="button" className="rr-row-action" aria-label={t("palette.more")} title={t("palette.more")}>
                ⋯
              </button>
            </Dropdown>
          </>
        ) : (
          <div className="rr-c-rail">
            {OPENS.map((o) => (
              <button type="button" key={o.key} className="seg" title={t("card.openWith", { label: t(o.tk) })} onClick={() => onOpen(repo.id, o.key)}>
                {t(o.tk)}
              </button>
            ))}
            <button type="button" className="seg" title={t("card.copyTip", { path: repo.path })} onClick={() => onCopyPath(repo.path)}>
              {t("card.copy")}
            </button>
          </div>
        )}
      </div>
    </Card>
  )
})
