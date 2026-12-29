import { useCallback, useEffect, useRef, useState } from "react"

type Result<T> = { status: "loading" } | { status: "error"; error: string } | { status: "ready"; data: T }

export function usePanelData<T>(url: string | null) {
  const [result, setResult] = useState<Result<T>>({ status: "loading" })
  const request = useRef<AbortController | null>(null)
  const retry = useCallback(async () => {
    request.current?.abort()
    setResult(previous => previous.status === "loading" ? previous : { status: "loading" })
    if (!url) return
    const controller = new AbortController()
    request.current = controller
    const { signal } = controller
    try {
      const response = await fetch(url, { signal })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = await response.json() as T
      if (!signal.aborted) setResult({ status: "ready", data })
    } catch (err) {
      if (!signal.aborted) setResult({ status: "error", error: String(err) })
    }
  }, [url])

  useEffect(() => {
    void retry()
    return () => request.current?.abort()
  }, [retry])

  return { result, retry }
}
