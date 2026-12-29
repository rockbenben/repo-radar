import { App, Button, Checkbox, Modal } from "antd"
import { useCallback, useEffect, useRef, useState } from "react"
import { useT } from "../i18n"
import { type ConflictDraft, deletes, type Entry, edited, loadConflict, locked, plan, ready, type Selection, type Side, saveDraft } from "../lib/conflictQueue"
import type { SideConflict } from "../types"
import { StatePanel } from "./StatePanel"
import { TextConflict } from "./TextConflict"
import "./ConflictEditor.css"

interface EditorProps {
  file: string
  files?: string[]
  selectAll?: boolean
  repoId: string
  onClose: () => void
  onExternal: () => void
  onSaved: (names: string[]) => void
}

function Versions({ data, side, blocked, onChoose }: {
  data: SideConflict
  side?: Side
  blocked: boolean
  onChoose: (side: Side) => void
}) {
  const t = useT()
  return (
    <div className="rr-versions">
      <h3>{t(data.kind === "binary" ? "conflict.binary" : "conflict.deleteConflict")}</h3>
      <p className="rr-hint">{t(data.kind === "binary" ? "conflict.binaryHint" : "conflict.choose")}</p>
      <div className="rr-version-grid">
        {(["ours", "theirs"] as const).map(key => {
          const version = data[key]
          const label = !version ? "conflict.deleteFile" : data.kind === "delete" ? "conflict.keepFile"
            : key === "ours" ? "conflict.keepOurs" : "conflict.keepTheirs"
          return (
            <div className={`rr-three-source ${key}${version ? "" : " removed"}${side === key ? " picked" : ""}`} key={key}>
              <div><strong>{t(`conflict.${key}`)}</strong>{side === key && <b>✓</b>}</div>
              <section>
                {version ? <>
                  <code title={version.oid}>{version.oid.slice(0, 12)} · {version.size.toLocaleString()} B</code>
                  {version.text !== undefined ? <pre dir="ltr">{version.text || t("conflict.empty")}</pre>
                    : <span className="rr-blob" aria-hidden="true">01<br />10</span>}
                </> : <strong>{t("conflict.deleted")}</strong>}
              </section>
              <Button danger={!version} disabled={blocked} aria-pressed={side === key} onClick={() => onChoose(key)}>{t(label)}</Button>
            </div>
          )
        })}
      </div>
      {data.base && <p className="rr-hint">{t("conflict.base")} · <code title={data.base.oid}>{data.base.oid.slice(0, 12)} · {data.base.size.toLocaleString()} B</code></p>}
    </div>
  )
}

type Operation = { kind: "read" | "write"; done: number; total: number }

export function ConflictEditor({ file, files = [file], selectAll, repoId, onClose, onExternal, onSaved }: EditorProps) {
  const t = useT()
  const { modal, message } = App.useApp()
  const url = `/api/repos/${repoId}/conflict`
  const [pending, setPending] = useState(files)
  const [active, setActive] = useState(file)
  const [entries, setEntries] = useState(new Map<string, Entry>())
  const [selected, setSelected] = useState<string[]>(selectAll ? files : [])
  const reading = useRef<AbortController | null>(null)
  useEffect(() => () => reading.current?.abort(), [])
  const [batch, setBatch] = useState(false)
  const [selection, setSelection] = useState<Selection>()
  const [operation, setOperation] = useState<Operation | null>(null)
  const nav = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const panel = nav.current
    const row = panel?.querySelector<HTMLElement>(".current")
    if (!panel || !row || !active) return
    const bounds = panel.getBoundingClientRect()
    const rect = row.getBoundingClientRect()
    if (rect.top < bounds.top || rect.bottom > bounds.bottom) panel.scrollTop += rect.top - bounds.top
  }, [active])
  const entry = entries.get(active)
  const draft = entry?.draft
  const busy = !!operation
  const blocked = busy || locked(entry)
  const deleting = !!draft && deletes(draft)
  const put = useCallback((name: string, next: Entry) => {
    setEntries(prev => new Map(prev).set(name, next))
  }, [])

  useEffect(() => {
    if (entry) return
    let cancelled = false
    loadConflict(url, active).then(next => { if (!cancelled) put(active, next) })
    return () => { cancelled = true }
  }, [url, active, entry, put])

  const close = () => {
    if (busy || batch) return
    const dirty = pending.filter(name => {
      const item = entries.get(name)
      return edited(item?.draft) && item?.error !== "conflict.savedOnly"
    })
    if (!dirty.length) return onClose()
    modal.confirm({
      title: t("conflict.discard"), content: <div className="rr-targets">{dirty.map(name => <div key={name}><bdi>{name}</bdi></div>)}</div>,
      centered: true, className: "rr-confirm", focusable: { autoFocusButton: "cancel" },
      okText: t("conflict.discardOk"), okButtonProps: { danger: true }, cancelText: t("modal.cancel"), onOk: onClose,
    })
  }

  const save = async (plans: ConflictDraft[], multiple: boolean) => {
    if (busy || !plans.length) return
    const success = new Set<string>()
    const failed: string[] = []
    for (const [i, item] of plans.entries()) {
      const name = item.data.file
      setOperation({ kind: "write", done: i, total: plans.length })
      const error = await saveDraft(url, item)
      if (!error) success.add(name)
      else {
        failed.push(name)
        put(name, { draft: item, error })
      }
    }
    setOperation(null)
    setBatch(false)
    const remaining = pending.filter(name => !success.has(name))
    setPending(remaining)
    setSelected(prev => prev.filter(name => !success.has(name)))
    setEntries(prev => {
      const next = new Map(prev)
      for (const name of success) next.delete(name)
      return next
    })
    if (multiple) {
      const text = t("conflict.batchDone", { ok: success.size, fail: failed.length })
      if (failed.length) message.warning(text)
      else message.success(t("conflict.savedCount", { n: success.size }))
    } else if (success.size) message.success(t("conflict.saved"))
    if (success.size) onSaved([...success])
    if (!remaining.length) onClose()
    else if (failed.length) setActive(failed[0])
    else if (success.has(active)) setActive(remaining[pending.indexOf(active)] ?? remaining[0])
  }

  const saveCurrent = () => {
    if (!draft || !ready(draft) || blocked) return
    if (!deleting) return void save([draft], false)
    modal.confirm({
      centered: true, className: "rr-confirm", title: t("conflict.deleteFile"),
      content: <div className="rr-form"><bdi>{active}</bdi><div className="rr-warning">{t("conflict.deleteHint")}</div></div>,
      okText: t("conflict.deleteFile"), okButtonProps: { danger: true }, cancelText: t("modal.cancel"),
      focusable: { autoFocusButton: "cancel" }, onOk: () => save([draft], false),
    })
  }

  const prepare = async () => {
    setSelection(undefined)
    setBatch(true)
    const controller = new AbortController()
    reading.current = controller
    const needed = selected.filter(name => !entries.has(name))
    for (const [i, name] of needed.entries()) {
      setOperation({ kind: "read", done: i, total: needed.length })
      const item = await loadConflict(url, name, controller.signal)
      if (controller.signal.aborted) return
      put(name, item)
    }
    reading.current = null
    setOperation(null)
  }

  const cancelBatch = () => {
    if (operation?.kind === "write") return
    reading.current?.abort()
    reading.current = null
    setOperation(null)
    setBatch(false)
  }
  const progress = operation && <div className="rr-form" role="status">
    <strong>{t(operation.kind === "read" ? "common.loading" : "conflict.batchSave")} {operation.done + 1}/{operation.total}</strong>
    <progress aria-label={t("conflict.batch")} value={operation.done} max={operation.total} />
  </div>
  function status(item?: Entry) {
    if (item?.error) return t("conflict.failed")
    if (item?.draft && "side" in item.draft && item.draft.side) return resultLabel(item.draft)
    if (edited(item?.draft)) return t(ready(item?.draft) ? "conflict.ready" : "conflict.draft")
    const data = item?.draft?.data
    if (data && "kind" in data) return t(data.kind === "delete" ? "conflict.deleteConflict" : "conflict.binary")
    return ""
  }
  const rows = batch ? selected.map(name => {
    const item = entries.get(name)
    const source = item?.draft
    const next = source && !locked(item) ? plan(source, selection) : undefined
    const error = locked(item) || !source ? item?.error : edited(source) && !ready(source) ? "conflict.draft"
      : "blocks" in source && !source.blocks.length && !edited(source) ? "conflict.noBlocks" : undefined
    return { name, next, error, prepared: edited(source) }
  }) : []
  const plans = rows.flatMap(row => row.next ? [row.next] : [])
  const removes = plans.some(deletes)
  const allowBoth = rows.every(row => row.prepared || row.error || "blocks" in (entries.get(row.name)?.draft ?? {}))
  const needsChoice = rows.some(row => !row.prepared && !row.error)
  function resultLabel(item: ConflictDraft) {
    if (deletes(item)) return t("conflict.deleteFile")
    if ("kind" in item.data && item.data.kind === "delete") return t("conflict.keepFile")
    if (!("blocks" in item)) return t(item.side === "ours" ? "conflict.keepOurs" : "conflict.keepTheirs")
    return t(selection === "both" ? "conflict.both" : selection === "ours" ? "conflict.keepOurs" : "conflict.keepTheirs")
  }

  return (
    <Modal open centered rootClassName={files.length > 1 ? "rr-dialog rr-three rr-multi" : "rr-dialog rr-three"} width={files.length > 1 ? "min(1420px, 97vw)" : "min(1230px, 96vw)"}
      closable={!busy && { "aria-label": t("common.close") }} onCancel={close}
      title={<div className="rr-three-title"><strong>{t("conflict.title")}</strong><bdi dir="ltr">{active}</bdi></div>}
      footer={<>
        <span className="rr-hint">{t(deleting ? "conflict.deleteHint" : "conflict.saveHint")}</span>
        <Button disabled={busy} onClick={close}>{t("modal.cancel")}</Button>
        <Button type="primary" danger={deleting} aria-label={t("conflict.save")} disabled={blocked || !ready(draft)}
          loading={busy && !batch} onClick={saveCurrent}>{t("conflict.save")}</Button>
      </>}>
      <div className={files.length > 1 ? "rr-conflict-layout" : ""}>
        {files.length > 1 && <aside className="rr-conflict-nav" aria-label={t("conflict.files")}>
          <div className="rr-conflict-nav-head">
            <strong>{t("conflict.files")} · {pending.length}</strong>
            <Checkbox checked={selected.length === pending.length} indeterminate={!!selected.length && selected.length < pending.length}
              disabled={busy} onChange={e => setSelected(e.target.checked ? pending : [])}>{t("conflict.selectAll")}</Checkbox>
          </div>
          <div ref={nav} className="rr-conflict-names">
            {pending.map(name => {
              const item = entries.get(name)
              const label = status(item)
              return (
                <div key={name} className={active === name ? "current" : ""}>
                  <Checkbox disabled={busy} aria-label={name} checked={selected.includes(name)}
                    onChange={e => setSelected(e.target.checked ? [...selected, name] : selected.filter(n => n !== name))} />
                  <button type="button" disabled={busy} aria-current={active === name || undefined} aria-label={name} onClick={() => setActive(name)}>
                    <bdi dir="ltr">{name}</bdi>
                    {label && <small className={item?.error || (item?.draft && deletes(item.draft)) ? "failed" : ""}>{label}</small>}
                  </button>
                </div>
              )
            })}
          </div>
          <Button disabled={busy || !selected.length || !entry} title={t("conflict.selected", { n: selected.length })} onClick={prepare}>
            {t("conflict.batch")}{selected.length ? ` (${selected.length})` : ""}
          </Button>
        </aside>}
        <div className="rr-conflict-pane">
          {!entry ? <StatePanel kind="loading" title={t("common.loading")} /> : !draft ?
            <StatePanel kind="error" title={t(entry.error ?? "index.failed")} detail={active}>
              <Button onClick={onExternal}>{t("card.editor")} ↗</Button>
              <Button disabled={busy} onClick={() => setEntries(prev => { const next = new Map(prev); next.delete(active); return next })}>{t("common.retry")}</Button>
            </StatePanel> : "blocks" in draft ?
              <TextConflict key={active} draft={draft} blocked={blocked}
                onChange={next => put(active, { draft: next, error: locked(entry) ? entry.error : undefined })} /> :
              <Versions data={draft.data} side={draft.side} blocked={blocked} onChoose={side => put(active, { draft: { ...draft, side } })} />}
          {draft && entry?.error && <div className="rr-three-error" role="alert">{t(entry.error)}</div>}
        </div>
      </div>
      {batch && <Modal open centered rootClassName="rr-dialog rr-conflict-batch" width={590}
        title={t("conflict.review", { n: selected.length })} closable={operation?.kind !== "write"} onCancel={cancelBatch}
        cancelText={t("modal.cancel")} cancelButtonProps={{ disabled: operation?.kind === "write" }} okText={`${t("conflict.batchSave")} (${plans.length})`}
        okButtonProps={{ danger: removes, disabled: busy || !plans.length || (needsChoice && !selection) }}
        onOk={() => save(plans, true)}>
        {operation ? progress : <div className="rr-form">
          {needsChoice && <>
            <div>{t("conflict.batchHint")}</div>
            <fieldset className="rr-three-picks" aria-label={t("conflict.applyBatch")}>
              {(["ours", "theirs", "both"] as const).map(key => (key !== "both" || allowBoth) &&
                <Button key={key} aria-pressed={selection === key} onClick={() => setSelection(key)}>
                  {t(key === "ours" ? "conflict.keepOurs" : key === "theirs" ? "conflict.keepTheirs" : "conflict.both")}
                </Button>)}
            </fieldset>
          </>}
          {rows.some(row => row.prepared) && <div className="rr-hint">{t("conflict.skipDraft")}</div>}
          <div className="rr-targets">
            {rows.map(({ name, next, error, prepared }) => (
              <div key={name} className="rr-plan-line">
                <bdi dir="ltr">{name}</bdi>
                <strong className={error || (next && deletes(next)) ? "failed" : ""}>
                  {error ? `${t("conflict.skipped")} · ${t(error)}` : !next ? t("conflict.choose") : prepared && "blocks" in next ? t("conflict.ready") : resultLabel(next)}
                </strong>
              </div>
            ))}
          </div>
          {removes && <div className="rr-warning">{t("conflict.deleteHint")}</div>}
        </div>}
      </Modal>}
    </Modal>
  )
}
