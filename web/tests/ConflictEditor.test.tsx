/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { App } from "antd"
import { afterEach, expect, it, vi } from "vitest"
import { ConflictEditor } from "../src/components/ConflictEditor"
import { I18nProvider } from "../src/i18n"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const block = "<<<<<<< HEAD\nleft\n||||||| BASE\nold\n=======\nright\n>>>>>>> incoming\n"
const file = "src/test #1"
const working = "start\n" + block + "middle\n" + block + "end"
const button = (name: string) => screen.getByRole("button", { name })

function editor(failure = "") {
  const onSaved = vi.fn()
  const post = vi.fn()
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      post(JSON.parse(String(init.body)))
      return Response.json({ result: { ok: !failure, message: failure } })
    }
    expect(url).toBe("/api/repos/repo/conflict?file=src%2Ftest%20%231")
    return Response.json({ file, working, revision: "v1", markerSize: 7, ours: "left\n", base: "old\n", theirs: "right\n" })
  }))
  render(<I18nProvider lang="zh-Hans" setLang={() => {}}><App>
    <ConflictEditor file={file} repoId="repo" onSaved={onSaved} onExternal={vi.fn()} onClose={vi.fn()} />
  </App></I18nProvider>)
  return { post, onSaved }
}

it("does not write until all chunks are resolved and the user saves the preview", async () => {
  const { post, onSaved } = editor()
  fireEvent.click(await screen.findByText("保留双方"))
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("left\nright\n")
  fireEvent.click(button("下一块"))
  fireEvent.click(button("保留传入"))
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "hand edited" } })
  expect((button("保存并暂存") as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(button("上一块"))
  fireEvent.click(button("下一块"))
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("hand edited")
  fireEvent.click(button("确认此块"))
  fireEvent.click(screen.getByText("结果预览"))
  const content = "start\nleft\nright\nmiddle\nhand edited\nend"
  expect(document.querySelector(".rr-three-preview")?.textContent).toBe(content)
  expect(post).not.toHaveBeenCalled()
  fireEvent.click(button("保存并暂存"))
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
  expect(post).toHaveBeenCalledWith({ file, revision: "v1", content })
})

it("keeps a manual draft when replacing it with incoming changes is cancelled", async () => {
  const { post } = editor()
  const input = await screen.findByRole("textbox") as HTMLTextAreaElement
  fireEvent.change(input, { target: { value: "custom revision" } })
  fireEvent.click(button("保留传入"))
  const dialog = (await screen.findByText("放弃未保存的编辑？", { selector: ".ant-modal-confirm-title" })).closest<HTMLElement>('[role="dialog"]')!
  fireEvent.click(within(dialog).getByRole("button", { name: /取\s*消/ }))
  expect(input.value).toBe("custom revision")
  expect(post).not.toHaveBeenCalled()
})

it("asks before resetting a confirmed manual edit", async () => {
  const { post } = editor()
  const input = await screen.findByRole("textbox") as HTMLTextAreaElement
  fireEvent.change(input, { target: { value: "custom revision" } })
  fireEvent.click(button("确认此块"))
  fireEvent.click(button("重置此块"))
  expect(input.value).toBe("custom revision")
  fireEvent.click(await screen.findByText("放弃编辑"))
  await waitFor(() => expect(input.value).toBe("left\n"))
  expect(post).not.toHaveBeenCalled()
})

it("switches presets without prompting when no manual text will be lost", async () => {
  editor()
  const input = await screen.findByRole("textbox") as HTMLTextAreaElement
  fireEvent.change(input, { target: { value: "right\n" } })
  fireEvent.click(button("保留传入"))
  expect(button("保留传入").getAttribute("aria-pressed")).toBe("true")
  fireEvent.click(button("保留双方"))
  expect(input.value).toBe("left\nright\n")
})

it("keeps a stale result available for copying and prevents a second save", async () => {
  const { post, onSaved } = editor("index.stale")
  fireEvent.click(await screen.findByText("保留当前"))
  fireEvent.click(button("下一块"))
  fireEvent.click(button("保留传入"))
  fireEvent.click(button("重置此块"))
  expect((button("保存并暂存") as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(button("保留传入"))
  fireEvent.click(button("保存并暂存"))
  await screen.findByText(/文件或仓库已变化/)
  fireEvent.click(screen.getByText("结果预览"))
  expect(document.querySelector(".rr-three-preview")?.textContent).toBe("start\nleft\nmiddle\nright\nend")
  expect((button("保存并暂存") as HTMLButtonElement).disabled).toBe(true)
  expect(post).toHaveBeenCalledOnce()
  expect(onSaved).not.toHaveBeenCalled()
})

function multiple() {
  const writes: unknown[] = []
  const saved = vi.fn()
  const close = vi.fn()
  const version = { size: 18, oid: "f".repeat(40) }
  const names = [file, "logo.bin", "old.txt", "more.ts"]
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const request = JSON.parse(String(init.body))
      writes.push(request)
      return Response.json({ result: request.file === "logo.bin" ? { ok: false, message: "index.stale" } : { ok: true } })
    }
    const path = new URL(url, "http://localhost").searchParams.get("file")
    const info = { file: path, revision: "rev" }
    if (path === "logo.bin") return Response.json({ ...info, kind: "binary", ours: version, theirs: version, base: null })
    if (path === "old.txt") return Response.json({ ...info, kind: "delete", ours: null, theirs: { ...version, text: "keep me" }, base: version })
    return Response.json({ ...info, working, markerSize: 7, ours: "left\n", base: "old\n", theirs: "right\n" })
  }))
  render(<I18nProvider lang="zh-Hans" setLang={() => {}}><App>
    <ConflictEditor file={file} files={names} repoId="repo" onSaved={saved} onExternal={vi.fn()} onClose={close} />
  </App></I18nProvider>)
  return { writes, saved, close }
}

it("retains the draft and cursor while switching files and confirms deletion before writing", async () => {
  const { writes, saved, close } = multiple()
  await screen.findByText("保留当前")
  fireEvent.click(button("下一块"))
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "pending" } })
  fireEvent.click(button("old.txt"))
  await screen.findByText("keep me")
  fireEvent.click(button("删除文件"))
  fireEvent.click(button("保存并暂存"))
  const dialog = (await screen.findByText("删除文件", { selector: ".ant-modal-confirm-title" })).closest<HTMLElement>('[role="dialog"]')!
  expect(writes).toEqual([])
  fireEvent.click(within(dialog).getByRole("button", { name: "删除文件" }))
  await waitFor(() => expect(saved).toHaveBeenCalledWith(["old.txt"]))
  expect(writes).toEqual([{ file: "old.txt", revision: "rev", side: "ours" }])
  expect(close).not.toHaveBeenCalled()
  fireEvent.click(button(file))
  expect((await screen.findByRole("textbox") as HTMLTextAreaElement).value).toBe("pending")
  expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("1")
})

it("reviews a mixed batch, skips incomplete edits and keeps failed files available", async () => {
  const { writes, saved, close } = multiple()
  fireEvent.click(await screen.findByText("保留传入"))
  fireEvent.click(screen.getByText("全选"))
  fireEvent.click(button("批量处理 (4)"))
  const review = (await screen.findByText("确认处理 4 个文件")).closest<HTMLElement>('[role="dialog"]')!
  fireEvent.click(await within(review).findByRole("button", { name: "保留当前" }))
  expect(within(review).getByText("删除文件")).toBeTruthy()
  expect(within(review).queryByText("保留双方")).toBeNull()
  expect(writes).toEqual([])
  fireEvent.click(within(review).getByRole("button", { name: "保存并暂存选中项 (3)" }))
  await waitFor(() => expect(saved).toHaveBeenCalledWith(["old.txt", "more.ts"]))
  expect(writes).toEqual([
    { file: "logo.bin", revision: "rev", side: "ours" },
    { file: "old.txt", revision: "rev", side: "ours" },
    { file: "more.ts", revision: "rev", content: "start\nleft\nmiddle\nleft\nend" },
  ])
  expect(await screen.findByText(/文件或仓库已变化/)).toBeTruthy()
  expect(close).not.toHaveBeenCalled()
  fireEvent.click(button(file))
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("right\n")
})
