import { Button, Modal } from "antd"
import { useEffect, useMemo, useRef, useState } from "react"
import { useT } from "../i18n"
import { repoSeverity, severityClass } from "../lib/filter"
import { remoteWeb } from "../lib/meta"
import type { RepoStatus } from "../types"
import { PaletteHints } from "./ShortcutHelp"
import { StatePanel } from "./StatePanel"

export function CommandPalette({
  open,
  repos,
  onClose,
  onOpen,
  onCopyPath,
}: {
  open: boolean
  repos: RepoStatus[]
  onClose: () => void
  onOpen: (id: string, target: "editor" | "terminal" | "explorer") => void
  onCopyPath: (path: string) => void
}) {
  const t = useT()
  const [query, setQuery] = useState("")
  const [sel, setSel] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (open) {
      setQuery("")
      setSel(0)
      if (listRef.current) listRef.current.scrollTop = 0
      const t = setTimeout(() => inputRef.current?.focus(), 60)
      return () => clearTimeout(t)
    }
  }, [open])

  const results = useMemo(() => {
    const q = query.trim().toLowerCase()
    const match = (r: RepoStatus) =>
      q === "" ||
      r.name.toLowerCase().includes(q) ||
      (r.displayName ?? "").toLowerCase().includes(q) ||
      (r.description ?? "").toLowerCase().includes(q) ||
      r.path.toLowerCase().includes(q) ||
      r.tags.some((t) => t.toLowerCase().includes(q))
    return repos.filter(match).slice(0, 8)
  }, [repos, query])

  const selectedIndex = Math.min(sel, results.length - 1)

  const selected = results[selectedIndex]
  const remote = selected && remoteWeb(selected.remotes)
  const launch = (repo: RepoStatus, target: "editor" | "terminal" | "explorer") => {
    onOpen(repo.id, target)
    onClose()
  }

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      closable={{ "aria-label": t("common.close") }}
      width={680}
      centered
      title={t("palette.title")}
      classNames={{ container: "rr-palette-container", body: "rr-palette-body" }}
    >
      <div className="rr-palette-search">
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8">
          <circle cx="8.5" cy="8.5" r="6" />
          <path d="m13 13 5 5" strokeLinecap="round" />
        </svg>
        <input
          ref={inputRef}
          role="combobox"
          aria-label={t("palette.placeholder")}
          aria-expanded={results.length > 0}
          aria-controls="rr-palette-list"
          aria-activedescendant={selectedIndex >= 0 ? `rr-palette-opt-${selectedIndex}` : undefined}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setSel(0)
            if (listRef.current) listRef.current.scrollTop = 0
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || selectedIndex < 0) return
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault()
              const next = e.key === "ArrowDown"
                ? Math.min(selectedIndex + 1, results.length - 1)
                : Math.max(selectedIndex - 1, 0)
              setSel(next)
              document.getElementById(`rr-palette-opt-${next}`)?.scrollIntoView({ block: "nearest", inline: "nearest" })
            } else if (e.key === "Enter") {
              launch(selected, "editor")
            }
          }}
          placeholder={t("palette.placeholder")}
          className="rr-palette-input"
        />
      </div>
      <div ref={listRef} tabIndex={-1} className="rr-palette-results" role="listbox" id="rr-palette-list" aria-label={t("palette.placeholder")}>
        {results.length === 0 && (
          <StatePanel compact kind="search" title={t("palette.noMatch")} />
        )}
        {results.map((r, i) => (
          // biome-ignore lint/a11y/useKeyWithClickEvents: combobox 键盘操作由持焦的输入框处理。
          <div
            key={r.id}
            role="option"
            tabIndex={-1}
            id={`rr-palette-opt-${i}`}
            aria-selected={i === selectedIndex}
            onClick={() => launch(r, "editor")}
            className="rr-palette-item"
          >
            <span className="rr-palette-dot" style={{ background: `var(--${severityClass[repoSeverity(r)]})` }} />
            <span className="rr-palette-info">
              <bdi title={r.name}>{r.name}</bdi>
              <span dir="ltr" title={r.path}>{r.path}</span>
            </span>
            {r.branch && <bdi className="rr-palette-branch" title={r.branch}>{r.branch}</bdi>}
            <button
              className="rr-palette-more"
              type="button"
              tabIndex={-1}
              title={t("palette.more")}
              aria-label={`${t("palette.more")} · ${r.name}`}
              onClick={(e) => {
                e.stopPropagation()
                setSel(i)
                inputRef.current?.focus({ preventScroll: true })
              }}
            >
              ⋯
            </button>
          </div>
        ))}
      </div>
      {selected && (
        <div className="rr-palette-actions">
          <bdi title={selected.path}>{selected.name}</bdi>
          <Button type="primary" onClick={() => launch(selected, "editor")}>{t("card.editor")}</Button>
          <Button onClick={() => launch(selected, "terminal")}>{t("card.terminal")}</Button>
          <Button onClick={() => launch(selected, "explorer")}>{t("card.dir")}</Button>
          <Button onClick={() => onCopyPath(selected.path)} title={t("card.copyTip", { path: selected.path })}>{t("card.copy")}</Button>
          {remote && (
            <Button href={remote.url} target="_blank" rel="noreferrer" title={remote.url} onClick={onClose}>
              {t("palette.remote")} ↗
            </Button>
          )}
        </div>
      )}
      <PaletteHints />
    </Modal>
  )
}
