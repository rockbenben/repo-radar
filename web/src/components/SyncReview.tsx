import { Button, Modal } from "antd"
import { useEffect, useRef, useState } from "react"
import { useT } from "../i18n"
import type { FetchPreview, PullPreview, PushPreview, RepoStatus } from "../types"
import { StatePanel } from "./StatePanel"
import "./SyncReview.css"

type Confirmation = { repoId: string; revision: string }
type Review = {
  id: number
  action: "fetch" | "pull" | "push"
  repos: RepoStatus[]
  finish: (confirmations: Confirmation[]) => void
}

export function useSyncReview(repos: RepoStatus[]) {
  const [review, setReview] = useState<Review | null>(null)
  const active = useRef<Review | null>(null)
  const nextId = useRef(0)
  async function confirmSync(action: Review["action"], ids: string[]) {
    if (active.current) return null
    const selected = new Set(ids)
    const confirmed = await new Promise<Confirmation[]>(resolve => {
      const current: Review = {
        id: ++nextId.current,
        action,
        repos: repos.filter(repo => selected.has(repo.id)),
        finish: confirmations => {
          if (active.current === current) active.current = null
          setReview(prev => prev === current ? null : prev)
          resolve(confirmations)
        },
      }
      active.current = current
      setReview(current)
    })
    if (!confirmed.length) return null
    return {
      repoIds: confirmed.map(item => item.repoId),
      body: action === "fetch" ? { fetches: confirmed } : action === "push" ? { pushes: confirmed } : { pulls: confirmed },
    }
  }
  return [confirmSync, review && <SyncReview key={review.id} {...review} />] as const
}

type Preview = FetchPreview | PushPreview | PullPreview
type Result = { items: Preview[] } | { error: string }

function reviewedTarget(action: Review["action"], item?: Preview): Extract<Preview, Confirmation> | null {
  if (!item || !("revision" in item) || !item.revision || !item.remote) return null
  if ("refs" in item) {
    return action === "fetch" && Array.isArray(item.refs) && item.refs.length &&
      item.refs.every(ref => ref?.source && ref.tracking && ref.head) ? item : null
  }
  if (action === "fetch" || !item.branch || !item.destination || !item.head) return null
  return action === "pull" && !("localHead" in item && item.localHead) ? null : item
}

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
    const ready = reviewedTarget(action, previews.get(repo.id))
    if (ready) confirmations.push({ repoId: repo.id, revision: ready.revision })
    return (
      <div key={repo.id}>
        <strong><bdi>{repo.name}</bdi></strong>
        <div className="rr-hint" dir="ltr">{repo.path}</div>
        {!ready ? <div className="rr-sync-skip">{t(`err.${action}Unavailable`)}</div> : "refs" in ready ? (
          <>
            <div className="rr-sync-remote">{t("detail.remote")} <bdi>{ready.remote}</bdi></div>
            {ready.refs.map(ref => (
              <div className="rr-sync-route" dir="ltr" key={ref.tracking}>
                <bdi>{ref.source}</bdi>
                <span aria-hidden="true">→</span>
                <bdi className="rr-target-branch">{ref.tracking}</bdi>
                <code><bdi>{ref.head}</bdi></code>
              </div>
            ))}
          </>
        ) : (
          <div className="rr-sync-route" dir="ltr">
            <bdi>{pull ? `${ready.remote}/${ready.destination}` : ready.branch}</bdi>
            <span aria-hidden="true">→</span>
            <bdi className="rr-target-branch">{pull ? ready.branch : `${ready.remote}/${ready.destination}`}</bdi>
            <code>{pull && <span className="rr-hint">{t("detail.remote")} </span>}<bdi>{ready.head}</bdi></code>
            {pull && "localHead" in ready && (
              <code><span className="rr-hint">{t("git.current")} </span><bdi>{ready.localHead}</bdi></code>
            )}
          </div>
        )}
      </div>
    )
  })
  return (
    <Modal open centered rootClassName="rr-dialog" width={620} title={t(`${action}.review`)}
      onCancel={() => finish([])} cancelText={t("modal.cancel")} closable={{ "aria-label": t("common.close") }}
      okText={t(`${action}.confirm`, { n: confirmations.length })} okButtonProps={{ disabled: !confirmations.length }}
      onOk={() => { if (confirmations.length) finish(confirmations) }}>
      <div className="rr-form">
        {action !== "push" && <div className="rr-hint">{t(`detail.${action}Tip`)}</div>}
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
