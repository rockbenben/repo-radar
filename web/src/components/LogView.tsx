import { Button, Input, Popconfirm, Segmented } from "antd"
import { useState } from "react"
import { useI18n } from "../i18n"
import type { LogEntry } from "../lib/prefs"
import { StatePanel } from "./StatePanel"

type Result = "all" | "success" | "failure"

export function LogView({ log, onClear }: { log: LogEntry[]; onClear: () => void }) {
  const { t, lang } = useI18n()
  const [result, setResult] = useState<Result>("all")
  const [query, setQuery] = useState("")
  const term = query.trim().toLocaleLowerCase(lang)
  const successes = log.filter((entry) => entry.ok).length
  const shown = log.filter((entry) =>
    (result === "all" || entry.ok === (result === "success")) && entry.text.toLocaleLowerCase(lang).includes(term),
  )
  const reset = () => {
    setResult("all")
    setQuery("")
  }
  const timestamp = new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeStyle: "medium", hour12: false })

  return (
    <main className="rr-main rr-secondary rr-log">
      <div className="rr-board-head">
        <h1>{t("log.title")} <span aria-live="polite">{shown.length}</span></h1>
        {log.length > 0 && (
          <Popconfirm
            title={t("log.confirmClear")}
            description={`${t("log.title")} · ${log.length}`}
            okText={t("log.clear")}
            okButtonProps={{ danger: true }}
            cancelText={t("modal.cancel")}
            onConfirm={() => {
              reset()
              onClear()
            }}
          >
            <Button danger>{t("log.clear")}</Button>
          </Popconfirm>
        )}
      </div>
      {log.length === 0 ? <StatePanel kind="empty" title={t("log.empty")} /> : (
        <section className="rr-log-list">
          <div className="rr-log-tools">
            <Segmented<Result>
              value={result}
              onChange={setResult}
              options={[
                { value: "all", label: `${t("log.all")} ${log.length}` },
                { value: "success", label: `${t("log.success")} ${successes}` },
                { value: "failure", label: `${t("log.failure")} ${log.length - successes}` },
              ]}
            />
            <Input allowClear placeholder={t("log.search")} aria-label={t("log.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          {shown.length === 0 ? (
            <StatePanel kind="search" compact title={t("log.noMatch")}>
              <Button onClick={reset}>{t("board.clearFilters")}</Button>
            </StatePanel>
          ) : (
            <div className="rr-actlist">
              {shown.map((entry, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: batch actions can log multiple entries within the same millisecond
                <div className="r" key={`${entry.t}-${i}`}>
                  <span className={entry.ok ? "success" : "failure"}>
                    <span aria-hidden="true">{entry.ok ? "✓" : "×"}</span>
                    {entry.ok ? t("log.success") : t("log.failure")}
                  </span>
                  <span className="nm" dir="auto">{entry.text}</span>
                  <time dateTime={new Date(entry.t).toISOString()}>{timestamp.format(entry.t)}</time>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </main>
  )
}
