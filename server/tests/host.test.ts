import { serve } from "@hono/node-server"
import { request } from "node:http"
import { describe, expect, it } from "vitest"
import { createApi, hostAllowed } from "../src/routes"
import type { RepoStore } from "../src/store"

describe("synthetic API host boundary", () => {
  it("GET with untrusted Host and no Origin cannot disclose local repository metadata", async () => {
    const store = { list: () => [{ name: "fixture-private-repo" }] } as unknown as RepoStore
    const app = createApi(store, "unused-config.json", { boundPort: () => 8420 })
    // Static and later routes (including the real WebSocket upgrade) share the gate.
    app.get("/ws", c => c.text("fixture ws"))
    app.get("/index.html", c => c.text("fixture page"))
    const allowed = await app.request("/api/repos", { headers: { host: "127.0.0.1:8420" } })
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toEqual([{ name: "fixture-private-repo" }])
    const denied = await app.request("/api/repos", { headers: { host: "untrusted.example:8420" } })
    expect(denied.status).toBe(403)
    for (const path of ["/ws", "/index.html"]) {
      expect((await app.request(path, { headers: { host: "untrusted.example:8420" } })).status).toBe(403)
      expect((await app.request(path, { headers: { host: "localhost:8420" } })).status).toBe(200)
    }
  })

  it("enforces the same gate on the real HTTP adapter at its allocated port", async () => {
    let port = 0
    const store = { list: () => [{ name: "fixture-private-repo" }] } as unknown as RepoStore
    const app = createApi(store, "unused-config.json", { boundPort: () => port })
    // Start only the synthetic fixture, not Repo Radar's backend or its watchers.
    const listener = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, address => { port = address.port })
    try {
      if (!port) await new Promise<void>((resolve, reject) => {
        listener.once("listening", resolve)
        listener.once("error", reject)
      })
      const call = (host: string) => new Promise<number>((resolve, reject) => {
        const req = request({ hostname: "127.0.0.1", port, path: "/api/repos", headers: { host } }, res => {
          res.resume()
          res.once("end", () => resolve(res.statusCode ?? 0))
        })
        req.once("error", reject)
        req.end()
      })
      expect(await call(`127.0.0.1:${port}`)).toBe(200)
      expect(await call(`localhost:${port}`)).toBe(200)
      expect(await call(`untrusted.example:${port}`)).toBe(403)
    } finally {
      await new Promise<void>((resolve, reject) => listener.close(err => err ? reject(err) : resolve()))
    }
  })

  it("accepts only the bound loopback port and an explicitly enabled dev proxy", () => {
    for (const host of ["localhost:8420", "127.0.0.1:8420", "LOCALHOST:8420"]) expect(hostAllowed(host, 8420)).toBe(true)
    for (const host of ["localhost.evil.example:8420", "localhost:17420", "127.0.0.1:84200", "localhost:8420@evil.example", "localhost:5173", "127.0.0.1:5173", "localhost:8420,evil.example"]) {
      expect(hostAllowed(host, 8420)).toBe(false)
    }
    expect(hostAllowed("127.0.0.1:5173", 8420, true)).toBe(true)
    expect(hostAllowed("localhost:5174", 8420, true)).toBe(false)
    expect(hostAllowed("localhost", 80)).toBe(true)
    expect(hostAllowed("localhost", 8420)).toBe(false)
  })
})
