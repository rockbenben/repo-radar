# Brand artwork

`brand.svg` is the flat radar mark; `brand-small.svg` strengthens the ring and target for 16–32px. Both share the deep navy field, cyan sweep and amber target. The tray artwork remains colored for compatibility with the existing tray implementation.

Regenerate with the AiShort Skills **HTML Shot** 1.4.1+ CLI (`$skill` is its folder). Use a fresh temporary output directory and inspect before replacing the checked-in files; no custom renderer is needed.

```powershell
node "$skill/icons.mjs" scripts/brand.svg $out --preset electron --only ico --ico-frame 16=scripts/brand-small.svg --ico-frame 20=scripts/brand-small.svg --ico-frame 24=scripts/brand-small.svg --ico-frame 32=scripts/brand-small.svg --ico-frame 40=scripts/brand.svg --ico-frame 48=scripts/brand.svg --ico-frame 64=scripts/brand.svg --ico-frame 128=scripts/brand.svg --ico-frame 256=scripts/brand.svg --offline
node "$skill/render.mjs" scripts/brand.svg "$out/icon-512.png" --width 512 --height 512 --transparent --offline
node "$skill/render.mjs" scripts/brand.svg "$out/logo.png" --width 256 --height 256 --transparent --offline
node "$skill/render.mjs" scripts/brand-small.svg "$out/tray-icon.png" --width 16 --height 16 --transparent --offline
node "$skill/render.mjs" scripts/brand-small.svg "$out/tray-icon@2x.png" --width 32 --height 32 --transparent --offline
```

Copy `icon.ico`, `icon-512.png`, `tray-icon.png`, and `tray-icon@2x.png` into `scripts/`, and `logo.png` into `web/public/`. Render the existing social card after replacing the logo:

```powershell
node "$skill/render.mjs" web/public/og.html "$out/og-image.png" --width 1280 --height 640 --scale 1 --github-card --offline
```

Copy the inspected `og-image.png` into `web/public/`. `inspect.mjs --icon --ico-sizes 16,20,24,32,40,48,64,128,256` checks the ICO frames; review the small sizes on light and dark backgrounds as well as the 1280×640 social card.
