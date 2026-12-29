import { Checkbox, Segmented } from "antd"
import { useMemo, useState } from "react"
import { useT } from "../i18n"
import { type DiffLine, parseDiff, type SplitRow, splitLines } from "../lib/diff"
import { StatePanel } from "./StatePanel"

const symbols = { added: "A", deleted: "D", renamed: "R", modified: "M", binary: "B" }

function Code({ line, side }: { line?: DiffLine; side?: "left" | "right" }) {
  if (!line) return <div className="rr-code blank" />
  if (line.kind === "header") return <div className="rr-code header">{line.text}</div>
  return (
    <div className={`rr-code ${line.kind}`}>
      {side !== "right" && <span aria-hidden="true" data-n={line.old} />}
      {side !== "left" && <span aria-hidden="true" data-n={line.next} />}
      <code>{line.text || " "}</code>
    </div>
  )
}

function Patch({ lines, split }: { lines: DiffLine[]; split: boolean }) {
  const rows = useMemo<SplitRow[]>(() => {
    const body = lines.filter(line => line.kind !== "header" || !/^(diff --git |index |--- |\+\+\+ |… \(diff 已截断\))/.test(line.text))
    const shown = body.length ? body : lines
    return split ? splitLines(shown) : shown.map(header => ({ header }))
  }, [lines, split])
  return (
    <div className="rr-diff-lines">
      {rows.map(({ header, left, right }, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: diff 行没有独立状态，重复行按位置区分。
        <div className={header ? undefined : "rr-code-pair"} key={i}>
          {header ? <Code line={header} /> : <><Code line={left} side="left" /><Code line={right} side="right" /></>}
        </div>
      ))}
    </div>
  )
}

export function DiffLines({ text, untracked: loose = [] }: { text: string; untracked?: string[] }) {
  const t = useT()
  const files = useMemo(() => parseDiff(text), [text])
  const shown = new Set(files.map(file => file.path))
  const untracked = loose.filter(name => !shown.has(name))
  const [index, setIndex] = useState(0)
  const [split, setSplit] = useState(false)
  const [wrap, setWrap] = useState(true)
  const total = files.length + untracked.length
  const current = index < total ? index : 0
  const file = files[current]
  const path = file ? file.path : untracked[current - files.length]
  if (!total) return <StatePanel compact kind="empty" title={t("detail.diffEmpty")} />
  if (files.length === 1 && !file?.path && !untracked.length) {
    return <div className="rr-diff" dir="ltr"><Patch lines={files[0].lines} split={false} /></div>
  }
  return (
    <div className="rr-changes">
      <div className="rr-diff-bar">
        <strong>{t("git.files")} · {total}</strong>
        <span className="rr-delta" dir="ltr">
          <span>+{files.reduce((n, f) => n + f.added, 0)}</span>
          <span>−{files.reduce((n, f) => n + f.removed, 0)}</span>
        </span>
        <Segmented size="small" aria-label="Diff" value={split ? "split" : "unified"}
          options={[{ label: t("git.unified"), value: "unified" }, { label: t("git.split"), value: "split" }]}
          disabled={!file} onChange={v => setSplit(v === "split")} />
        <Checkbox disabled={!file} checked={wrap} onChange={e => setWrap(e.target.checked)}>{t("git.wrap")}</Checkbox>
      </div>
      {text.endsWith("… (diff 已截断)") && <div className="rr-truncated" role="status">{t("git.truncated")}</div>}
      <div className="rr-file-layout">
        <div className="rr-file-list">
          {files.map((f, i) => (
            <button type="button" key={`${f.status}:${f.path}`} aria-pressed={current === i} onClick={() => setIndex(i)}>
              <span className={f.status}>{symbols[f.status]}</span>
              <bdi dir="ltr">{f.path || "Diff"}</bdi>
              <span className="rr-delta" dir="ltr"><span>+{f.added}</span><span>−{f.removed}</span></span>
            </button>
          ))}
          {untracked.length > 0 && <strong>{t("git.untracked")} · {untracked.length}</strong>}
          {untracked.map((name, i) => (
            <button type="button" key={`?:${name}`} aria-pressed={current === files.length + i} onClick={() => setIndex(files.length + i)}>
              <span>?</span><bdi dir="ltr">{name}</bdi>
            </button>
          ))}
        </div>
        <div className="rr-file-body">
          <div className="rr-file-path" dir="ltr">{path}</div>
          {file ? (
            <div key={current} className={`rr-diff${wrap ? " wrap" : ""}`} dir="ltr">
              <Patch lines={file.lines} split={split} />
            </div>
          ) : <StatePanel compact kind="empty" title={t("git.untracked")} detail={t("detail.untrackedHint")} />}
        </div>
      </div>
    </div>
  )
}
