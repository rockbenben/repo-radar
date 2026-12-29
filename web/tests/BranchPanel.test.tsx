/** @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { BranchPanel } from "../src/components/BranchPanel"
import { I18nProvider } from "../src/i18n"

afterEach(cleanup)

function panel(busy = false) {
  const actions = { onSwitch: vi.fn(), onCreate: vi.fn(), onPrune: vi.fn() }
  const repo = {
    branch: "main",
    mergedBranches: ["fix/sidebar"],
    dirty: { staged: 0, unstaged: 0, untracked: 0, conflicted: 1 },
  }
  const detail = { branches: ["main", "fix/sidebar"], remoteBranches: ["feature/Inbox"] }
  render(
    <I18nProvider lang="zh-Hans" setLang={() => {}}>
      <BranchPanel repo={repo} detail={detail} busy={busy} {...actions} />
    </I18nProvider>,
  )
  return actions
}

it("distinguishes current and merged branches and only switches on explicit action", () => {
  const { onSwitch } = panel()
  const local = within(screen.getByRole("list", { name: "本地分支" }))
  expect(local.getByText("当前分支")).toBeTruthy()
  expect(local.getByText("已合并")).toBeTruthy()
  expect(local.queryByRole("button", { name: /main/ })).toBeNull()
  expect(screen.getByText(/有未提交改动可能切换失败/)).toBeTruthy()
  const search = screen.getByRole("textbox", { name: "搜索分支" })
  fireEvent.change(search, { target: { value: "unknown" } })
  expect(screen.getByRole("status").textContent).toBe("没有匹配项")
  fireEvent.change(search, { target: { value: " inbox " } })
  expect(screen.queryByText("main")).toBeNull()
  expect(onSwitch).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "切换分支 · feature/Inbox" }))
  expect(onSwitch).toHaveBeenCalledWith("feature/Inbox")
  fireEvent.change(search, { target: { value: "" } })
  expect(screen.getByText("main")).toBeTruthy()
  expect(screen.getByText("feature/Inbox")).toBeTruthy()
})

it("locks branch mutations while an action is pending", () => {
  const actions = panel(true)
  fireEvent.click(screen.getByRole("button", { name: /切换分支 · fix/ }))
  fireEvent.click(screen.getByRole("button", { name: "新建分支" }))
  fireEvent.click(screen.getByRole("button", { name: /清理已合并分支/ }))
  for (const action of Object.values(actions)) expect(action).not.toHaveBeenCalled()
})
