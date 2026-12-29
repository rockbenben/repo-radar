import { App, Button, Input, Modal } from "antd"
import { type ReactNode, useState } from "react"
import { useT } from "../i18n"
import { remoteWeb } from "../lib/meta"
import type { RemoteInfo, RepoStatus } from "../types"
import { StatePanel } from "./StatePanel"
import "./RemotePanel.css"

type Form = { action: "add" | "edit" | "remove"; name: string; url: string; expectedUrl?: string }

function publicUrl(url: string) {
  if (/^(?:git@[^:]+:|ssh:\/\/git@)[^@?#\s]+$/i.test(url)) return url
  return /[@?#]/.test(url) ? null : url
}

export function RemotePanel({ repo, busy, onLog, onUpdated, children }: {
  repo: RepoStatus
  busy: boolean
  onLog: (ok: boolean, text: string) => void
  onUpdated: (repo: RepoStatus) => void
  children: ReactNode
}) {
  const { message } = App.useApp()
  const t = useT()
  const [form, setForm] = useState<Form | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const start = (action: Form["action"], remote?: RemoteInfo) => {
    setError("")
    setForm({ action, name: remote?.name ?? (repo.remotes.length ? "" : "origin"),
      url: remote ? publicUrl(remote.url) ?? "" : "", expectedUrl: remote?.url })
  }
  const removing = form?.action === "remove"
  const duplicate = form?.action === "add" && repo.remotes.some(r => r.name === form.name.trim())
  const disabled = busy || saving || !form?.name.trim() || duplicate || (!removing && (!form.url.trim() || form.url.trim() === form.expectedUrl))
  const title = removing ? `${t("common.remove")} · ${form.name}` : t(form?.action === "add" ? "remote.add" : "remote.edit")
  const save = async () => {
    if (disabled || !form) return
    setSaving(true)
    setError("")
    const name = form.name.trim()
    const logLabel = removing ? title : `${title} · ${name}`
    try {
      const response = await fetch(`/api/repos/${repo.id}/remote`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...form, name, url: removing ? undefined : form.url.trim() }),
      })
      const { result, repo: updated, error: code } = await response.json()
      if (updated?.id === repo.id) onUpdated(updated)
      if (!response.ok || !result?.ok) {
        const key = code ?? result?.message
        setError(["remote.invalid", "remote.stale", "remote.complex"].includes(key) ? key : "remote.failed")
        onLog(false, [repo.name, logLabel, t("log.failure")].join(" · "))
        return
      }
      setForm(null)
      message.success(`${name} · ${t("log.success")}`)
      onLog(true, [repo.name, logLabel].join(" · "))
    } catch {
      setError("remote.failed")
      onLog(false, [repo.name, logLabel, t("log.failure")].join(" · "))
    } finally {
      setSaving(false)
    }
  }
  return (
    <section className="rr-remotes">
      <div className="rr-d-section-head">
        <h3>{t("detail.remote")}</h3>
        <Button size="small" disabled={busy || saving} onClick={() => start("add")}>＋ {t("remote.add")}</Button>
      </div>
      {repo.remotes.length === 0 ? <div className="rr-hint">{t("healthMsg.noRemote")}</div> : <>
        {children}
        <div className="rr-remote-list">
          {repo.remotes.map(remote => {
            const { name, url } = remote
            const link = remoteWeb([remote])
            const visible = publicUrl(url)
            const label = visible ?? link?.host ?? "••••"
            return (
              <div className="rr-remote-row" key={name}>
                <div className="rr-endpoint" dir="ltr">
                  <strong>{name}</strong>
                  {link ? <a title={label} href={link.url} rel="noreferrer" target="_blank">{label} ↗</a> : <span title={label}>{label}</span>}
                </div>
                <div className="rr-remote-actions">
                  {visible && <Button size="small" type="text" aria-label={`${t("card.copy")} ${name} URL`}
                    onClick={async () => {
                      try { await navigator.clipboard.writeText(visible); message.success(t("worklog.copied")) }
                      catch { message.error(t("msg.copyFail")) }
                    }}>{t("card.copy")}</Button>}
                  <Button size="small" type="link" disabled={busy} aria-label={`${t("remote.edit")} ${name}`} onClick={() => start("edit", remote)}>{t("remote.edit")}</Button>
                  <Button size="small" type="text" danger disabled={busy} aria-label={`${t("common.remove")} ${name}`} onClick={() => start("remove", remote)}>{t("common.remove")}</Button>
                </div>
              </div>
            )
          })}
        </div>
      </>}
      {form && <Modal open centered rootClassName="rr-dialog" title={title} closable={!saving}
        onCancel={() => { if (!saving) setForm(null) }} onOk={save} confirmLoading={saving}
        cancelText={t("modal.cancel")} cancelButtonProps={{ disabled: saving }}
        okText={t(removing ? "common.remove" : "modal.save")} okButtonProps={{ danger: removing, disabled }}>
        <div className="rr-form">
          <div className="rr-target"><strong>{repo.name}</strong><span className="rr-hint" dir="ltr">{repo.path}</span></div>
          {removing ? <>
            <bdi className="mono">{form.url || "••••"}</bdi>
            <div className="rr-warning">{t("remote.removeHint")}</div>
          </> : <>
            <label className="rr-field" htmlFor="rr-remote-name">{t("new.nameLabel")}
              <Input id="rr-remote-name" dir="ltr" disabled={saving || form.action !== "add"} value={form.name}
                status={duplicate ? "error" : undefined} maxLength={64} placeholder="origin"
                onChange={e => { setError(""); setForm({ ...form, name: e.target.value }) }} />
            </label>
            <label className="rr-field" htmlFor="rr-remote-url">{t("clone.urlLabel")}
              <Input id="rr-remote-url" dir="ltr" disabled={saving} value={form.url} autoComplete="off"
                placeholder="https://github.com/owner/repo.git" onPressEnter={save}
                onChange={e => { setError(""); setForm({ ...form, url: e.target.value }) }} />
              <span className="rr-hint">HTTPS · SSH · git@github.com:owner/repo.git</span>
            </label>
          </>}
          {(duplicate || error) && <StatePanel compact kind="error" title={t(duplicate ? "remote.invalid" : error)} />}
        </div>
      </Modal>}
    </section>
  )
}
