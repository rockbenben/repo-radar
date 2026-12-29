import type { ConflictFile } from "../types"

export type Resolution = { kind: "ours" | "theirs" | "both" | "manual" | "draft"; text: string }

export interface ConflictBlock {
  start: number
  end: number
  line: number
  ours: string
  base?: string
  theirs: string
}

export function parseBlocks(text: string, size: number): ConflictBlock[] | null {
  if (!Number.isSafeInteger(size) || size < 1 || size > 1024) return null
  const blocks: ConflictBlock[] = []
  let block: ConflictBlock | undefined
  let content = 0
  let phase: "ours" | "base" | "theirs" = "ours"
  let line = 0
  const tokens = ["<", "|", "=", ">"].map(ch => ch.repeat(size))
  for (const match of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    line++
    const row = match[0]
    const token = tokens.indexOf(row.slice(0, size))
    if (token === -1 || (row.length > size && !/\s/.test(row[size]))) continue
    if (token === 2 && row.trimEnd().length !== size) continue
    if (!block) {
      if (token === 2) continue
      if (token !== 0) return null
      block = { start: match.index, end: 0, line, ours: "", theirs: "" }
      phase = "ours"
    } else if (token === 1 && phase === "ours") {
      block.ours = text.slice(content, match.index)
      phase = "base"
    } else if (token === 2 && phase !== "theirs") {
      block[phase] = text.slice(content, match.index)
      phase = "theirs"
    } else if (token === 3 && phase === "theirs") {
      block.theirs = text.slice(content, match.index)
      block.end = match.index + row.length
      blocks.push(block)
      block = undefined
    } else {
      return null
    }
    content = match.index + row.length
  }
  return block ? null : blocks
}

export function conflictBlocks(file: ConflictFile): ConflictBlock[] | null {
  const blocks = parseBlocks(file.working, file.markerSize)
  if (!blocks) return null
  const reference = file.diff3 ? parseBlocks(file.diff3, file.markerSize) : null
  if (reference?.length) {
    const key = (block: ConflictBlock) => JSON.stringify([block.ours, block.theirs].map(text => text.replaceAll("\r\n", "\n")))
    const bases = new Map<string, string | undefined>()
    for (const block of reference) {
      const id = key(block)
      bases.set(id, bases.has(id) && bases.get(id) !== block.base ? undefined : block.base)
    }
    for (const block of blocks) block.base ??= bases.get(key(block))
  }
  const last = blocks.at(-1)
  if (last?.end === file.working.length) {
    for (const side of ["ours", "theirs"] as const) {
      const trimmed = last[side].replace(/\r?\n$/, "")
      if (!file[side].endsWith("\n") && file[side].endsWith(trimmed)) last[side] = trimmed
    }
  }
  return blocks
}

export function keepBoth(block: ConflictBlock) {
  const separator = block.ours && block.theirs && !block.ours.endsWith("\n") ? "\n" : ""
  return block.ours + separator + block.theirs
}

export function composeResult(working: string, blocks: ConflictBlock[], resolutions: (Resolution | undefined)[], cursor = 0) {
  if (!blocks.length) return { text: resolutions[0]?.text ?? working, start: 0, end: 0 }
  const parts: string[] = []
  let offset = 0
  let length = 0
  let start = 0
  let end = 0
  blocks.forEach((block, index) => {
    const context = working.slice(offset, block.start)
    const choice = resolutions[index]
    const replacement = choice?.text ?? working.slice(block.start, block.end)
    parts.push(context, replacement)
    length += context.length
    if (index === cursor) {
      start = length
      end = start + replacement.length
    }
    length += replacement.length
    if (choice?.text && !choice.text.endsWith("\n") && block.end < working.length) {
      const newline = working[block.end - 2] === "\r" ? "\r\n" : "\n"
      parts.push(newline)
      length += newline.length
    }
    offset = block.end
  })
  parts.push(working.slice(offset))
  return { text: parts.join(""), start, end }
}
