import { Modal } from "antd"
import { useT } from "../i18n"

const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent)
export const modifier = mac ? "⌘" : "Ctrl"
export const ariaModifier = mac ? "Meta" : "Control"

export function PaletteHints() {
  const t = useT()
  return (
    <div className="rr-palette-hint">
      <span><kbd dir="ltr">↑ ↓</kbd>{t("keys.select")}</span>
      <span><kbd>Enter</kbd>{t("card.openWith", { label: t("card.editor") })}</span>
      <span><kbd>Tab</kbd>{t("palette.more")}</span>
      <span><kbd>Esc</kbd>{t("common.close")}</span>
    </div>
  )
}

export function ShortcutHelp({ onClose }: { onClose: () => void }) {
  const t = useT()
  const groups = [
    { title: "repo-radar", rows: [
      [t("palette.title"), modifier, "K"],
      [t("settings.title"), modifier, ","],
      [t("keys.title"), modifier, "/"],
      [t("keys.zoom"), modifier, "+ / − / 0"],
      [t("common.close"), "Esc"],
    ] },
    { title: t("nav.board"), rows: [
      [t("bar.search"), "/"],
      [t("menu.detail"), "Enter"],
      [t("palette.more"), "Shift", "F10"],
    ] },
    { title: t("menu.detail"), rows: [[t("detail.commit"), modifier, "Enter"]] },
  ]
  return (
    <Modal open centered rootClassName="rr-dialog" width={520} title={t("keys.title")} footer={null} onCancel={onClose}
      closable={{ "aria-label": t("common.close") }}>
      <div className="rr-shortcuts">
        {groups.map(group => (
          <section key={group.title}>
            <h3>{group.title}</h3>
            {group.rows.map(([label, ...keys]) => (
              <div className="rr-key-row" key={label}>
                <span>{label}</span>
                <span dir="ltr">{keys.map(key => <kbd key={key}>{key}</kbd>)}</span>
              </div>
            ))}
          </section>
        ))}
        <section><h3>{t("palette.title")}</h3><PaletteHints /></section>
      </div>
    </Modal>
  )
}
