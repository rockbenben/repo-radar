export interface DiffLine {
  text: string
  kind: "header" | "added" | "removed" | "context"
  old?: number
  next?: number
}

export interface DiffFile {
  path: string
  status: "added" | "deleted" | "renamed" | "modified" | "binary"
  added: number
  removed: number
  lines: DiffLine[]
}

function readPath(raw: string) {
  const path = raw.split("\t")[0]
  if (!path.startsWith('"') || !path.endsWith('"')) return path
  const escapes: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" }
  return path.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\./g, token => {
    if (token.length === 2) return escapes[token[1]] ?? token[1]
    return new TextDecoder().decode(Uint8Array.from(token.slice(1).split("\\"), octal => Number.parseInt(octal, 8)))
  })
}

function initialPath(header: string) {
  if (!header.startsWith("diff --git ")) return readPath(header.replace(/^diff --(?:cc|combined) /, ""))
  const paths = header.slice("diff --git ".length)
  const same = /^a\/(.+) b\/\1$/.exec(paths)
  if (same) return same[1]
  const match = / ("?b\/.*)$/.exec(paths)
  return match ? readPath(match[1]).replace(/^b\//, "") : ""
}

function metadata(file: DiffFile, text: string) {
  if (text.startsWith("new file mode ") || text === "--- /dev/null") file.status = "added"
  if (text.startsWith("deleted file mode ") || text === "+++ /dev/null") file.status = "deleted"
  if (text.startsWith("Binary files ") || text === "GIT binary patch") file.status = "binary"
  if (text.startsWith("rename to ")) {
    file.path = readPath(text.slice("rename to ".length))
    file.status = "renamed"
  }
  if (text.startsWith("copy to ")) {
    file.path = readPath(text.slice("copy to ".length))
    file.status = "added"
  }
  if (text.startsWith("+++ ") || text.startsWith("--- ")) {
    const path = readPath(text.slice(4))
    if (path !== "/dev/null") file.path = path.replace(/^[ab]\//, "")
  }
}

export function parseDiff(text: string): DiffFile[] {
  if (!text) return []
  const files: DiffFile[] = []
  let file: DiffFile | undefined
  let position: { old: number; next: number } | undefined
  let inMetadata = false
  for (const line of text.replace(/\r?\n$/, "").split(/\r?\n/)) {
    const start = /^diff --(?:git|cc|combined) /.test(line)
    if (!file || start) {
      inMetadata = start
      file = { path: start ? initialPath(line) : "", status: "modified", added: 0, removed: 0, lines: [] }
      files.push(file)
      position = undefined
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (line.startsWith("@@")) inMetadata = false
    if (hunk) {
      position = { old: Number(hunk[1]), next: Number(hunk[2]) }
      file.lines.push({ kind: "header", text: line })
    } else if (inMetadata || line.startsWith("\\ ") || line === "… (diff 已截断)" || line.startsWith("@@")) {
      if (inMetadata) metadata(file, line)
      file.lines.push({ kind: "header", text: line })
    } else if (line.startsWith("+") && (position || !line.startsWith("+++ "))) {
      file.added++
      file.lines.push({ kind: "added", text: line, next: position?.next })
      if (position) position.next++
    } else if (line.startsWith("-") && (position || !line.startsWith("--- "))) {
      file.removed++
      file.lines.push({ kind: "removed", text: line, old: position?.old })
      if (position) position.old++
    } else if (position && line.startsWith(" ")) {
      file.lines.push({ kind: "context", text: line, old: position.old++, next: position.next++ })
    } else {
      file.lines.push({ kind: "context", text: line })
    }
  }
  return files
}

export interface SplitRow {
  left?: DiffLine
  right?: DiffLine
  header?: DiffLine
}

export function splitLines(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = []
  let right = 0
  for (const line of lines) {
    if (line.kind === "removed") {
      rows.push({ left: line })
    } else if (line.kind === "added") {
      if (right < rows.length) rows[right].right = line
      else rows.push({ right: line })
      right++
    } else {
      rows.push(line.kind === "header" ? { header: line } : { left: line, right: line })
      right = rows.length
    }
  }
  return rows
}
