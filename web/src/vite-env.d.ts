/// <reference types="vite/client" />

interface Window {
  repoRadarWindow?: {
    setTheme(mode: "dark" | "light"): void
    onTrayAction(lang: string, handle: (action: "settings" | "palette") => void): () => void
  }
}

interface Navigator {
  windowControlsOverlay?: EventTarget & { readonly visible: boolean }
}
