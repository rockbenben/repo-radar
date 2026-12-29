import { App, Button, Input, Modal } from "antd"
import { useState } from "react"
import { useT } from "../i18n"
import { relativeTime } from "../lib/time"
import type { CommitInfo, DiffPreview } from "../types"
import { DiffLines } from "./DiffLines"
import { StatePanel } from "./StatePanel"
import { usePanelData } from "./usePanelData"

function CommitDiff({ repoId, commit, onClose }: { repoId: string; commit: CommitInfo; onClose: () => void }) {
  const t = useT()
  const { result, retry } = usePanelData<DiffPreview>(`/api/repos/${repoId}/commits/${commit.hash}/diff`)
  return (
    <Modal open centered width={1120} footer={null} rootClassName="rr-dialog rr-review" onCancel={onClose}
      closable={{ "aria-label": t("common.close") }} title={<bdi>{commit.message}</bdi>}>
      <div className="rr-commit-meta">
        <code>{commit.hash.slice(0, 8)}</code><bdi>{commit.author}</bdi><time dateTime={commit.date}>{new Date(commit.date).toLocaleString()}</time>
      </div>
      {result.status === "loading" ? <StatePanel compact kind="loading" title={t("detail.diffLoading")} />
        : result.status === "error" ? (
          <StatePanel compact kind="error" title={t("detail.readFail", { err: result.error })}>
            <Button onClick={retry}>{t("common.retry")}</Button>
          </StatePanel>
        ) : result.data.diff ? <DiffLines text={result.data.diff} /> : <StatePanel compact kind="empty" title={t("stash.diffEmpty")} />}
    </Modal>
  )
}

export function CommitHistory({ repoId, commits }: { repoId: string; commits: CommitInfo[] }) {
  const t = useT()
  const { message } = App.useApp()
  const [query, setQuery] = useState("")
  const [selected, setSelected] = useState<CommitInfo | null>(null)
  const term = query.trim().toLowerCase()
  const shown = commits.filter(c => [c.hash, c.author, c.message].some(value => value.toLowerCase().includes(term)))
  async function copy(hash: string) {
    try {
      await navigator.clipboard.writeText(hash)
      message.success(t("worklog.copied"))
    } catch {
      message.error(t("msg.copyFail"))
    }
  }
  return (
    <div className="rr-history">
      <Input value={query} onChange={e => setQuery(e.target.value)} allowClear
        aria-label={t("git.commitSearch")} placeholder={t("git.commitSearch")} />
      {!shown.length && <StatePanel compact kind="search" title={t("git.noMatch")}>
        <Button onClick={() => setQuery("")}>{t("board.clearFilters")}</Button>
      </StatePanel>}
      <div className="rr-history-list">
        {shown.map(c => (
          <div key={c.hash} className="rr-revision">
            <button type="button" className="rr-revision-open" onClick={() => setSelected(c)} title={t("detail.viewDiff")}>
              <bdi>{c.message}</bdi>
              <span className="rr-commit-meta">
                <bdi>{c.author}</bdi><time dateTime={c.date} title={new Date(c.date).toLocaleString()}>{relativeTime(c.date)}</time>
              </span>
            </button>
            <button type="button" className="rr-hash" onClick={() => copy(c.hash)}
              aria-label={`${t("git.copyHash")} ${c.hash}`} title={`${t("git.copyHash")} · ${c.hash}`}>
              {c.hash.slice(0, 8)}
              <svg width="13" height="13" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" fill="none" aria-hidden="true">
                <path d="M9 9h12v12H9z M5 15H3V3h12v2" />
              </svg>
            </button>
          </div>
        ))}
      </div>
      {selected && <CommitDiff repoId={repoId} commit={selected} onClose={() => setSelected(null)} />}
    </div>
  )
}
