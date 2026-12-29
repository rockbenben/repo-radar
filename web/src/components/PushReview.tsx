import { Button, Modal } from "antd"
import { useEffect, useState } from "react"
import { useT } from "../i18n"
import type { PushPreview, RepoStatus } from "../types"
import { StatePanel } from "./StatePanel"
import "./PushReview.css"

type Confirmation = { repoId: string; revision: string }
type Review = {
  repos: RepoStatus[]
  finish: (pushes: Confirmation[]) => void
}

export function usePushReview(repos: RepoStatus[]) {
  const [review, setReview] = useState<Review | null>(null)
  function confirmPush(ids: string[]) {
    const selected = new Set(ids)
    return new Promise<Confirmation[]>(resolve => {
      setReview({
        repos: repos.filter(repo => selected.has(repo.id)),
        finish: pushes => {
          setReview(null)
          resolve(pushes)
        },
      })
    })
  }
  return [confirmPush, review && <PushReview {...review} />] as const
}

type Result = { items: PushPreview[] } | { error: string }

function PushReview({ repos, finish }: Review) {
  const t = useT()
  const [result, setResult] = useState<Result | null>(null)
  useEffect(() => {
    if (result) return
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      try {
        const response = await fetch("/api/push-preview", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ repoIds: repos.map(repo => repo.id) }), signal,
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const { items } = await response.json() as { items: PushPreview[] }
        if (!Array.isArray(items)) throw new Error("Invalid push preview")
        if (!signal.aborted) setResult({ items })
      } catch (error) {
        if (!signal.aborted) setResult({ error: String(error) })
      }
    }
    void load()
    return () => controller.abort()
  }, [repos, result])

  const previews = new Map(result && "items" in result ? result.items.map(item => [item.repoId, item]) : [])
  const pushes: Confirmation[] = []
  const rows = repos.map(repo => {
    const item = previews.get(repo.id)
    const ready = item && "revision" in item && item.revision && item.branch && item.head && item.remote && item.destination ? item : null
    if (ready) pushes.push({ repoId: repo.id, revision: ready.revision })
    return (
      <div key={repo.id}>
        <strong><bdi>{repo.name}</bdi></strong>
        <div className="rr-hint" dir="ltr">{repo.path}</div>
        {ready ? (
          <div className="rr-push-route" dir="ltr">
            <bdi>{ready.branch}</bdi>
            <span aria-hidden="true">→</span>
            <bdi className="rr-target-branch">{ready.remote}/{ready.destination}</bdi>
            <code>{ready.head}</code>
          </div>
        ) : <div className="rr-push-skip">{t("err.pushUnavailable")}</div>}
      </div>
    )
  })
  return (
    <Modal open centered rootClassName="rr-dialog" width={620} title={t("push.review")}
      onCancel={() => finish([])} cancelText={t("modal.cancel")} closable={{ "aria-label": t("common.close") }}
      okText={t("push.confirm", { n: pushes.length })} okButtonProps={{ disabled: !pushes.length }}
      onOk={() => { if (pushes.length) finish(pushes) }}>
      <div className="rr-form">
        {!result ? <StatePanel compact kind="loading" title={t("common.loading")} />
          : "error" in result ? <StatePanel compact kind="error" title={t("detail.readFail", { err: result.error })} />
          : <div className="rr-targets rr-push-review">{rows}</div>}
        {result && pushes.length < repos.length && (
          <Button className="rr-push-retry" onClick={() => setResult(null)}>{t("common.retry")}</Button>
        )}
      </div>
    </Modal>
  )
}
