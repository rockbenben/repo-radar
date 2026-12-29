import { Button, Input, type InputRef, Modal } from "antd"
import { useRef, useState } from "react"
import { useT } from "../i18n"
import { errText } from "../lib/errText"

type ProjectMode = "new" | "clone"

interface ProjectDialogProps {
  mode: ProjectMode
  initialParent: string
  initialValue: string
  pickDirectory?: () => Promise<string | null>
  onClose: () => void
  onCreated: (mode: ProjectMode, value: string) => void
}

export function ProjectDialog({ mode, initialParent, initialValue, pickDirectory, onClose, onCreated }: ProjectDialogProps) {
  const t = useT()
  const [value, setValue] = useState(initialValue)
  const [parent, setParent] = useState(initialParent)
  const [busy, setBusy] = useState<"pick" | "submit" | null>(null)
  const [error, setError] = useState("")
  const firstField = useRef<InputRef>(null)
  const clone = mode === "clone"
  const source = value.trim()
  const folder = parent.trim()
  const name = clone ? source.replace(/\.git$/, "").replace(/[/\\]+$/, "").split(/[/\\:]/).pop() : source
  const separator = folder.includes("\\") ? "\\" : "/"
  const destination = folder && name ? `${folder.replace(/[/\\]+$/, "")}${separator}${name}` : ""
  const ready = Boolean(source && folder && !busy)
  const valueId = clone ? "rr-clone-url" : "rr-new-name"
  const parentId = clone ? "rr-clone-parent" : "rr-new-parent"

  async function browse() {
    if (!pickDirectory || busy) return
    setBusy("pick")
    try {
      const path = await pickDirectory()
      if (path) {
        setParent(path)
        setError("")
      }
    } catch {
      setError(t("roots.pickFail"))
    } finally {
      setBusy(null)
    }
  }

  async function submit() {
    if (!ready) return
    setBusy("submit")
    setError("")
    const failure = t(clone ? "msg.cloneFail" : "msg.createFail")
    try {
      const res = await fetch(clone ? "/api/clone" : "/api/new-project", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(clone ? { url: source, parent: folder } : { name: source, parent: folder }),
      })
      const data = (await res.json()) as { error?: string }
      if (!res.ok) {
        setError(errText(t, data.error) || failure)
        setBusy(null)
        return
      }
    } catch (err) {
      setError(`${failure} · ${String(err)}`)
      setBusy(null)
      return
    }
    onCreated(mode, source)
  }

  return (
    <Modal
      open
      centered
      rootClassName="rr-dialog"
      width={560}
      title={t(clone ? "add.clone" : "add.new")}
      okText={t(clone ? "modal.clone" : "modal.create")}
      cancelText={t("modal.cancel")}
      confirmLoading={busy === "submit"}
      okButtonProps={{ disabled: !ready, htmlType: "submit", form: "rr-project-form" }}
      cancelButtonProps={{ disabled: !!busy }}
      closable={{ "aria-label": t("common.close"), disabled: !!busy }}
      onCancel={() => {
        if (!busy) onClose()
      }}
      afterOpenChange={(open) => {
        if (open) firstField.current?.focus({ cursor: "end" })
      }}
    >
      <form id="rr-project-form" className="rr-form" onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}>
        <div className="rr-field">
          <label htmlFor={valueId}>{t(clone ? "clone.urlLabel" : "new.nameLabel")}</label>
          <Input
            id={valueId}
            ref={firstField}
            dir="ltr"
            autoComplete="off"
            spellCheck={false}
            value={value}
            disabled={!!busy}
            onChange={(e) => {
              setValue(e.target.value)
              setError("")
            }}
            placeholder={clone ? "https://github.com/user/repo.git" : "028-my-thing"}
          />
        </div>
        <div className="rr-field">
          <label htmlFor={parentId}>{t(clone ? "clone.parentLabel" : "new.parentLabel")}</label>
          <div className="rr-project-parent">
            <Input
              id={parentId}
              dir="ltr"
              spellCheck={false}
              value={parent}
              disabled={!!busy}
              onChange={(e) => {
                setParent(e.target.value)
                setError("")
              }}
              placeholder="D:\Projects"
            />
            {pickDirectory && <Button loading={busy === "pick"} disabled={busy === "submit"} onClick={browse}>{t("roots.pick")}</Button>}
          </div>
        </div>
        <div className="rr-target rr-project-preview">
          <span className="rr-hint">{t("project.destination")}</span>
          <output dir={destination ? "ltr" : "auto"} htmlFor={`${valueId} ${parentId}`}>
            {destination || t(clone ? "msg.fillUrlParent" : "msg.fillParentName")}
          </output>
          <span className="rr-hint">{t(clone ? "clone.hint" : "new.hint")}</span>
        </div>
        {error && <div className="rr-project-error" role="alert">{error}</div>}
      </form>
    </Modal>
  )
}
