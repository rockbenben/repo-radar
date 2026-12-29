import { Button, Input } from "antd"
import { useState } from "react"
import { useT } from "../i18n"
import type { RepoDetail, RepoStatus } from "../types"
import "./BranchPanel.css"

interface BranchPanelProps {
  repo: Pick<RepoStatus, "branch" | "mergedBranches" | "dirty">
  detail: Pick<RepoDetail, "branches" | "remoteBranches">
  busy: boolean
  onSwitch: (name: string) => void
  onMerge?: (name: string) => void
  onCreate: () => void
  onPrune: () => void
}

export function BranchPanel({ repo, detail, busy, onSwitch, onMerge, onCreate, onPrune }: BranchPanelProps) {
  const t = useT()
  const [search, setSearch] = useState("")
  const query = search.trim().toLowerCase()
  const merged = new Set(repo.mergedBranches)
  const dirty = Object.values(repo.dirty).some(count => count > 0)
  const groups = [
    { local: true, title: t("detail.localBranches"), names: detail.branches },
    { local: false, title: t("detail.remoteBranches"), names: detail.remoteBranches },
  ].map(group => ({
    ...group,
    names: group.names.filter(name => name.toLowerCase().includes(query)),
  })).filter(group => group.names.length > 0)

  return (
    <section className="rr-branches" aria-label={t("detail.switchBranch")} aria-busy={busy}>
      <div className="rr-branch-tools">
        <Input
          allowClear autoFocus
          aria-label={t("git.branchSearch")}
          placeholder={t("git.branchSearch")}
          value={search}
          onChange={e => setSearch(e.target.value)}
          prefix={
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8">
              <circle cx="8.5" cy="8.5" r="6" />
              <path d="m13 13 5 5" strokeLinecap="round" />
            </svg>
          }
        />
        <Button type="primary" disabled={busy} onClick={onCreate}>{t("detail.newBranch")}</Button>
        {merged.size > 0 && (
          <Button danger disabled={busy} onClick={onPrune}>{t("detail.pruneBtn", { n: merged.size })}</Button>
        )}
      </div>
      {dirty && <p className="rr-branch-warning">{t("detail.switchTip")}</p>}
      {groups.length === 0 && <div role="status" className="rr-branch-empty">{t("git.noMatch")}</div>}
      <div className="rr-branch-groups">
        {groups.map(({ local, title, names }) => (
          <div key={title} className="rr-branch-group">
            <h3>{title} <span>{names.length}</span></h3>
            <ul aria-label={title}>
              {names.map(name => {
                const current = local && name === repo.branch
                return (
                  <li key={name} aria-current={current || undefined}>
                    <bdi dir="ltr">{name}</bdi>
                    {local && merged.has(name) && <span className="rr-branch-merged">{t("detail.branchMerged")}</span>}
                    {local && !current && !merged.has(name) && repo.branch && onMerge && (
                      <button type="button" disabled={busy || dirty} title={t(dirty ? "merge.blocked" : "merge.title")}
                        aria-label={`${t("merge.action")} · ${name} → ${repo.branch}`} onClick={() => onMerge(name)}>
                        {t("merge.action")}
                      </button>
                    )}
                    {current ? (
                      <strong>{t("git.current")}</strong>
                    ) : (
                      <button type="button" disabled={busy} aria-label={`${t("detail.switchBranch")} · ${name}`} onClick={() => onSwitch(name)}>
                        {t("detail.switchBranch")}
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
          </div>
        ))}
      </div>
    </section>
  )
}
