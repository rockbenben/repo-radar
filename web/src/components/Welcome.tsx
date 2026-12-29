import { Button, Input } from "antd"
import { useState } from "react"
import { useT } from "../i18n"
import { loadScanConfig } from "../lib/scanConfig"

export function Welcome({ pickDirectory, onSaved, onSettings }: {
  pickDirectory?: () => Promise<string | null>
  onSaved: () => void
  onSettings: () => void
}) {
  const t = useT()
  const [path, setPath] = useState("")
  const [busy, setBusy] = useState<"pick" | "save" | null>(null)
  const [error, setError] = useState("")

  async function pick() {
    if (busy || !pickDirectory) return
    setBusy("pick")
    setError("")
    try {
      const folder = await pickDirectory()
      if (folder) setPath(folder)
    } catch {
      setError(t("roots.pickFail"))
    } finally {
      setBusy(null)
    }
  }

  async function save() {
    const folder = path.trim()
    if (busy || !folder) return
    setBusy("save")
    setError("")
    try {
      const config = await loadScanConfig(fetch)
      if (config.status === "error") {
        setError(t("roots.loadFailed"))
        return
      }
      if (!config.roots.includes(folder)) {
        const response = await fetch("/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ roots: [...config.roots, folder] }),
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
      }
      onSaved()
    } catch (err) {
      setError(`${t("msg.saveFail")} · ${String(err)}`)
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="rr-welcome">
      <div className="rr-welcome-art" aria-hidden="true">
        <svg viewBox="0 0 300 300" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          {[54, 91, 127].map(r => <circle key={r} cx="150" cy="150" r={r} opacity=".18" />)}
          <path d="M150 150V23a127 127 0 0 1 110 64Z" fill="currentColor" stroke="none" opacity=".09"/>
          <path d="M150 150 260 87M150 150 69 98M150 150 200 226" strokeDasharray="4 5" opacity=".55"/>
          {[[69,98],[229,104],[200,226]].map(([cx,cy]) => <g key={cx}>
            <circle cx={cx} cy={cy} r="14" fill="currentColor" stroke="none" opacity=".14"/>
            <circle cx={cx} cy={cy} r="6" fill="currentColor" stroke="var(--panel)" />
          </g>)}
          <path d="M112 132q0-6 6-6h21l9 9h34q6 0 6 6v34q0 6-6 6h-64q-6 0-6-6Z" strokeWidth="3" fill="var(--panel)"/>
          <path d="M113 143h74v32q0 5-5 5h-64q-5 0-5-5Z" fill="currentColor" />
          <path d="M141 162h18m-9-9v18" stroke="var(--panel)" strokeWidth="3" strokeLinecap="round" />
        </svg>
      </div>
      <form onSubmit={e => { e.preventDefault(); void save() }}>
        <h1>{t("empty.welcomeTitle")}</h1>
        <p>{t("empty.welcomeHint")}</p>
        <label htmlFor="first-root">{t("roots.title")}</label>
        <div className="rr-project-parent">
          <Input id="first-root" size="large" dir="ltr" spellCheck={false} disabled={!!busy} value={path}
            placeholder={t("roots.placeholder")} onChange={e => { setPath(e.target.value); setError("") }} />
          {pickDirectory && <Button size="large" type={path.trim() ? "default" : "primary"} disabled={!!busy} loading={busy === "pick"} onClick={pick}>{t("roots.pick")}</Button>}
        </div>
        <div className="rr-hint">{t("roots.depthHint")}</div>
        {error && <div role="alert" className="rr-warning">{error}</div>}
        <div className="rr-state-actions">
          <Button type="primary" htmlType="submit" loading={busy === "save"} disabled={!!busy || !path.trim()}>{t("roots.saveScan")}</Button>
          <Button type="text" disabled={!!busy} onClick={onSettings}>{t("scan.title")}</Button>
        </div>
      </form>
    </section>
  )
}
