import { describe, expect, it } from "vitest"
import { parseDiff, splitLines } from "../src/lib/diff"

describe("parseDiff", () => {
  it("keeps original prefixes while counting only changed content and resetting numbers at each hunk", () => {
    const patch = [
      "diff --git a/file name.ts b/file name.ts",
      "index 123..456 100644",
      "--- a/file name.ts\t",
      "+++ b/file name.ts\t",
      "@@ -8,3 +8,4 @@ function foo()",
      " start",
      "--- removed",
      "+++ added",
      "+new",
      " end",
      "@@ -30 +31 @@",
      "-old",
      "+last",
      "\\ No newline at end of file",
      "… (diff 已截断)",
    ]
    const [file] = parseDiff(patch.join("\n"))
    expect(file).toMatchObject({ path: "file name.ts", status: "modified", added: 3, removed: 2 })
    expect(file.lines.map(line => line.text)).toEqual(patch)
    expect(file.lines.slice(5).map(({ kind, old, next }) => [kind, old, next])).toEqual([
      ["context", 8, 8],
      ["removed", 9, undefined],
      ["added", undefined, 9],
      ["added", undefined, 10],
      ["context", 10, 11],
      ["header", undefined, undefined],
      ["removed", 30, undefined],
      ["added", undefined, 31],
      ["header", undefined, undefined],
      ["header", undefined, undefined],
    ])
  })

  it("keeps deleted paths, rename targets and binary files without counting metadata", () => {
    const files = parseDiff([
      "diff --git a/old name b/new name",
      "similarity index 100%",
      "rename from old name",
      "rename to new name",
      "diff --git a/folder b/image.png b/folder b/image.png",
      "Binary files a/folder b/image.png and b/folder b/image.png differ",
      "diff --git a/old b/old",
      "deleted file mode 100644",
      "--- a/old",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-gone",
      "diff --git a/新文件 b/新文件",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/新文件",
      "@@ -0,0 +1 @@",
      "+created",
      "",
    ].join("\r\n"))
    expect(files.map(({ path, status, added, removed }) => [path, status, added, removed])).toEqual([
      ["new name", "renamed", 0, 0],
      ["folder b/image.png", "binary", 0, 0],
      ["old", "deleted", 0, 1],
      ["新文件", "added", 1, 0],
    ])
    expect(files[2].lines.at(-1)?.old).toBe(1)
    expect(files[3].lines.at(-1)?.next).toBe(1)
  })

  it("handles Git path quoting and a mode-only patch", () => {
    const [file] = parseDiff('diff --git "a/\\346\\226\\260\\tfoo" "b/\\346\\226\\260\\tfoo"\nold mode 100644\nnew mode 100755')
    expect(file.path).toBe("新\tfoo")
  })

  it("does not invent a filename for raw text or an empty diff", () => {
    expect(parseDiff("")).toEqual([])
    const [file] = parseDiff("--- OLD DIFF ---\n+recovered")
    expect(file.path).toBe("")
    expect(file.lines.map(line => line.text)).toEqual(["--- OLD DIFF ---", "+recovered"])
    expect(file.added).toBe(1)
    expect(file.removed).toBe(0)
  })
})

it("aligns replacement blocks without moving additions across a context line or hunk", () => {
  const [file] = parseDiff("@@ -3,3 +3,2 @@\n-first\n-second\n+one\n same\n@@ -10 +9,2 @@\n-final\n+two\n+three")
  const rows = splitLines(file.lines)
  expect(rows.map(({ left, right, header }) => [left?.text, right?.text, header?.text])).toEqual([
    [undefined, undefined, "@@ -3,3 +3,2 @@"],
    ["-first", "+one", undefined],
    ["-second", undefined, undefined],
    [" same", " same", undefined],
    [undefined, undefined, "@@ -10 +9,2 @@"],
    ["-final", "+two", undefined],
    [undefined, "+three", undefined],
  ])
})
