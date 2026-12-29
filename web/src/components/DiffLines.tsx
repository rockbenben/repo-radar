function lineStyle(line: string) {
  if (line.startsWith("diff --git ") || line.startsWith("@@")) return "header"
  if (line.startsWith("+") && !line.startsWith("+++ ")) return "added"
  if (line.startsWith("-") && !line.startsWith("--- ")) return "removed"
  return "context"
}

export function DiffLines({ text }: { text: string }) {
  return (
    <div className="rr-diff-lines" dir="ltr">
      {text.split("\n").map((line, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: diff 行没有独立状态，重复行按位置区分。
        <div className={lineStyle(line)} key={i}>{line || " "}</div>
      ))}
    </div>
  )
}
