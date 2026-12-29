import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

test("release stage preserves a custom same-tag draft and falls back only when needed", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "radar-release-notes-"))
  try {
    const probe = `
      const mode = process.env.MODE
      let pages = 0
      globalThis.fetch = async (url, options) => {
        if (options.method && options.method !== 'GET') throw Error('Unexpected write')
        if (!url.startsWith('https://api.example.invalid/repos/fixture/radar/releases?')) throw Error('Unexpected endpoint')
        pages++
        if (mode === 'error') return new Response('unavailable', {status:503})
        if (mode === 'invalid-list') return Response.json({})
        const matching = {
          tag_name: 'v2.0.0', body: mode === 'blank' ? '  ' : 'Authored draft',
          draft: mode !== 'public', prerelease: mode === 'prerelease'
        }
        if (mode === 'pagination' && pages === 1) return Response.json(Array.from({length:100}, (_,i)=>({tag_name:'v1.0.'+i,body:'Old notes',draft:true})))
        if (mode === 'missing') return Response.json([{tag_name:'v1.0.0',body:'Another draft',draft:true}])
        return Response.json([matching])
      }
      await import(process.env.ENTRY)
      console.log(pages)
    `
    for (const mode of ["custom", "blank", "missing", "pagination", "public", "prerelease", "invalid-list", "error"]) {
      const output = path.join(root, `${mode}.txt`)
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
        cwd: root, encoding: "utf8",
        env: { ...process.env, ENTRY: new URL("./release-note-mode.mjs", import.meta.url).href, MODE: mode,
          GITHUB_API_URL: "https://api.example.invalid", GITHUB_REPOSITORY: "fixture/radar",
          GH_TOKEN: "test", TAG: "v2.0.0", GITHUB_OUTPUT: output },
      })
      const success = ["custom", "blank", "missing", "pagination"].includes(mode)
      assert.equal(result.status === 0, success, mode + result.stderr)
      if (success) {
        assert.equal(fs.readFileSync(output, "utf8"), `preserve=${["custom", "pagination"].includes(mode)}\n`)
        if (mode === "pagination") assert.equal(result.stdout.trim(), "2")
      } else {
        assert.equal(fs.existsSync(output), false)
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
