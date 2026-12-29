import { afterEach, expect, it, vi } from "vitest"
import { createTray, type TrayLabels } from "../src/tray"

vi.mock("electron", () => ({
  Menu: { buildFromTemplate: (items: unknown[]) => ({ items }) },
  nativeImage: { createFromPath: vi.fn() },
  Tray: class {
    destroyed = false
    destroy() { this.destroyed = true }
    isDestroyed() { return this.destroyed }
    setToolTip = vi.fn()
    setContextMenu = vi.fn()
    on = vi.fn()
  },
}))

const labels: TrayLabels = {
  show: "Show", palette: "Commands", settings: "Settings", checkUpdate: "Update", openLogs: "Logs", quit: "Quit",
  rescan: "Rescan", scanning: "Scanning", scanComplete: (count) => `Found ${count}`, scanFailed: "Scan failed",
}

function setup() {
  vi.useFakeTimers()
  const actions = {
    show: vi.fn(), palette: vi.fn(), settings: vi.fn(), openLogs: vi.fn(), checkUpdate: vi.fn(), quit: vi.fn(),
    rescan: vi.fn<() => Promise<number>>(),
  }
  const tray = createTray("icon.png", actions, labels)
  const menu = () => vi.mocked(tray.setContextMenu).mock.lastCall![0]!.items
  const item = (label: string) => menu().find((x) => x.label === label)!
  const click = (label: string) => (item(label).click as () => void)()
  return { tray, actions, menu, item, click }
}

afterEach(() => vi.useRealTimers())

it("groups shortcuts above maintenance and separates quit", () => {
  const { menu, click, actions } = setup()
  expect(menu().map((x) => x.label ?? x.type)).toEqual([
    "Show", "Commands", "separator", "Rescan", "separator", "Settings", "Update", "Logs", "separator", "Quit",
  ])
  for (const key of ["show", "palette", "settings", "checkUpdate", "openLogs", "quit"] as const) {
    click(labels[key])
    expect(actions[key]).toHaveBeenCalledOnce()
  }
})

it("keeps a single scan pending across language changes and reports even zero results", async () => {
  const { tray, actions, item, click } = setup()
  actions.rescan.mockResolvedValueOnce(0)
  const pending = click("Rescan")
  expect(item("Scanning").enabled).toBe(false)
  expect(tray.setToolTip).toHaveBeenLastCalledWith("repo-radar · Scanning")
  tray.updateLabels({ ...labels, scanning: "扫描中", scanComplete: (n) => `共 ${n} 个仓库` })
  click("扫描中")
  expect(actions.rescan).toHaveBeenCalledOnce()
  await pending
  expect(item("共 0 个仓库").enabled).toBe(false)
  expect(tray.setToolTip).toHaveBeenLastCalledWith("repo-radar · 共 0 个仓库")
  vi.advanceTimersByTime(15_000)
  expect(tray.setToolTip).toHaveBeenLastCalledWith("repo-radar")
  expect(item("共 0 个仓库")).toBeUndefined()
})

it("permits retry after failure and ignores late results after quit", async () => {
  const { tray, actions, item, click } = setup()
  actions.rescan.mockRejectedValueOnce(new Error("HTTP 503")).mockResolvedValueOnce(3)
  await click("Rescan")
  expect(item("Scan failed").enabled).toBe(false)
  expect(item("Rescan").enabled).toBe(true)
  const retry = click("Rescan")
  tray.destroy()
  vi.mocked(tray.setContextMenu).mockClear()
  vi.mocked(tray.setToolTip).mockClear()
  await retry
  vi.runAllTimers()
  expect(actions.rescan).toHaveBeenCalledTimes(2)
  expect(tray.setContextMenu).not.toHaveBeenCalled()
  expect(tray.setToolTip).not.toHaveBeenCalled()
})
