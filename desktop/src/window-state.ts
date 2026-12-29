import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

/**
 * 窗口尺寸/位置的记忆。显示器信息由调用方传入（纯函数好测，也避免在测试里拉起 Electron 的 screen 模块）。
 */

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface WindowState {
  x?: number
  y?: number
  width: number
  height: number
  maximized: boolean
}

export const DEFAULT_STATE: WindowState = { width: 1280, height: 860, maximized: false }

// 导出给 window.ts 复用：BrowserWindow 的 minWidth/minHeight 必须与这里的下限一致，
// 否则会出现「恢复出的窗口比声明的最小尺寸还小」——曾经两处各写一份 900/600 字面量，改一处忘另一处就分叉
export const MIN_WIDTH = 900
export const MIN_HEIGHT = 600

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v)

export function sanitizeState(saved: unknown, displays: Rect[]): WindowState {
  const s = typeof saved === "object" && saved !== null ? saved as Record<string, unknown> : {}
  const width = isInt(s.width) && s.width >= MIN_WIDTH ? s.width : DEFAULT_STATE.width
  const height = isInt(s.height) && s.height >= MIN_HEIGHT ? s.height : DEFAULT_STATE.height
  const maximized = s.maximized === true
  const { x, y } = s
  // 允许窗口部分探出屏幕，只要还留有一段能拖动的标题栏。
  if (isInt(x) && isInt(y) && displays.some((d) =>
    Math.min(x + width, d.x + d.width) - Math.max(x, d.x) >= 64 &&
    Math.min(y + 32, d.y + d.height) - Math.max(y, d.y) >= 24,
  )) {
    return { x, y, width, height, maximized }
  }
  // 坐标不可用时由系统定位。首块工作区是主屏，用它限制恢复尺寸。
  const primary = displays[0]
  return {
    width: primary ? Math.max(MIN_WIDTH, Math.min(primary.width, width)) : width,
    height: primary ? Math.max(MIN_HEIGHT, Math.min(primary.height, height)) : height,
    maximized,
  }
}

export function loadState(file: string, displays: Rect[]): WindowState {
  try {
    return sanitizeState(JSON.parse(readFileSync(file, "utf8")), displays)
  } catch {
    return sanitizeState(null, displays)
  }
}

export function saveState(file: string, state: WindowState): void {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(state, null, 2), "utf8")
  } catch {
    /* 窗口位置丢了是小事，绝不能因此拦住退出 */
  }
}
