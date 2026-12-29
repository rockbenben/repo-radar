/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { App } from "antd"
import { afterEach, expect, it, vi } from "vitest"
import { WorklogView } from "../src/components/WorklogView"
import { I18nProvider } from "../src/i18n"
import { ymd } from "../src/lib/time"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

const daysAgo = (n: number) => {
  const d = new Date()
  d.setDate(d.getDate() - n)
  return ymd(d)
}

function renderView() {
  render(
    <I18nProvider lang="en" setLang={() => {}}>
      <App><WorklogView lastScanAt={null} onOpenRepo={() => {}} onOpenExport={() => {}} /></App>
    </I18nProvider>,
  )
}

function stubWorklog() {
  const request = vi.fn(async () => Response.json({
    commits: [], since: "", until: "", failed: [],
    me: { name: "Me", email: "me@example.com" },
  }))
  vi.stubGlobal("fetch", request)
  return request
}

const saved = () => JSON.parse(localStorage.getItem("rr.worklog") ?? "{}") as Record<string, unknown>

it("restores the saved date range and author instead of the defaults", async () => {
  localStorage.setItem("rr.worklog", JSON.stringify({ since: "2026-07-01", until: "2026-07-10", author: "" }))
  const request = stubWorklog()
  renderView()
  expect(await screen.findByText("No commits in this period.")).toBeTruthy()
  expect(request).toHaveBeenCalledWith("/api/worklog?since=2026-07-01&until=2026-07-10")
  // 存过「全部作者」（空串）→ 首个响应不得把它改回「只看我」
  expect(saved()).toMatchObject({ since: "2026-07-01", until: "2026-07-10", author: "" })
})

it("keeps today's defaults on the first visit and writes later changes back", async () => {
  stubWorklog()
  renderView()
  expect(await screen.findByText("No commits in this period.")).toBeTruthy()
  // 首访默认「只看我」：拿到 git 身份后作者筛选落在 me 上，并随区间一起写回
  expect(saved()).toMatchObject({ since: daysAgo(6), until: ymd(new Date()), author: "me@example.com" })
  fireEvent.click(screen.getByText("Last 3 days"))
  expect(saved()).toMatchObject({ since: daysAgo(2), until: ymd(new Date()) })
})

it("lets the user reveal commits hidden by the default author filter", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    me: { name: "Me", email: "me@example.com" },
    commits: [{
      repoId: "demo", repoName: "Demo", hash: "abc1234", day: ymd(new Date()), time: "09:30",
      author: "Alex", authorEmail: "alex@example.com", subject: "Improve keyboard navigation",
    }],
    failed: [],
  })))
  renderView()
  const showAll = await screen.findByRole("button", { name: "All authors" })
  expect(screen.queryByText("Improve keyboard navigation")).toBeNull()
  fireEvent.click(showAll)
  expect(screen.getByText("Improve keyboard navigation")).toBeTruthy()
  expect(saved().author).toBe("")
})
