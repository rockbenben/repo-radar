import { Button, Modal } from "antd"
import { useEffect, useState } from "react"
import { useT } from "../i18n"
import type { PullPreview, PushPreview, RepoStatus } from "../types"
import { StatePanel } from "./StatePanel"
import "./SyncReview.css"

type Confirmation = { repoId: string; revision: string }
type Review = {
  action: "pull" | "push"
  repos: RepoStatus[]
  finish: (confirmations: Confirmation[]) => void
}

export function useSyncReview(repos: RepoStatus[]) {
  const [review, setReview] = useState<Review | null>(null)
  async function confirmSync(action: "fetch" | "pull" | "push", ids: string[]) {
    if (action === "fetch") return { repoIds: ids, body: {} }
    const selected = new Set(ids)
    const confirmed = await new Promise<Confirmation[]>(resolve => {
      setReview({
        action,
        repos: repos.filter(repo => selected.has(repo.id)),
        finish: confirmations => {
          setReview(null)
          resolve(confirmations)
        },
      })
    })
    if (!confirmed.length) return null
    return {
      repoIds: confirmed.map(item => item.repoId),
      body: action === "push" ? { pushes: confirmed } : { pulls: confirmed },
    }
  }
  return [confirmSync, review && <SyncReview {...review} />] as const
}

type Preview = PushPreview | PullPreview
type Result = { items: Preview[] } | { error: string }

function SyncReview({ action, repos, finish }: Review) {
  const pull = action === "pull"
  const t = useT()
  const [result, setResult] = useState<Result | null>(null)
  useEffect(() => {
    if (result) return
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      try {
        const response = await fetch(`/api/${action}-preview`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ repoIds: repos.map(repo => repo.id) }), signal,
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const { items } = await response.json() as { items: Preview[] }
        if (!Array.isArray(items)) throw new Error("Invalid sync preview")
        if (!signal.aborted) setResult({ items })
      } catch (error) {
        if (!signal.aborted) setResult({ error: String(error) })
      }
    }
    void load()
    return () => controller.abort()
  }, [action, repos, result])

  const previews = new Map(result && "items" in result ? result.items.map(item => [item.repoId, item]) : [])
  const confirmations: Confirmation[] = []
  const rows = repos.map(repo => {
    const item = previews.get(repo.id)
    const localHead = pull && item && "localHead" in item ? item.localHead : null
    const ready = item && "revision" in item && item.revision && item.branch && item.head && item.remote && item.destination
      && (!pull || localHead) ? item : null
    if (ready) confirmations.push({ repoId: repo.id, revision: ready.revision })
    return (
      <div key={repo.id}>
        <strong><bdi>{repo.name}</bdi></strong>
        <div className="rr-hint" dir="ltr">{repo.path}</div>
        {ready ? (
          <div className="rr-sync-route" dir="ltr">
            <bdi>{pull ? `${ready.remote}/${ready.destination}` : ready.branch}</bdi>
            <span aria-hidden="true">→</span>
            <bdi className="rr-target-branch">{pull ? ready.branch : `${ready.remote}/${ready.destination}`}</bdi>
            <code>{pull && <span className="rr-hint">{t("detail.remote")} </span>}<bdi>{ready.head}</bdi></code>
            {localHead && (
              <code><span className="rr-hint">{t("git.current")} </span><bdi>{localHead}</bdi></code>
            )}
          </div>
        ) : <div className="rr-sync-skip">{t(pull ? "err.pullUnavailable" : "err.pushUnavailable")}</div>}
      </div>
    )
  })
  return (
    <Modal open centered rootClassName="rr-dialog" width={620} title={t(pull ? "pull.review" : "push.review")}
      onCancel={() => finish([])} cancelText={t("modal.cancel")} closable={{ "aria-label": t("common.close") }}
      okText={t(pull ? "pull.confirm" : "push.confirm", { n: confirmations.length })} okButtonProps={{ disabled: !confirmations.length }}
      onOk={() => { if (confirmations.length) finish(confirmations) }}>
      <div className="rr-form">
        {pull && <div className="rr-hint">{t("detail.pullTip")}</div>}
        {!result ? <StatePanel compact kind="loading" title={t("common.loading")} />
          : "error" in result ? <StatePanel compact kind="error" title={t("detail.readFail", { err: result.error })} />
          : <div className="rr-targets rr-sync-review">{rows}</div>}
        {result && confirmations.length < repos.length && (
          <Button className="rr-sync-retry" onClick={() => setResult(null)}>{t("common.retry")}</Button>
        )}
      </div>
    </Modal>
  )
}
