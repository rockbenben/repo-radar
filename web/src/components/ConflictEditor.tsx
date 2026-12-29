import { App, Button, Checkbox, Modal, Segmented } from "antd"
import { memo, useMemo, useState } from "react"
import { useT } from "../i18n"
import { composeResult, conflictBlocks, keepBoth, type Resolution } from "../lib/conflicts"
import type { ConflictFile } from "../types"
import { StatePanel } from "./StatePanel"
import { usePanelData } from "./usePanelData"
import "./ConflictEditor.css"

interface EditorProps {
  file: string
  repoId: string
  onClose: () => void
  onExternal: () => void
  onSaved: () => void
}

function errorKey(code: string) {
  if (code === "index.stale") return "conflict.stale"
  return ["conflict.unsupported", "index.markers", "conflict.savedOnly"].includes(code) ? code : "index.failed"
}

export function ConflictEditor(props: EditorProps) {
  const t = useT()
  const url = `/api/repos/${props.repoId}/conflict`
  const { result, retry } = usePanelData<ConflictFile | { error: string }>(`${url}?file=${encodeURIComponent(props.file)}`)
  if (result.status === "ready" && !("error" in result.data)) {
    return <Workbench data={result.data} url={url} {...props} />
  }
  const error = result.status === "ready" && "error" in result.data ? result.data.error : "index.failed"
  return (
    <Modal open centered rootClassName="rr-dialog" title={t("conflict.title")} footer={null} onCancel={props.onClose}>
      {result.status === "loading" ? <StatePanel kind="loading" title={t("common.loading")} /> :
        <StatePanel kind="error" title={t(errorKey(error))} detail={props.file}>
          <Button onClick={props.onExternal}>{t("card.editor")} ↗</Button>
          <Button onClick={retry}>{t("common.retry")}</Button>
        </StatePanel>}
    </Modal>
  )
}

function focusChunk(node: HTMLElement | null) {
  const parent = node?.parentElement
  if (node && parent) parent.scrollTop = Math.max(0, node.offsetTop - 48)
}

const Source = memo(function Source({ text, chunk, whole }: { text: string; chunk?: string; whole: boolean }) {
  const t = useT()
  const lines = text.replaceAll("\r\n", "\n")
  const selected = chunk?.replaceAll("\r\n", "\n")
  const at = selected ? lines.indexOf(selected) : -1
  if (!selected || at < 0 || (at && lines[at - 1] !== "\n") || lines.lastIndexOf(selected) !== at) {
    return <pre dir="ltr">{(whole ? text : chunk) || <em>{t("conflict.empty")}</em>}</pre>
  }
  const prefix = lines.slice(0, at)
  const suffix = lines.slice(at + selected.length)
  const before = whole ? prefix : prefix.split("\n").slice(-3).join("\n")
  const after = whole ? suffix : suffix.split("\n", 2).join("\n")
  return (
    <pre dir="ltr">{before}<mark ref={focusChunk}>{selected.replace(/\n$/, "")}</mark>{after}</pre>
  )
})

function Workbench({ data, file, url, onClose, onSaved }: EditorProps & { data: ConflictFile; url: string }) {
  const { modal, message } = App.useApp()
  const t = useT()
  const blocks = useMemo(() => conflictBlocks(data) ?? [], [data])
  const [cursor, setCursor] = useState(0)
  const [choices, setChoices] = useState<(Resolution | undefined)[]>([])
  const [whole, setWhole] = useState(false)
  const [preview, setPreview] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const block = blocks[cursor]
  const choice = choices[cursor]
  const done = (i: number) => !!choices[i] && choices[i]?.kind !== "draft"
  const remaining = block ? blocks.filter((_, i) => !done(i)).length : 0
  const { text: output, start, end } = useMemo(() => composeResult(data.working, blocks, choices, cursor),
    [blocks, choices, cursor, data.working])
  const status = remaining ? t("conflict.remaining", { n: remaining }) : t("conflict.resolved")
  const dirty = choices.some(Boolean)
  const close = () => {
    if (saving) return
    if (!dirty || error === "conflict.savedOnly") return onClose()
    modal.confirm({
      title: t("conflict.discard"), content: <bdi>{file}</bdi>, centered: true, className: "rr-confirm",
      focusable: { autoFocusButton: "cancel" }, okText: t("conflict.discardOk"),
      okButtonProps: { danger: true }, cancelText: t("modal.cancel"), onOk: onClose,
    })
  }
  const blocked = saving || error === "conflict.savedOnly" || error === "conflict.stale"
  const update = (next?: Resolution) => {
    if (blocked) return
    const copy = choices.slice()
    copy[cursor] = next
    setChoices(copy)
    setPreview(false)
    setError("")
  }
  const save = async () => {
    if (blocked || remaining) return
    setSaving(true)
    try {
      const response = await fetch(url, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ file, revision: data.revision, content: output }),
      })
      const { result, error: code } = await response.json()
      if (!response.ok || !result?.ok) {
        setError(errorKey(response.status === 409 ? "index.stale" : result?.message ?? code))
        return
      }
      message.success(t("conflict.saved"))
      onSaved()
    } catch {
      setError("index.failed")
    } finally {
      setSaving(false)
    }
  }
  const copyResult = async () => {
    try {
      await navigator.clipboard.writeText(output)
      message.success(t("worklog.copied"))
    } catch {
      message.error(t("msg.copyFail"))
    }
  }
  const currentText = choice?.text ?? block?.ours ?? data.working
  return (
    <Modal open centered rootClassName="rr-dialog rr-three" width="min(1230px, 96vw)"
      closable={!saving && { "aria-label": t("common.close") }} onCancel={close}
      title={<div className="rr-three-title"><strong>{t("conflict.title")}</strong><bdi dir="ltr">{file}</bdi></div>}
      footer={<>
        <span className="rr-hint">{t("conflict.saveHint")}</span>
        <Button disabled={saving} onClick={close}>{t("modal.cancel")}</Button>
        <Button type="primary" aria-label={t("conflict.save")} disabled={blocked || remaining > 0} loading={saving} onClick={save}>{t("conflict.save")}</Button>
      </>}>
      <div className="rr-three-tools">
        {block && <>
          <Button size="small" aria-label={t("conflict.prev")} disabled={!cursor} onClick={() => setCursor(cursor - 1)}>←</Button>
          <select aria-label={t("conflict.block")} value={cursor} onChange={e => setCursor(Number(e.target.value))}>
            {blocks.map((b, i) => <option key={b.start} value={i}>
              {done(i) ? "✓" : "○"} {t("conflict.block")} {i + 1}/{blocks.length} · L{b.line}
            </option>)}
          </select>
          <Button size="small" aria-label={t("conflict.next")} disabled={cursor === blocks.length - 1}
            onClick={() => setCursor(cursor + 1)}>→</Button>
          <progress aria-label={status} value={blocks.length - remaining} max={blocks.length} />
          <span role="status" className={remaining ? "pending" : "complete"}>{status}</span>
          <Checkbox checked={whole} onChange={e => setWhole(e.target.checked)}>{t("conflict.whole")}</Checkbox>
        </>}
      </div>
      <div className="rr-three-sources">
        {(["ours", "base", "theirs"] as const).map(side => {
          const full = !block || whole || block[side] === undefined
          const picked = choice?.kind === side || (side !== "base" && choice?.kind === "both")
          return (
            <div className={`rr-three-source ${side}${picked ? " picked" : ""}`} key={side}>
              <div><strong>{t(`conflict.${side}`)}</strong>{full && <small>{t("conflict.whole")}</small>}{picked && <b>✓</b>}</div>
              <Source key={`${cursor}-${full}`} text={data[side]} chunk={block?.[side]} whole={full} />
            </div>
          )
        })}
      </div>
      {block && <div className="rr-three-picks">
        <Button disabled={blocked} aria-pressed={choice?.kind === "ours"}
          onClick={() => update({ kind: "ours", text: block.ours })}>{t("conflict.keepOurs")}</Button>
        <Button disabled={blocked} aria-pressed={choice?.kind === "both"}
          onClick={() => update({ kind: "both", text: keepBoth(block) })}>{t("conflict.both")}</Button>
        <Button disabled={blocked} aria-pressed={choice?.kind === "theirs"}
          onClick={() => update({ kind: "theirs", text: block.theirs })}>{t("conflict.keepTheirs")}</Button>
      </div>}
      <div className="rr-three-result">
        <div className="rr-three-bar">
          <strong>{t("conflict.result")}</strong>
          <Segmented size="small" value={preview ? "preview" : "manual"}
            options={["manual", "preview"].map(value => ({ value, label: t(`conflict.${value}`) }))}
            onChange={value => setPreview(value === "preview")} />
          <div>
            {preview ? <Button size="small" onClick={copyResult}>{t("conflict.copy")}</Button> : <>
              <Button type="text" size="small" disabled={!choice || blocked} onClick={() => update()}>{t("conflict.reset")}</Button>
              {block && <Button size="small" type={choice?.kind === "draft" ? "primary" : "default"} disabled={blocked || done(cursor)}
                onClick={() => update({ kind: "manual", text: currentText })}>{t("conflict.apply")}</Button>}
            </>}
          </div>
        </div>
        {preview ? (
          <pre key={cursor} dir="ltr" className="rr-three-preview">{!output ? <em>{t("conflict.empty")}</em> : <>
            {output.slice(0, start)}<mark ref={focusChunk}>{output.slice(start, end)}</mark>{output.slice(end)}
          </>}</pre>
        ) :
          <textarea key={cursor} dir="ltr" spellCheck={false} aria-label={t("conflict.manual")} readOnly={blocked}
            value={currentText} onChange={e => update({ kind: "draft", text: e.target.value })} />}
      </div>
      {error && <div className="rr-three-error" role="alert">{t(error)}</div>}
    </Modal>
  )
}
