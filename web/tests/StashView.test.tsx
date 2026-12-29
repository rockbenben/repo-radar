/** @vitest-environment jsdom */
import { App } from "antd"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { StashView } from "../src/components/StashView"
import { I18nProvider } from "../src/i18n"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it("selects a single repository and requires confirmation before dropping its entries", async () => {
  const repos = ["alpha", "beta"].map((name) => ({
    id: name, name, path: `D:/${name}`,
    stashes: [0, 1].map((i) => ({
      ref: `stash@{${i}}`, sha: String(i), message: `changes ${i}`, files: 1, insertions: 2, deletions: 0,
    })),
  }))
  const request = vi.fn(async () => Response.json({ repos }))
  vi.stubGlobal("fetch", request)
  render(
    <I18nProvider lang="zh-Hans" setLang={() => {}}>
      <App><StashView onLog={() => {}} /></App>
    </I18nProvider>,
  )
  fireEvent.click(await screen.findByRole("checkbox", { name: "全选 · beta" }))
  fireEvent.click(screen.getByRole("button", { name: "丢弃选中（2）" }))
  expect(await screen.findByText("beta · stash@{0}")).toBeTruthy()
  expect(screen.getByText("beta · stash@{1}")).toBeTruthy()
  expect(screen.queryByText("alpha · stash@{0}")).toBeNull()
  expect(request).toHaveBeenCalledTimes(1)
})
