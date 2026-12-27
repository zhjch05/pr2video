/**
 * The recorder itself, in a real browser against a small page: run with
 * `PR2VIDEO_TEST_BROWSER=1` after `pnpm build` (it drives `dist/record.mjs`).
 */
import { spawn } from "node:child_process"
import { access, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { type SceneResult, sceneResultSchema } from "../src/result.ts"

const recorder = fileURLToPath(new URL("../dist/record.mjs", import.meta.url))
const rrweb = fileURLToPath(
  new URL("../../player/node_modules/rrweb/dist/rrweb.umd.min.cjs", import.meta.url),
)

const PAGE = `<!doctype html><title>Team</title><main>
<h1>Team</h1><p id="who"></p>
<ul><li>Ada <button onclick="say('Ada')">Edit</button></li>
<li>Grace <button onclick="say('Grace')">Edit</button></li></ul>
<label>Note <input id="note"></label><p role="status"></p>
<button id="ghost" style="visibility:hidden">Ghost</button></main>
<script>
const say = (n) => { document.querySelector('[role=status]').textContent = 'Editing ' + n }
who.textContent = localStorage.user || 'signed out'
console.log('ready')
if (location.search === '?tip') {
  const d = document.createElement('div'); d.setAttribute('role', 'dialog')
  d.innerHTML = 'New here? <button onclick="this.parentNode.remove()">Got it</button>'
  document.body.append(d)
}
</script>`

describe.runIf(process.env.PR2VIDEO_TEST_BROWSER === "1")("record.mjs", { timeout: 60_000 }, () => {
  let server: Server
  let base: string
  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url?.startsWith("/away")) response.writeHead(302, { location: "/login" }).end()
      else response.writeHead(200, { "content-type": "text/html" }).end(PAGE)
    })
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => {
    server.close()
  })

  async function record(scene: object, options: { side?: string; args?: Array<string> } = {}) {
    const dir = await mkdtemp(join(tmpdir(), "pr2video-record-"))
    const scenes = join(dir, "scenes.json")
    await writeFile(
      scenes,
      JSON.stringify({
        version: 1,
        title: "t",
        baseUrl: base,
        warmup: false,
        timeoutMs: 1_500,
        scenes: [{ id: "s", title: "s", url: "/", ...scene }],
      }),
    )
    const args = [recorder, "--scenes", scenes, "--out", dir, "--rrweb", rrweb]
    const child = spawn(
      process.execPath,
      [...args, "--side", options.side ?? "head", ...(options.args ?? [])],
      { stdio: ["ignore", "ignore", "pipe"] },
    )
    let stderr = ""
    child.stderr.on("data", (chunk) => {
      stderr += chunk
    })
    const code = await new Promise((done) => child.on("close", done))
    expect(stderr).toBe("")
    expect(code).toBe(0)
    const out = join(dir, "s")
    const result: SceneResult = sceneResultSchema.parse(
      JSON.parse(await readFile(join(out, "result.json"), "utf8")),
    )
    return { out, result, read: (name: string) => readFile(join(out, name), "utf8") }
  }

  it("finds an element within another, and records typed text before a checkpoint", async () => {
    const { result, read } = await record({
      steps: [
        { click: { role: "button", name: "Edit", within: { role: "listitem", nth: 1 } } },
        { fill: { label: "Note" }, value: "hello" },
        { checkpoint: "done", caption: "c", focus: { text: "Editing Grace" } },
      ],
    })
    expect(result).toMatchObject({ status: "shown", error: null, httpStatus: 200 })
    expect(result.checkpoints[0]).toMatchObject({ title: "Team", page: null })
    const typed = (JSON.parse(await read("events.json")) as Array<{ data?: { text?: string } }>)
      .map((e) => e.data?.text)
      .filter(Boolean)
    expect(typed).toContain("hello")
    expect(await read("console.log")).toContain("[log] ready")
  })

  it("starts signed in from a given session, and keeps what the page script answers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pr2video-auth-"))
    const state = join(dir, "ada.json")
    const localStorage = [{ name: "user", value: "ada" }]
    await writeFile(
      state,
      JSON.stringify({ cookies: [], origins: [{ origin: base, localStorage }] }),
    )
    await writeFile(join(dir, "page.js"), "({ who: document.querySelector('#who').textContent })")
    const { result, read } = await record(
      { role: "owner", steps: [{ checkpoint: "home", caption: "c" }] },
      { args: ["--auth", `owner=${state}`, "--page-script", join(dir, "page.js")] },
    )
    expect(result.checkpoints[0]?.page).toBe("home.page.json")
    expect(JSON.parse(await read("home.page.json"))).toEqual({ who: "ada" })
  })

  it("stops on the head when the app sends the scene elsewhere, and not on the base", async () => {
    const scene = {
      url: "/away",
      mustLand: true,
      steps: [{ checkpoint: "there", caption: "c" }],
    }
    const head = await record(scene)
    expect(head.result.status).toBe("not-reached")
    expect(head.result.error?.message).toBe(
      "the scene starts at /away, but the app sent the browser to /login",
    )
    expect(await head.read("stopped.txt")).toContain('heading "Team"')
    expect((await record(scene, { side: "base" })).result.status).toBe("shown")
  })

  it("closes a dialog the page opened with, only when asked", async () => {
    const steps = [{ checkpoint: "page", caption: "c", focus: { role: "dialog" } }]
    const kept = await record({ url: "/?tip", steps })
    expect(kept.result.status).toBe("shown")
    const closed = await record({ url: "/?tip", dismissDialogs: true, steps })
    expect(closed.result.status).toBe("not-reached")
  })

  it("tells a hidden element from a missing one, with the browser's own words", async () => {
    const { result, out } = await record({
      steps: [{ click: { css: "#ghost" } }, { checkpoint: "c", caption: "c" }],
    })
    expect(result.error?.message).toBe('click css="#ghost": found but never visible in 1.5s')
    expect(result.error?.detail).toContain("resolved to hidden")
    await access(join(out, "stopped.png"))
  })
})
