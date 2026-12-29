import { expect, it } from "vitest"
import { composeResult, conflictBlocks, keepBoth, parseBlocks } from "../src/lib/conflicts"

const markers = "<<<<<<< HEAD\nlocal\n=======\nremote\n>>>>>>> other\n"
const diff3 = markers.replace("=======", "||||||| base\nold\n=======")
const file = { markerSize: 7, working: markers, file: "a", base: "old\n", ours: "local\n", theirs: "remote\n", revision: "test", diff3 }

it("matches a generated ancestor without replacing manual edits outside the conflicts", () => {
  const working = "before\r\n" + markers.replaceAll("\n", "\r\n") + "after"
  const blocks = conflictBlocks({ ...file, working })!
  expect(blocks[0]).toMatchObject({ line: 2, base: "old\n", ours: "local\r\n", theirs: "remote\r\n" })
  expect(composeResult(working, blocks, []).text).toBe(working)
  expect(composeResult(working, blocks, [{ kind: "both", text: keepBoth(blocks[0]) }]).text).toBe("before\r\nlocal\r\nremote\r\nafter")
  expect(composeResult(working, blocks, [{ kind: "manual", text: "edited" }]).text).toBe("before\r\nedited\r\nafter")
})

it("keeps unresolved chunks and allows a side to be empty", () => {
  const working = diff3.replace("local\n", "") + "unchanged\n" + markers
  const blocks = parseBlocks(working, 7)!
  expect(blocks[0].ours).toBe("")
  expect(blocks[0].base).toBe("old\n")
  expect(composeResult(working, blocks, [{ kind: "ours", text: "" }]).text).toBe("unchanged\n" + markers)
})

it("preserves missing final newlines and inserts a separator when keeping both", () => {
  const blocks = conflictBlocks({ ...file, ours: "local", theirs: "remote" })!
  expect(blocks[0].ours).toBe("local")
  expect(keepBoth(blocks[0])).toBe("local\nremote")
})

it("does not infer an ambiguous ancestor or partially parse a broken marker pair", () => {
  expect(conflictBlocks({ ...file, diff3: diff3 + diff3.replace("old", "different") })?.[0].base).toBeUndefined()
  expect(parseBlocks(markers + "<<<<<<< HEAD\nnot finished", 7)).toBeNull()
  expect(parseBlocks(markers.replace("local", markers), 7)).toBeNull()
  expect(parseBlocks("===\n<<< HEAD\nx\n===\ny\n>>> branch", 3)?.[0].theirs).toBe("y\n")
})
