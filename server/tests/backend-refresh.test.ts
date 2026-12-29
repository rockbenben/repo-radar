import { describe, expect, it, vi } from "vitest"
import { manualRefreshReason } from "../src/backend"

/** 手动刷新 GitHub「等我的」的前置判定：挑出的三条原因都必须是用户能自己解决的。
 *  没有 GitHub 仓库时连 gh 都不该探测——装没装 gh 与这次刷新无关，白 spawn 一次没意义。 */
describe("manualRefreshReason", () => {
  it("没有带 GitHub 远程的仓库时回 noRepos，且不探测 gh", async () => {
    const installed = vi.fn(async () => true)
    const signedIn = vi.fn(async () => true)
    expect(await manualRefreshReason(0, installed, signedIn)).toBe("noRepos")
    expect(installed).not.toHaveBeenCalled()
    expect(signedIn).not.toHaveBeenCalled()
  })

  it("没装 gh 回 ghMissing，不再问登录状态", async () => {
    const signedIn = vi.fn(async () => true)
    expect(await manualRefreshReason(2, async () => false, signedIn)).toBe("ghMissing")
    expect(signedIn).not.toHaveBeenCalled()
  })

  it("装了没登录回 ghNotLoggedIn", async () => {
    expect(await manualRefreshReason(2, async () => true, async () => false)).toBe("ghNotLoggedIn")
  })

  it("gh 就绪时不拦（null）", async () => {
    expect(await manualRefreshReason(2, async () => true, async () => true)).toBeNull()
  })
})
