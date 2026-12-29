import { App, Button, Input, Modal } from "antd"
import { useState } from "react"
import { useT } from "../i18n"
import type { RepoStatus } from "../types"

type Sync = "fetch" | "pull" | "push"
type Plan = { action: Sync | "tag" | "command"; targets: RepoStatus[]; filtered: boolean }

export function BatchTools({ repos, visible, selected, filterAction, onClear, onTag, onSync, onLog }: {
  repos: RepoStatus[]
  visible: RepoStatus[]
  selected: Set<string>
  filterAction?: Sync
  onClear: () => void
  onTag: (id: string, patch: { tags: string[] }) => Promise<boolean>
  onSync: (action: Sync, ids: string[]) => Promise<boolean>
  onLog: (ok: boolean, text: string) => void
}) {
  const t = useT()
  const { message } = App.useApp()
  const [plan, setPlan] = useState<Plan | null>(null)
  const [command, setCommand] = useState("")
  const [tag, setTag] = useState("")
  const [busy, setBusy] = useState<"submit" | "preview" | null>(null)
  const hidden = selected.size - visible.filter((r) => selected.has(r.id)).length
  const action = plan?.action
  const title = action === "tag" ? t("batch.addTag") : action === "command" ? t("batch.command")
    : action ? t("annun.batch", { action: t(`action.${action}`) }) : ""
  const tooLong = command.trim().length > 500
  const ready = action === "tag" ? tag.trim() : action === "command" ? !tooLong && command.trim() : true

  function review(action: Plan["action"], filtered = false) {
    const targets = filtered ? visible : repos.filter((repo) => selected.has(repo.id))
    if (!targets.length) return
    if (action === "push" || action === "pull") {
      void onSync(action, targets.map(repo => repo.id))
      return
    }
    setPlan({ action, targets, filtered })
  }

  async function submit(dryRun = false) {
    if (!plan || busy || !ready) return
    const { action, targets } = plan
    const repoIds = targets.map((repo) => repo.id)
    setBusy(dryRun ? "preview" : "submit")
    try {
      if (action === "command") {
        const cmd = command.trim()
        const response = await fetch("/api/exec", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ command: cmd, repoIds, dryRun }),
        })
        if (!response.ok) throw new Error()
        onLog(true, t("msg.execLog", { mode: dryRun ? t("msg.execDry") : t("msg.execRun"), n: targets.length, cmd }))
      } else if (action === "tag") {
        const value = tag.trim()
        const current = new Map(repos.map((repo) => [repo.id, repo]))
        const results = await Promise.all(targets.map(async ({ id }) => {
          const repo = current.get(id)
          return repo && (repo.tags.includes(value) || await onTag(id, { tags: [...repo.tags, value] }))
        }))
        const failed = targets.filter((_, i) => !results[i])
        if (failed.length) {
          const done = t("batch.done", { action: title, ok: targets.length - failed.length })
          message.error(`${done}${t("batch.doneFail", { n: failed.length, names: failed.map((r) => r.name).join(", ") })}`)
          setPlan({ ...plan, targets: failed })
          return
        }
        message.success(t("batch.done", { action: title, ok: targets.length }))
        setTag("")
      } else if (!await onSync(action, repoIds)) {
        return
      }
      setPlan(null)
    } catch {
      message.error(t("msg.execFail"))
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      <div className="rr-batch-tools">
        {selected.size > 0 && (
          <>
            <div className="rr-batch-summary">
              <strong>{t("annun.selected", { n: selected.size })}</strong>
              {hidden > 0 && <span>{t("batch.hidden", { n: hidden })}</span>}
              <Button type="text" onClick={onClear}>{t("annun.clear")}</Button>
            </div>
            <div className="rr-batch-actions">
              {(["fetch", "pull", "push"] as const).map((a) => (
                <Button key={a} onClick={() => review(a)} title={t(`detail.${a}Tip`)}>{t(`action.${a}`)}</Button>
              ))}
              <Button onClick={() => review("tag")}>{t("batch.addTag")}</Button>
              <Button onClick={() => review("command")}><span aria-hidden="true" className="mono">&gt;_</span>{t("batch.command")}</Button>
            </div>
          </>
        )}
        {filterAction && visible.length > 0 && (
          <div className="rr-batch-filter">
            <span>{t("batch.filtered")}</span>
            <Button onClick={() => review(filterAction, true)}>
              {t("annun.batchAll", { op: t(`action.${filterAction}`), n: visible.length })}
            </Button>
          </div>
        )}
      </div>
      {plan && (
        <Modal
          open centered rootClassName="rr-dialog" width={580} title={title}
          closable={busy ? false : { "aria-label": t("common.close") }}
          onCancel={() => { if (!busy) setPlan(null) }}
          cancelText={t("modal.cancel")} cancelButtonProps={{ disabled: !!busy }}
          onOk={() => submit()} okText={action === "command" ? t("annun.run") : title}
          okButtonProps={{ disabled: !ready || !!busy }} confirmLoading={busy === "submit"}
          footer={(_, { OkBtn, CancelBtn }) => (
            <>
              <CancelBtn />
              {action === "command" && (
                <Button loading={busy === "preview"} disabled={!ready || !!busy} title={t("annun.dryRunTip")} onClick={() => submit(true)}>
                  {t("annun.dryRun")}
                </Button>
              )}
              <OkBtn />
            </>
          )}
        >
          <div className="rr-form">
            {action === "command" ? (
              <div className="rr-field">
                <label htmlFor="rr-command">{t("annun.execTip")}</label>
                <Input id="rr-command" autoFocus dir="ltr" className="mono" value={command} disabled={!!busy}
                  placeholder={t("annun.execPlaceholder")} onChange={(e) => setCommand(e.target.value)}
                  status={tooLong ? "error" : undefined} onPressEnter={() => submit(true)} />
                <span className="rr-hint">Enter · {t("annun.dryRunTip")}</span>
                {tooLong && <span className="rr-warning" role="alert">{command.trim().length} / 500</span>}
              </div>
            ) : action === "tag" ? (
              <Input autoFocus aria-label={title} value={tag} disabled={!!busy} placeholder={t("annun.tagPlaceholder")}
                onChange={(e) => setTag(e.target.value)} onPressEnter={() => submit()} />
            ) : <div className="rr-target">{t(`detail.${action}Tip`)}</div>}
            <div className="rr-field">
              <strong>{plan.filtered ? `${t("batch.filtered")} · ${plan.targets.length}` : t("annun.selected", { n: plan.targets.length })}</strong>
              <div className="rr-targets">
                {plan.targets.map((repo) => (
                  <div key={repo.id}>
                    <strong><bdi>{repo.name}</bdi></strong>
                    {repo.branch && <bdi className="rr-target-branch">{repo.branch}</bdi>}
                    <div className="rr-hint" dir="ltr">{repo.path}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </Modal>
      )}
    </>
  )
}
