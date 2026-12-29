import { Menu, type MenuItemConstructorOptions, nativeImage, Tray } from "electron"

export interface TrayActions {
  show: () => void
  palette: () => void
  settings: () => void
  rescan: () => Promise<number>
  openLogs: () => void
  checkUpdate: () => void
  quit: () => void
}

export interface TrayLabels {
  show: string
  palette: string
  settings: string
  rescan: string
  scanning: string
  scanComplete: (count: number) => string
  scanFailed: string
  checkUpdate: string
  openLogs: string
  quit: string
}

/**
 * 托盘。窗口关闭后应用继续在这里活着——监听、定时拉取都还在跑，
 * 所以「退出」必须在这个菜单里，否则用户没有正经的退出入口。
 */
export function createTray(iconPath: string, actions: TrayActions, labels: TrayLabels) {
  const tray = new Tray(nativeImage.createFromPath(iconPath))
  let scan: "idle" | "scanning" | "failed" | { count: number } = "idle"
  let clearResult: NodeJS.Timeout | undefined

  function render() {
    if (tray.isDestroyed()) return
    const result = scan === "failed" ? labels.scanFailed : typeof scan === "object" ? labels.scanComplete(scan.count) : ""
    const status = scan === "scanning" ? labels.scanning : result
    const menu: MenuItemConstructorOptions[] = [
      { label: labels.show, click: actions.show },
      { label: labels.palette, click: actions.palette },
      { type: "separator" },
      { label: scan === "scanning" ? labels.scanning : labels.rescan, enabled: scan !== "scanning", click: rescan },
    ]
    if (result) menu.push({ label: result, enabled: false })
    menu.push(
      { type: "separator" },
      { label: labels.settings, click: actions.settings },
      { label: labels.checkUpdate, click: actions.checkUpdate },
      { label: labels.openLogs, click: actions.openLogs },
      { type: "separator" },
      { label: labels.quit, click: actions.quit },
    )
    tray.setToolTip(status ? `repo-radar · ${status}` : "repo-radar")
    tray.setContextMenu(Menu.buildFromTemplate(menu))
  }

  async function rescan() {
    if (scan === "scanning" || tray.isDestroyed()) return
    clearTimeout(clearResult)
    scan = "scanning"
    render()
    try {
      scan = { count: await actions.rescan() }
    } catch {
      scan = "failed"
    }
    if (tray.isDestroyed()) return
    render()
    clearResult = setTimeout(() => {
      scan = "idle"
      render()
    }, 15_000)
    clearResult.unref()
  }

  render()
  // macOS 的托盘惯例是点击即弹菜单，Electron 已默认如此；Windows/Linux 上左键点图标应当显示面板
  if (process.platform !== "darwin") tray.on("click", actions.show)
  return Object.assign(tray, {
    updateLabels(next: TrayLabels) {
      labels = next
      render()
    },
  })
}
