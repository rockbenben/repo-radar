import type { ConflictFile, SideConflict } from "../types"
import { type ConflictBlock, composeResult, conflictBlocks, keepBoth, type Resolution } from "./conflicts"

export type Side = "ours" | "theirs"
export type Selection = Side | "both"
export type TextDraft = {
  data: ConflictFile
  blocks: ConflictBlock[]
  choices: (Resolution | undefined)[]
  cursor: number
}
export type ConflictDraft = TextDraft | { data: SideConflict; side?: Side }
export type Entry = { draft?: ConflictDraft; error?: string }

export function errorKey(code: string) {
  if (code === "index.stale") return "conflict.stale"
  return ["conflict.unsupported", "index.markers", "conflict.savedOnly"].includes(code) ? code : "index.failed"
}

export function locked(entry?: Entry) {
  return entry?.error === "conflict.stale" || entry?.error === "conflict.savedOnly"
}

export function edited(draft?: ConflictDraft) {
  return !!draft && ("choices" in draft ? draft.choices.some(Boolean) : !!draft.side)
}

export function unresolved(draft: TextDraft) {
  return draft.blocks.filter((_, i) => !draft.choices[i] || draft.choices[i]?.kind === "draft").length
}

export function ready(draft?: ConflictDraft) {
  return !!draft && ("choices" in draft ? unresolved(draft) === 0 : !!draft.side)
}

export function deletes(draft: ConflictDraft) {
  return "side" in draft && !!draft.side && !draft.data[draft.side]
}

export function plan(draft: ConflictDraft, selection?: Selection): ConflictDraft | undefined {
  if (edited(draft)) return ready(draft) ? draft : undefined
  if (!selection) return
  if (!("blocks" in draft)) return selection === "both" ? undefined : { ...draft, side: selection }
  if (!draft.blocks.length) return
  const choices = draft.blocks.map(block => ({
    kind: selection, text: selection === "both" ? keepBoth(block) : block[selection],
  }))
  return { ...draft, choices }
}

export async function loadConflict(url: string, file: string, signal?: AbortSignal): Promise<Entry> {
  try {
    const response = await fetch(`${url}?file=${encodeURIComponent(file)}`, { signal })
    const data: ConflictFile | SideConflict | { error: string } = await response.json()
    if ("error" in data) return { error: errorKey(data.error) }
    if (!response.ok || data.file !== file) return { error: "index.failed" }
    return { draft: "kind" in data ? { data } : { data, blocks: conflictBlocks(data) ?? [], choices: [], cursor: 0 } }
  } catch {
    return { error: "index.failed" }
  }
}

export async function saveDraft(url: string, draft: ConflictDraft) {
  const { file, revision } = draft.data
  const body = "choices" in draft
    ? { file, revision, content: composeResult(draft.data.working, draft.blocks, draft.choices).text }
    : { file, revision, side: draft.side }
  try {
    const response = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    })
    const { result, error } = await response.json()
    return response.ok && result?.ok ? null : errorKey(response.status === 409 ? "index.stale" : result?.message ?? error)
  } catch {
    return "index.failed"
  }
}
