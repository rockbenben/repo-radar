/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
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
