import { contextBridge, ipcRenderer } from "electron"
import { TITLE_BAR_THEME } from "./titlebar"

contextBridge.exposeInMainWorld("repoRadarWindow", {
  onTrayAction: (lang: string, handle: (action: "settings" | "palette") => void) => {
    const receive = (_event: Electron.IpcRendererEvent, action: unknown) => {
      if (action === "settings" || action === "palette") handle(action)
    }
    ipcRenderer.on("repo-radar:tray-action", receive)
    ipcRenderer.send("repo-radar:tray-ready", lang)
    return () => { ipcRenderer.removeListener("repo-radar:tray-action", receive) }
  },
  setTheme: (mode: "dark" | "light") => ipcRenderer.send(TITLE_BAR_THEME, mode),
})
