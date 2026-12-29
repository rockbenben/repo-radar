import { Button, Checkbox, Modal } from "antd"
import { type ReactNode, useState } from "react"
import { useT } from "../i18n"
import { DiffLines } from "./DiffLines"
import { StatePanel } from "./StatePanel"
import { usePanelData } from "./usePanelData"

export type MergeTarget = { source: string; target: string; head: string }
type Preview = { tip: string; tree?: string; diff?: string }

export function MergeDialog({ repoId, repoTarget, request, busy, onCancel, onMerge }: {
  repoId: string
  repoTarget: ReactNode
  request: MergeTarget
  busy: boolean
  onCancel: () => void
  onMerge: (options: { tip?: string; tree?: string }) => void
}) {
  const t = useT()
  const [auto, setAuto] = useState(false)
  const { result, retry } = usePanelData<Preview>(`/api/repos/${repoId}/merge-preview?${new URLSearchParams(request)}`)
  const preview = result.status === "ready" ? result.data : null
  const review = preview?.tip && preview.tree && typeof preview.diff === "string" ? preview : null
  const committing = !!review && auto
  return (
    <Modal open centered rootClassName="rr-dialog" width={review ? "min(920px, 96vw)" : 520}
      title={t("merge.title")} closable={busy ? false : { "aria-label": t("common.close") }}
      okText={t(committing ? "merge.auto" : "merge.action")} cancelText={t("modal.cancel")}
      confirmLoading={busy} okButtonProps={{ disabled: busy || result.status === "loading" }}
      cancelButtonProps={{ disabled: busy }} onCancel={() => { if (!busy) onCancel() }}
      onOk={() => onMerge({ tip: preview?.tip, tree: committing ? review.tree : undefined })}>
      <div className="rr-form">
        {repoTarget}
        <div dir="ltr" className="rr-merge-flow"><bdi>{request.source}</bdi> → <bdi>{request.target}</bdi></div>
        {result.status === "loading" && <StatePanel compact kind="loading" title={t("common.loading")} />}
        {result.status === "error" && (
          <StatePanel compact kind="error" title={t("detail.readFail", { err: result.error })}>
            <Button disabled={busy} onClick={retry}>{t("common.retry")}</Button>
          </StatePanel>
        )}
        {review && <>
          <DiffLines text={review.diff ?? ""} />
          <Checkbox checked={auto} onChange={event => setAuto(event.target.checked)} disabled={busy}>
            {t("merge.auto")}
          </Checkbox>
        </>}
        <div className="rr-hint">{committing
          ? <bdi dir="ltr">{`Merge branch '${request.source}' into ${request.target}`}</bdi>
          : t("merge.hint")}</div>
      </div>
    </Modal>
  )
}
