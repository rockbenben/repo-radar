import type { ReactNode } from "react"

const icons = {
  empty: "M3 7h18v13H3z M3 7V4h7l3 3",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0 M15 15l6 6 M8 10h4",
  loading: "M12 3a9 9 0 1 1-9 9",
  error: "M12 3 2 21h20L12 3z M12 10v4 M12 17v.2",
}

export function StatePanel({ kind, title, detail, children, compact, progress }: {
  kind: keyof typeof icons
  title: string
  detail?: ReactNode
  compact?: boolean
  children?: ReactNode
  progress?: { scanned: number; total: number } | null
}) {
  return (
    <div className={`rr-state ${kind}${compact ? " compact" : ""}`} role={kind === "error" ? "alert" : "status"}>
      <span className="rr-state-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d={icons[kind]} />
        </svg>
      </span>
      <div className="rr-state-copy">
        <strong>{title}</strong>
        {detail && <div>{detail}</div>}
        {kind === "loading" && !compact && <progress aria-label={title} max={progress?.total || 1} value={progress?.scanned} />}
      </div>
      {children && <div className="rr-state-actions">{children}</div>}
    </div>
  )
}
