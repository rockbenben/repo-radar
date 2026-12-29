import { Button } from "antd"
import { useEffect, useRef, useState } from "react"
import { githubInboxUrl } from "../../../shared/src/github"
import { useT } from "../i18n"
import { errText } from "../lib/errText"
import type { GithubStatus, RepoStatus } from "../types"
import { StatePanel } from "./StatePanel"

export function GithubPanel({ repo, slug }: { repo: RepoStatus; slug: string }) {
  const t = useT()
  const [data, setData] = useState<GithubStatus | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  const load = async () => {
    controller.current?.abort()
    const current = new AbortController()
    controller.current = current
    setLoading(true)
    setError("")
    try {
      const response = await fetch(`/api/repos/${repo.id}/github`, { signal: current.signal })
      const status: GithubStatus = await response.json()
      if (current.signal.aborted) return
      if (response.ok && status.ok) setData(status)
      else setError(status.error || "ghQueryFailed")
    } catch {
      if (!current.signal.aborted) setError("ghQueryFailed")
    } finally {
      if (!current.signal.aborted) setLoading(false)
    }
  }
  const actionLabel = error ? t("common.retry") : data ? t("github.refresh") : t("detail.queryGithub")
  const inbox = repo.githubInbox
  const run = data?.run
  const ci = run?.status === "completed" ? run.conclusion : run?.status
  const failed = ci === "failure" || ci === "timed_out" || ci === "startup_failure"
  const runUrl = run?.url?.startsWith("https://github.com/") ? run.url : githubInboxUrl(slug, "ci")
  return (
    <section className="rr-github" aria-busy={loading}>
      <div className="rr-d-section-head">
        <h3 title={t("detail.github")}>GitHub</h3>
        <Button size="small" aria-label={actionLabel} loading={loading} onClick={load} title={t("detail.queryGithub")}>
          {actionLabel}
        </Button>
      </div>
      <div className="rr-gh-caption">
        <a href={`https://github.com/${slug}`} target="_blank" rel="noreferrer" dir="ltr">{slug} ↗</a>
        {data ? t("github.open") : inbox && t("home.needsYou")}
      </div>
      {error && <StatePanel compact kind="error" title={errText(t, error)} />}
      {loading && !data && <StatePanel compact kind="loading" title={t("detail.loading")} />}
      <div className="rr-gh-links">
        {(["pr", "issue"] as const).map(kind => {
          const pr = kind === "pr"
          const items = pr ? data?.prs : data?.issues
          const truncated = pr ? data?.prsTruncated : data?.issuesTruncated
          const count = data ? items?.length : pr ? inbox?.prs : inbox?.issues
          const issue = pr ? data?.prsError : data?.issuesError
          return (
            <div key={kind}>
              <a href={githubInboxUrl(slug, kind)} target="_blank" rel="noreferrer">
                {pr ? "PR" : "Issue"} <b>{issue || count == null ? "—" : count + (truncated ? "+" : "")}</b> ↗
              </a>
              {issue ? <div className="rr-gh-error">{errText(t, issue)}</div> :
                !!items?.length && <div className="rr-gh-items">
                  {items.map(item => (
                    <a key={item.number} href={githubInboxUrl(slug, kind, item.number)} target="_blank" rel="noreferrer" title={item.title}>
                      <span>#{item.number}</span>
                      <bdi>{item.title}</bdi>
                      {"isDraft" in item && item.isDraft === true && <small>{t("detail.draft")}</small>}
                    </a>
                  ))}
                </div>}
            </div>
          )
        })}
      </div>
      <div className="rr-gh-run">
        <a href={runUrl} target="_blank" rel="noreferrer">{run ? t("detail.latestCI", { workflow: run.workflowName }) : "CI"} ↗</a>
        {data?.runError ? <span className="rr-gh-error">{errText(t, data.runError)}</span>
          : run ? <>
            <bdi className="mono">{run.headBranch}</bdi>
            <strong className={failed ? "rr-gh-error" : ci === "success" ? "rr-gh-ok" : ""}>
              {ci === "success" ? `✓ ${t("log.success")}` : ci === "failure" ? `× ${t("log.failure")}` : ci?.replaceAll("_", " ") ?? "—"}
            </strong>
          </> : data ? t("github.noRun") : inbox?.ciFailed ? <strong className="rr-gh-error">{t("queue.ci")}</strong> : "—"}
      </div>
    </section>
  )
}
