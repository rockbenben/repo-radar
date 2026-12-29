import { Button } from "antd"
import { useT } from "../i18n"
import type { IndexState } from "../types"
import "./IndexPanel.css"

export type IndexAction = "stage" | "unstage" | "resolve"

export function IndexPanel({ index, busy, pending, onChange, onEditor, onResolve }: {
  index: IndexState
  busy: boolean
  pending: { action: IndexAction; file: string } | null
  onChange: (action: IndexAction, file: string) => void
  onEditor: () => void
  onResolve: (file: string, selectAll?: boolean) => void
}) {
  const t = useT()
  const rows = (files: string[], action: IndexAction, untracked = false) => files.map(file => {
    const label = t(`index.${action}`)
    return (
      <div className="rr-index-file" key={file}>
        {untracked && <small>{t("git.untracked")}</small>}
        <bdi dir="ltr" title={file}>{file}</bdi>
        {action === "resolve" && (
          <Button type="primary" size="small" disabled={busy} aria-label={`${t("conflict.open")} · ${file}`}
            onClick={() => onResolve(file)}>{t("conflict.open")}</Button>
        )}
        <Button size="small" disabled={busy} loading={pending?.file === file && pending.action === action}
          aria-label={`${label} · ${file}`} onClick={() => onChange(action, file)}>
          <span aria-hidden="true">{action === "stage" ? "+" : action === "unstage" ? "−" : "✓"}</span>{label}
        </Button>
      </div>
    )
  })
  const waiting = index.unstaged.length + index.untracked.length
  return (
    <>
      {index.conflicted.length > 0 && (
        <div className="rr-index-group rr-index-conflict">
          <div className="rr-index-head">
            <strong>{t("index.conflicts")} · {index.conflicted.length} {index.merging && ` · ${t("merge.conflict")}`}</strong>
            {index.conflicted.length > 1 && <Button size="small" disabled={busy}
              onClick={() => onResolve(index.conflicted[0], true)}>{t("conflict.batch")}</Button>}
            <Button size="small" onClick={onEditor}>{t("card.editor")} ↗</Button>
          </div>
          <p>{t("index.conflictHint")}</p>
          <div className="rr-index-list">{rows(index.conflicted, "resolve")}</div>
        </div>
      )}
      {(waiting > 0 || index.staged.length > 0) && (
        <div className="rr-index-columns">
          <div className="rr-index-group">
            <div className="rr-index-head"><strong>{t("index.workspace")}</strong><b>{waiting}</b></div>
            <div className="rr-index-list">
              {rows(index.unstaged, "stage")}
              {rows(index.untracked, "stage", true)}
              {!waiting && <div className="rr-index-empty">✓ {t("card.clean")}</div>}
            </div>
          </div>
          <div className="rr-index-group rr-index-staged">
            <div className="rr-index-head"><strong>{t("index.title")}</strong><b>{index.staged.length}</b></div>
            <div className="rr-index-list">
              {rows(index.staged, "unstage")}
              {!index.staged.length && <div className="rr-index-empty">{t("index.workspace")} → ＋ {t("index.stage")}</div>}
            </div>
          </div>
        </div>
      )}
    </>
  )
}
