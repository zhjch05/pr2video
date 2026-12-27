/**
 * The recorder: runs INSIDE the sandbox under plain node, with Playwright and
 * rrweb from /opt/pr2video. For each scene it opens a fresh browser context
 * (signed in as the scene's role), starts rrweb on the app's origin, performs
 * the steps at a person's pace, and at each checkpoint centres the focus,
 * reads where the focus and marks are (box and rrweb node id), and takes a
 * screenshot. A step that fails ends the scene there: what was recorded is
 * kept, and the result says where and why.
 *
 *   node record.mjs --scenes scenes.json --side head --out <dir> [--only <id,id>] [--rrweb <umd>]
 *   node record.mjs --scenes scenes.json --out <dir> --probe <url> [--role r] [--find <json>]...
 *
 * For a program that runs the recorder itself:
 *
 *   --auth role=<storage state json>   the role is already signed in; its steps are not run
 *   --page-script <file.js>            an expression evaluated in the page right before each
 *                                      checkpoint's screenshot; its value is kept as JSON
 *
 * `--probe` records nothing: it opens one page (signed in as the role) and
 * writes `probe.json` (what each `--find` locator matches, or an outline of the
 * page's headings, controls and fields) and `probe.png`.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { parseArgs } from "node:util"

import { type Browser, type BrowserContext, chromium, type Locator, type Page } from "playwright"

import type { RecordedCheckpoint, SceneResult } from "./result.ts"
import {
  type Action,
  type Checkpoint,
  isCheckpoint,
  type Locator as LocatorSpec,
  locatorSchema,
  type Scene,
  type ScenesFile,
  scenesFileSchema,
} from "./scenes.ts"

/**
 * The browser's locale, fixed so a native control (a date field) reads the
 * same here and when the player draws it for an MP4.
 */
const LOCALE = "en-US"
/** A beat between steps, so the recording reads as a person using the app. */
const STEP_PAUSE_MS = 500
/** The recording keeps going this long after a checkpoint's screenshot. */
const AFTER_SHOT_MS = 700
const SETTLE_MS = 5_000

const { values } = parseArgs({
  options: {
    scenes: { type: "string" },
    side: { type: "string", default: "head" },
    out: { type: "string" },
    only: { type: "string" },
    rrweb: { type: "string" },
    probe: { type: "string" },
    role: { type: "string" },
    find: { type: "string", multiple: true },
    auth: { type: "string", multiple: true },
    "page-script": { type: "string" },
  },
})
if (!values.scenes || !values.out) throw new Error("usage: record --scenes <file> --out <dir>")
const side = values.side === "base" ? "base" : "head"
const out = values.out
const rrwebPath =
  values.rrweb ??
  join(dirname(createRequire(import.meta.url).resolve("rrweb")), "rrweb.umd.min.cjs")

const file: ScenesFile = scenesFileSchema.parse(JSON.parse(await readFile(values.scenes, "utf8")))
const origin = new URL(file.baseUrl).origin
const pageScript = values["page-script"] ? await readFile(values["page-script"], "utf8") : null
/** Every context alike: a sandbox's certificate is its own, and a copy button may copy. */
const CONTEXT = {
  locale: LOCALE,
  ignoreHTTPSErrors: true,
  permissions: ["clipboard-read", "clipboard-write"],
}
/**
 * How long a step waits for its element before the scene stops. On the base
 * a scene often stops on purpose, at something the pull request adds: waiting
 * the head's full timeout for each of those cost minutes, so the base waits at
 * most 8s (its pages were warmed up already).
 */
const STEP_TIMEOUT_MS = side === "base" ? Math.min(file.timeoutMs, 8_000) : file.timeoutMs
/** A first visit to a page a dev server has not compiled yet. */
const WARMUP_TIMEOUT_MS = 120_000

function log(line: string) {
  console.log(`[record ${side}] ${line}`)
}

/** Starts rrweb on the app's origin and streams events out. Self-contained: it runs in the page. */
function startRecording(appOrigin: string): void {
  if (location.origin !== appOrigin) return
  const w = window as unknown as {
    __rrwebStarted?: boolean
    __rrwebFlushNow?: () => void
    __rrwebPush?: (batch: Array<unknown>) => void
    rrweb?: { record: (options: Record<string, unknown>) => void }
  }
  if (w.__rrwebStarted || !w.rrweb) return
  w.__rrwebStarted = true
  const buffer: Array<unknown> = []
  w.__rrwebFlushNow = () => {
    if (buffer.length) w.__rrwebPush?.(buffer.splice(0, buffer.length))
  }
  w.rrweb.record({
    emit: (event: unknown) => buffer.push(event),
    inlineStylesheet: true,
    inlineImages: true,
    collectFonts: true,
    // Charts and other canvases: a picture of each, twice a second while it
    // changes, so the replay shows what the screenshot shows.
    recordCanvas: true,
    dataURLOptions: { type: "image/webp", quality: 0.7 },
    maskInputOptions: { password: true },
    // Input sampling stays "all": "last" records a field's value only on
    // `change` (when it loses focus), so text typed before a checkpoint
    // was missing from the replay.
    sampling: { mousemove: 40, scroll: 120, canvas: 2 },
  })
  setInterval(() => w.__rrwebFlushNow?.(), 250)
  addEventListener("pagehide", () => w.__rrwebFlushNow?.(), true)
}

function describe(spec: LocatorSpec): string {
  const [key, value] = Object.entries(spec).find(
    ([k]) => !["exact", "nth", "name", "within"].includes(k),
  ) ?? ["?", "?"]
  const inside = spec.within ? ` within ${describe(spec.within)}` : ""
  return `${key}=${JSON.stringify(value)}${spec.name ? ` name=${JSON.stringify(spec.name)}` : ""}${spec.nth !== undefined ? ` nth=${spec.nth}` : ""}${inside}`
}

/** One step as a reader would name it: `fill label="Email"`, `goto /settings`. */
function describeAction(action: Action): string {
  const [verb, target] = Object.entries(action)[0] ?? ["step", ""]
  if (target && typeof target === "object") return `${verb} ${describe(target as LocatorSpec)}`
  return `${verb} ${target}`
}

/**
 * Why a step failed, in the scene's terms: Playwright names its own call
 * (a `fill` waits through `locator.click`), so a time-out says which element
 * was never found instead.
 */
function stepFailure(action: Action, cause: Error): string {
  const first = cause.message.split("\n")[0] ?? "failed"
  const target = Object.values(action)[0]
  const timedOut = cause.name === "TimeoutError" || /Timeout \d+ms exceeded/.test(first)
  if (timedOut && target && typeof target === "object") {
    const ms = /Timeout (\d+)ms/.exec(first)?.[1]
    const within = ms ? ` in ${Number(ms) / 1000}s` : ""
    // Playwright's call log says when something else took the click: a
    // dialog, a cookie banner, an overlay still fading out.
    const cover = /<([^>]{1,120})>[^\n]*intercepts pointer events/.exec(cause.message)?.[1]
    if (cover)
      return `${describeAction(action)}: covered by <${cover}>${within} (a dialog or overlay is in the way: close it in a step, or in the role's sign-in steps)`
    if (/element is not visible|resolved to hidden/.test(cause.message))
      return `${describeAction(action)}: found but never visible${within}`
    return `${describeAction(action)}: not found on the page${within}`
  }
  return `${describeAction(action)}: ${first}`
}

function locate(page: Page, spec: LocatorSpec): Locator {
  const found = locateAll(page, spec)
  return spec.nth !== undefined ? found.nth(spec.nth) : found.first()
}

/** Every element the spec matches, before `nth` (or the first) picks one. */
function locateAll(page: Page, spec: LocatorSpec): Locator {
  const exact = spec.exact
  const root = spec.within ? locate(page, spec.within) : page
  let found: Locator
  if (spec.role)
    found = root.getByRole(spec.role as Parameters<Page["getByRole"]>[0], {
      ...(spec.name !== undefined ? { name: spec.name } : {}),
      ...(exact !== undefined ? { exact } : {}),
    })
  else if (spec.label !== undefined)
    found = root.getByLabel(spec.label, exact !== undefined ? { exact } : {})
  else if (spec.text !== undefined)
    found = root.getByText(spec.text, exact !== undefined ? { exact } : {})
  else if (spec.placeholder !== undefined)
    found = root.getByPlaceholder(spec.placeholder, exact !== undefined ? { exact } : {})
  else if (spec.testId !== undefined) found = root.getByTestId(spec.testId)
  else found = root.locator(spec.css ?? "html")
  return found
}

/**
 * What may make a focus or mark land on the wrong thing: a locator that
 * matches several elements (the first is used), or one that sits off-screen.
 */
async function notesFor(
  page: Page,
  spec: LocatorSpec,
  measured: { box: { y: number; height: number } } | null,
): Promise<Array<string>> {
  const notes: Array<string> = []
  if (spec.nth === undefined) {
    const count = await locateAll(page, spec)
      .count()
      .catch(() => 1)
    if (count > 1)
      notes.push(
        `${describe(spec)} matches ${count} elements; the first was used (add nth, or a narrower locator)`,
      )
  }
  const view = page.viewportSize()
  if (
    measured &&
    view &&
    (measured.box.y + measured.box.height <= 0 || measured.box.y >= view.height)
  )
    notes.push(
      `${describe(spec)} is off-screen (y ${Math.round(measured.box.y)} in a ${view.height}px view)`,
    )
  return notes
}

async function settle(page: Page) {
  await page.waitForLoadState("networkidle", { timeout: SETTLE_MS }).catch(() => undefined)
}

function absolute(url: string): string {
  return new URL(url, file.baseUrl).href
}

async function perform(page: Page, action: Action) {
  const timeout = STEP_TIMEOUT_MS
  if ("goto" in action) {
    await page.goto(absolute(action.goto), { waitUntil: "load", timeout: 30_000 })
    await settle(page)
  } else if ("click" in action) {
    const target = locate(page, action.click)
    await target.waitFor({ state: "visible", timeout })
    await glideTo(page, target)
    await target.click({ timeout })
    await settle(page)
  } else if ("hover" in action) await locate(page, action.hover).hover({ timeout })
  else if ("fill" in action) {
    const field = locate(page, action.fill)
    await field.click({ timeout })
    await field.fill("", { timeout })
    // Typed, not pasted: the recording shows the text arrive.
    await field.pressSequentially(action.value, {
      delay: 35,
      timeout: timeout + action.value.length * 50,
    })
  } else if ("select" in action)
    await locate(page, action.select).selectOption(action.value, { timeout })
  else if ("check" in action) await locate(page, action.check).check({ timeout })
  else if ("uncheck" in action) await locate(page, action.uncheck).uncheck({ timeout })
  else if ("press" in action) {
    for (let i = 0; i < (action.times ?? 1); i++) {
      // A beat between repeats, so the replay shows each one.
      if (i) await page.waitForTimeout(120)
      if (action.on) await locate(page, action.on).press(action.press, { timeout })
      else await page.keyboard.press(action.press)
    }
    await settle(page)
  } else if ("waitFor" in action)
    await locate(page, action.waitFor).waitFor({ state: "visible", timeout })
  else if ("wait" in action) await page.waitForTimeout(action.wait)
  else if ("scrollTo" in action) await centre(locate(page, action.scrollTo))
}

/** Moves the pointer to `target` as a hand would, so the replay shows what is about to be clicked. */
async function glideTo(page: Page, target: Locator) {
  await target.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => undefined)
  const box = await target.boundingBox().catch(() => null)
  if (!box) return
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 22 })
  await page.waitForTimeout(110)
}

const DIALOGS = "[role=dialog]:visible, [role=alertdialog]:visible, dialog[open]:visible"

/**
 * Closes what an app opens over a page as it loads: Escape first (it changes
 * nothing), then a button that says it closes. One that stays is filmed.
 */
async function dismissDialogs(page: Page) {
  for (let i = 0; i < 3; i++) {
    const dialog = page.locator(DIALOGS).first()
    const became = (state: "visible" | "hidden", timeout: number) =>
      dialog.waitFor({ state, timeout }).then(
        () => true,
        () => false,
      )
    if (!(await became("visible", i ? 500 : 1_500))) return
    await page.keyboard.press("Escape")
    if (await became("hidden", 1_000)) continue
    const button = dialog
      .getByRole("button", {
        name: /^(got it|close|dismiss|no,? thanks|not now|maybe later|skip|ok(ay)?|×|✕)$/i,
      })
      .first()
    if (!(await button.isVisible())) return
    await button.click({ timeout: 2_000 }).catch(() => undefined)
    await became("hidden", 2_000)
  }
}

/** Refuses a scene the app sent elsewhere: a sign-in page, a home page, a profile to complete. */
function checkLanded(page: Page, scene: Scene) {
  const strip = (url: string) => new URL(url).pathname.replace(/\/+$/, "") || "/"
  const start = strip(absolute(scene.url))
  const landed = strip(page.url())
  if (landed !== start && !landed.startsWith(start === "/" ? "/" : `${start}/`))
    throw new Error(`the scene starts at ${start}, but the app sent the browser to ${landed}`)
}

/** What is on the page, as text: open dialogs first, since they cover the rest. */
async function outlineOf(page: Page): Promise<string> {
  const read = (target: Locator) => target.ariaSnapshot({ timeout: 2_000 }).catch(() => "")
  const parts: Array<string> = []
  const dialogs = page.locator(DIALOGS)
  for (let i = 0; i < Math.min(await dialogs.count().catch(() => 0), 3); i++) {
    const text = await read(dialogs.nth(i))
    if (text) parts.push(`OPEN DIALOG (covers the page):\n${text}`)
  }
  const main = page.locator("main").first()
  parts.push(await read((await main.count().catch(() => 0)) ? main : page.locator("body")))
  return parts.filter(Boolean).join("\n\n").slice(0, 20_000)
}

async function centre(target: Locator) {
  await target.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS })
  await target.evaluate((el) =>
    el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }),
  )
}

/**
 * Where `target` is now: its box in viewport pixels and its rrweb node id. A
 * form field drawn inside a styled frame (a bordered wrapper with padding,
 * common in component libraries) is measured by that frame, which is what the
 * viewer sees as the field.
 */
async function measure(target: Locator) {
  return target.evaluate((field) => {
    // A visible border or shadow: what a viewer sees as the box of a field.
    const framed = (node: Element) => {
      const style = getComputedStyle(node)
      if (style.boxShadow !== "none") return true
      return ["top", "right", "bottom", "left"].some(
        (side) =>
          Number.parseFloat(style.getPropertyValue(`border-${side}-width`)) > 0 &&
          !/rgba\(\s*0,\s*0,\s*0,\s*0\s*\)|transparent/.test(
            style.getPropertyValue(`border-${side}-color`),
          ),
      )
    }
    let el: Element = field
    if (field.matches("input, textarea, select") && !framed(field)) {
      const own = field.getBoundingClientRect()
      let up = field.parentElement
      for (let level = 0; up && level < 3; level++, up = up.parentElement) {
        const r = up.getBoundingClientRect()
        const contains =
          r.x <= own.x + 0.5 &&
          r.right >= own.right - 0.5 &&
          r.y <= own.y + 0.5 &&
          r.bottom >= own.bottom - 0.5
        const slack = Math.max(own.x - r.x, r.right - own.right, own.y - r.y, r.bottom - own.bottom)
        if (!contains || slack > 24) break
        if (framed(up)) {
          el = up
          break
        }
      }
    }
    const rect = el.getBoundingClientRect()
    const mirror = (
      window as unknown as { rrweb?: { record?: { mirror?: { getId(n: Node): number } } } }
    ).rrweb?.record?.mirror
    const id = mirror?.getId(el) ?? -1
    return {
      box: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      node: id > 0 ? id : null,
    }
  })
}

/** The sign-in pages roles start from: a head checkpoint there means the scene was signed out. */
const signInPaths = new Set<string>()

/** The page a role's sign-in starts on: its first `goto`. */
function signInPage(steps: ReadonlyArray<Action>): string | null {
  for (const step of steps) if ("goto" in step) return step.goto
  return null
}

function samePath(url: string, path: string): boolean {
  const strip = (p: string) => p.replace(/\/$/, "")
  return strip(new URL(url).pathname) === strip(new URL(absolute(path)).pathname)
}

class SignInError extends Error {
  readonly screenshot: string | null
  constructor(message: string, screenshot: string | null) {
    super(message)
    this.screenshot = screenshot
  }
}

async function signIn(browser: Browser, role: string): Promise<string> {
  const steps = file.roles[role]?.steps ?? []
  const context = await browser.newContext({ ...CONTEXT, viewport: file.viewport })
  const page = await context.newPage()
  try {
    await page.goto(file.baseUrl, { waitUntil: "load", timeout: WARMUP_TIMEOUT_MS })
    for (const [i, step] of steps.entries()) {
      try {
        await perform(page, step)
      } catch (error) {
        const shot = `.auth-${role}-stopped.png`
        const saved = await page
          .screenshot({ path: join(out, shot) })
          .then(() => shot)
          .catch(() => null)
        throw new SignInError(
          `signing in as ${role} failed at step ${i + 1} (on ${page.url()}): ${(error as Error).message.split("\n")[0]}`,
          saved,
        )
      }
    }
    await settle(page)
    // A last waitFor that the sign-in page also shows passes before anyone is
    // signed in, and every scene is then filmed signed out.
    const signInPath = signInPage(steps)
    if (signInPath && samePath(page.url(), signInPath)) {
      const shot = `.auth-${role}-stopped.png`
      const saved = await page
        .screenshot({ path: join(out, shot) })
        .then(() => shot)
        .catch(() => null)
      throw new SignInError(
        `signing in as ${role} ended still on the sign-in page (${page.url()}): its last step passed before signing in finished; wait for something only a signed-in page shows (a "Log out" button, the user's name)`,
        saved,
      )
    }
    if (signInPath) signInPaths.add(new URL(absolute(signInPath)).pathname.replace(/\/$/, ""))
    await rm(join(out, `.auth-${role}-stopped.png`), { force: true })
    const path = join(out, `.auth-${role}.json`)
    await context.storageState({ path })
    return path
  } finally {
    await context.close()
  }
}

async function recordScene(
  browser: Browser,
  scene: Scene,
  auth: Map<string, string>,
): Promise<SceneResult> {
  const dir = join(out, scene.id)
  await mkdir(dir, { recursive: true })
  // Left from an earlier recording, these would read as this one's.
  for (const old of ["stopped.png", "stopped.txt", "console.log"])
    await rm(join(dir, old), { force: true })
  log(`${scene.id}: recording (${scene.steps.filter(isCheckpoint).length} checkpoint(s))`)
  const storageState = scene.role ? auth.get(scene.role) : undefined
  const viewport = scene.viewport ?? file.viewport
  const context: BrowserContext = await browser.newContext({
    ...CONTEXT,
    viewport,
    // The app's Content-Security-Policy is for its users, not the recorder:
    // a strict one blocks the worker rrweb pictures canvases with (charts
    // replayed blank), and can block its other scripts.
    bypassCSP: true,
    ...(storageState ? { storageState } : {}),
  })
  const events: Array<{ timestamp: number }> = []
  await context.exposeBinding("__rrwebPush", (_source, batch: Array<{ timestamp: number }>) => {
    events.push(...batch)
  })
  await context.addInitScript({ path: rrwebPath })
  await context.addInitScript(startRecording, origin)
  const page = await context.newPage()
  const flush = () =>
    page
      .evaluate(() => (window as unknown as { __rrwebFlushNow?: () => void }).__rrwebFlushNow?.())
      .catch(() => undefined)
  let httpStatus: number | null = null
  page.on("response", (response) => {
    if (response.request().isNavigationRequest() && response.frame() === page.mainFrame())
      httpStatus = response.status()
  })
  const consoleLines: Array<string> = []
  page.on("console", (message) => consoleLines.push(`[${message.type()}] ${message.text()}`))
  page.on("pageerror", (thrown) => consoleLines.push(`[pageerror] ${thrown.message}`))
  const raw: Array<Omit<RecordedCheckpoint, "atMs" | "shotMs"> & { at: number; shot: number }> = []
  let error: SceneResult["error"] = null
  const total = scene.steps.filter(isCheckpoint).length

  // Wall time, for the log: the recording's own length (durationMs) leaves
  // out a wait on a page that did not change, such as a base's 404.
  const began = Date.now()
  /** Where it stopped, with the page as it was: a picture and its outline. */
  const stopped = async (step: number, message: string, cause: Error) => {
    const screenshot = await page
      .screenshot({ path: join(dir, "stopped.png") })
      .then(() => "stopped.png")
      .catch(() => null)
    const outline = await outlineOf(page).catch(() => "")
    if (outline) await writeFile(join(dir, "stopped.txt"), outline)
    return {
      step,
      message,
      url: page.url(),
      screenshot,
      outline: outline ? "stopped.txt" : null,
      detail: cause.message.slice(0, 4_000),
    }
  }
  try {
    await page.mouse.move(24, 24)
    await page.goto(absolute(scene.url), { waitUntil: "load", timeout: 30_000 })
    await settle(page)
    if (scene.mustLand && side === "head") checkLanded(page, scene)
    if (scene.dismissDialogs) await dismissDialogs(page)
    await page.waitForTimeout(STEP_PAUSE_MS)
    for (const [i, step] of scene.steps.entries()) {
      try {
        if (file.sceneTimeoutMs && Date.now() - began > file.sceneTimeoutMs)
          throw new Error(`the scene ran longer than ${file.sceneTimeoutMs / 1000}s`)
        if (isCheckpoint(step)) raw.push(await checkpoint(page, scene, step, flush))
        else {
          await perform(page, step)
          await page.waitForTimeout(STEP_PAUSE_MS)
        }
      } catch (cause) {
        error = await stopped(
          i,
          isCheckpoint(step)
            ? ((cause as Error).message.split("\n")[0] ?? "failed")
            : stepFailure(step, cause as Error),
          cause as Error,
        )
        log(`${scene.id}: stopped at step ${i + 1}: ${error.message}`)
        break
      }
    }
    await page.waitForTimeout(AFTER_SHOT_MS)
  } catch (cause) {
    error = await stopped(-1, (cause as Error).message.split("\n")[0] ?? "failed", cause as Error)
    log(`${scene.id}: could not open ${scene.url}: ${error.message}`)
  }
  await flush()
  let json = await inlineFonts(context, JSON.stringify(events))
  const sprites = await spriteEvent(context, json, events.at(-1)?.timestamp ?? Date.now())
  if (sprites) json = `${json.slice(0, -1)}${json.length > 2 ? "," : ""}${JSON.stringify(sprites)}]`
  await context.close()

  const start = events[0]?.timestamp ?? Date.now()
  const end = events.at(-1)?.timestamp ?? start
  await writeFile(join(dir, "events.json"), json)
  if (consoleLines.length)
    await writeFile(join(dir, "console.log"), consoleLines.join("\n").slice(0, 500_000))
  const checkpoints = raw.map(({ at, shot, ...rest }) => ({
    ...rest,
    atMs: Math.max(0, at - start),
    shotMs: Math.max(0, shot - start),
  }))
  const result: SceneResult = {
    scene: scene.id,
    side,
    status: checkpoints.length === total ? "shown" : checkpoints.length ? "partly" : "not-reached",
    viewport,
    durationMs: end - start,
    checkpoints,
    error,
    httpStatus,
    events: "events.json",
  }
  await writeFile(join(dir, "result.json"), `${JSON.stringify(result, null, 2)}\n`)
  log(
    `${scene.id}: ${result.status} (${checkpoints.length}/${total} checkpoints, ${((Date.now() - began) / 1000).toFixed(1)}s)`,
  )
  return result
}

async function checkpoint(
  page: Page,
  scene: Scene,
  step: Checkpoint,
  flush: () => Promise<unknown>,
) {
  await settle(page)
  if (
    side === "head" &&
    scene.role &&
    signInPaths.has(new URL(page.url()).pathname.replace(/\/$/, ""))
  )
    throw new Error(
      `checkpoint ${step.checkpoint} is on the sign-in page (${page.url()}): the scene was signed out or sent back to sign in`,
    )
  const missing: Array<string> = []
  let focus: RecordedCheckpoint["focus"] = null
  if (step.focus) {
    const target = locate(page, step.focus)
    try {
      await centre(target)
      await page.waitForTimeout(300)
      focus = await measure(target)
    } catch {
      // On the head the focus must be there: the scene missed its page.
      if (side === "head") {
        const count = await locateAll(page, step.focus)
          .count()
          .catch(() => 0)
        throw new Error(
          count
            ? `checkpoint ${step.checkpoint}: focus ${describe(step.focus)} matches ${count} element(s) but none is visible (a hidden copy, a collapsed panel?): check it with \`pr2video probe\``
            : `checkpoint ${step.checkpoint}: focus ${describe(step.focus)} matches nothing on ${page.url()}`,
        )
      }
      missing.push(describe(step.focus))
    }
  }
  if (!step.focus && step.marks[0]) {
    // No focus to centre: bring the first mark into view if it is not, so a
    // mark is never drawn on something off-screen.
    const first = locate(page, step.marks[0].locator)
    const box = await first.boundingBox().catch(() => null)
    const view = page.viewportSize()
    if (box && view && (box.y < 0 || box.y + box.height > view.height)) {
      await centre(first).catch(() => undefined)
      await page.waitForTimeout(300)
    }
  }
  // A menu or dialog still opening would be measured mid-flight, and its
  // outline drawn where it was: wait (briefly) for finite animations to end.
  await page
    .waitForFunction(
      () =>
        document
          .getAnimations()
          .every(
            (a) =>
              a.playState !== "running" ||
              a.effect?.getComputedTiming().iterations === Number.POSITIVE_INFINITY,
          ),
      null,
      { timeout: 2_000, polling: 50 },
    )
    .catch(() => undefined)
  // Measured again once still (only when it was found: a missing one would wait out a timeout).
  if (step.focus && focus) focus = await measure(locate(page, step.focus)).catch(() => focus)
  const at = Date.now()
  const notes: Array<string> = step.focus ? await notesFor(page, step.focus, focus) : []
  const marks: RecordedCheckpoint["marks"] = []
  for (const mark of step.marks) {
    const target = locate(page, mark.locator)
    if (!(await target.isVisible().catch(() => false))) {
      missing.push(describe(mark.locator))
      continue
    }
    const measured = await measure(target)
    notes.push(...(await notesFor(page, mark.locator, measured)))
    marks.push({ ...measured, tone: mark.tone, label: mark.label })
  }
  for (const note of notes) log(`${scene.id} ${step.checkpoint}: note: ${note}`)
  for (const gone of missing) log(`${scene.id} ${step.checkpoint}: missing: ${gone}`)
  // On the head the marks are what the caption names: none of them there, and
  // no focus to say otherwise, is a scene on the wrong page.
  if (side === "head" && !step.focus && step.marks.length > 0 && marks.length === 0)
    throw new Error(
      `checkpoint ${step.checkpoint}: none of its marks are on the page (${missing.join("; ")}) at ${page.url()}: is it the right page?`,
    )
  await flush()
  let answered: string | null = null
  if (pageScript) {
    const value = await page.evaluate(pageScript).catch((cause: Error) => {
      log(`${scene.id} ${step.checkpoint}: page script: ${cause.message.split("\n")[0]}`)
      return undefined
    })
    if (value !== undefined) {
      answered = `${step.checkpoint}.page.json`
      await writeFile(join(out, scene.id, answered), JSON.stringify(value))
    }
  }
  const shot = Date.now()
  const screenshot = `${step.checkpoint}.png`
  await page.screenshot({ path: join(out, scene.id, screenshot) })
  await page.waitForTimeout(AFTER_SHOT_MS)
  return {
    checkpoint: step.checkpoint,
    at,
    shot,
    url: page.url(),
    focus,
    marks,
    missing,
    notes,
    screenshot,
    title: await page.title().catch(() => ""),
    page: answered,
  }
}

const FONT_URL = /https?:\/\/[^"'()\\\s]+?\.(?:woff2|woff|ttf|otf|eot)(?:\?[^"'()\\\s]*)?/g
const FONT_TYPES: Record<string, string> = {
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
  eot: "application/vnd.ms-fontobject",
}
/** At most this much font data per recording, so one icon set never bloats the tour. */
const MAX_FONT_BYTES = 6_000_000

/**
 * The fonts the recorded stylesheets point at, inlined as data URLs. rrweb
 * inlines stylesheets but leaves their `url(...)` pointing at the app, which
 * the replay - on another origin, offline - cannot reach: icon fonts showed as
 * empty squares. Fetched through the context while the app still answers.
 */
async function inlineFonts(context: BrowserContext, json: string): Promise<string> {
  const urls = [...new Set(json.match(FONT_URL) ?? [])]
  let total = 0
  const replacements = new Map<string, string>()
  for (const url of urls) {
    try {
      const response = await context.request.get(url, { timeout: 15_000 })
      if (!response.ok()) continue
      const body = await response.body()
      if (total + body.length > MAX_FONT_BYTES) continue
      total += body.length
      const extension = (new URL(url).pathname.split(".").pop() ?? "").toLowerCase()
      replacements.set(
        url,
        `data:${FONT_TYPES[extension] ?? "font/woff2"};base64,${body.toString("base64")}`,
      )
    } catch {
      // Unreachable: the replay falls back to the page's other fonts.
    }
  }
  if (replacements.size) log(`inlined ${replacements.size} font(s), ${(total / 1e6).toFixed(1)} MB`)
  return replacements.size ? json.replace(FONT_URL, (url) => replacements.get(url) ?? url) : json
}

/** The tag of the custom rrweb event that carries a recording's SVG sprite files. */
export const SPRITES_TAG = "pr2video-sprites"
/** `<use href="https://app/icons.svg?v=1#plus">`: an icon drawn from a sprite file on the app. */
const SPRITE_HREF = /"(?:xlink:)?href":"(https?:\/\/[^"#]+)#[^"]+"/g
const MAX_SPRITE_BYTES = 2 * 1024 * 1024

/**
 * The SVG sprite files the recording's `<use>` icons point at, fetched while
 * the app still answers. The replay cannot reach the app, so those icons were
 * blank; the player puts these files' symbols into the replay instead. They
 * travel as one custom rrweb event at the end of the recording.
 */
async function spriteEvent(
  context: BrowserContext,
  json: string,
  timestamp: number,
): Promise<{
  type: 5
  timestamp: number
  data: { tag: string; payload: Record<string, string> }
} | null> {
  const urls = [...new Set([...json.matchAll(SPRITE_HREF)].map((m) => m[1] ?? ""))].filter(Boolean)
  const sprites: Record<string, string> = {}
  let total = 0
  for (const url of urls) {
    try {
      const response = await context.request.get(url, { timeout: 15_000 })
      if (!response.ok()) continue
      const text = await response.text()
      if (!text.includes("<svg") || total + text.length > MAX_SPRITE_BYTES) continue
      total += text.length
      sprites[url] = text
    } catch {
      // Unreachable: those icons stay blank.
    }
  }
  if (!Object.keys(sprites).length) return null
  log(`kept ${Object.keys(sprites).length} SVG sprite file(s), ${(total / 1e3).toFixed(0)} KB`)
  return { type: 5, timestamp, data: { tag: SPRITES_TAG, payload: sprites } }
}

/**
 * Opens each scene's page once, unrecorded (signed in as its role): a dev
 * server compiles a page on its first visit, which can take longer than a step waits.
 */
async function warmUp(browser: Browser, scenes: ReadonlyArray<Scene>, auth: Map<string, string>) {
  const seen = new Set<string>()
  for (const scene of scenes) {
    const key = `${scene.role ?? ""} ${absolute(scene.url)}`
    if (seen.has(key)) continue
    seen.add(key)
    const storageState = scene.role ? auth.get(scene.role) : undefined
    const context = await browser.newContext({
      ...CONTEXT,
      viewport: scene.viewport ?? file.viewport,
      ...(storageState ? { storageState } : {}),
    })
    const page = await context.newPage()
    const started = Date.now()
    await page
      .goto(absolute(scene.url), { waitUntil: "load", timeout: WARMUP_TIMEOUT_MS })
      .then(() => settle(page))
      .catch((error: Error) => log(`warm-up of ${scene.url}: ${error.message.split("\n")[0]}`))
    await context.close()
    log(`warmed ${scene.url} in ${((Date.now() - started) / 1000).toFixed(1)}s`)
  }
}

/** One element a probe found: where it is and what it says. */
type ProbeMatch = {
  visible: boolean
  box: { x: number; y: number; width: number; height: number } | null
  tag: string
  text: string
}

/**
 * The page's headings, controls and fields as a person sees them, each with
 * the role and name a locator would use. Self-contained: it runs in the page.
 */
function pageOutline(): Array<{ role: string; name: string; testId: string | null }> {
  const items: Array<{ role: string; name: string; testId: string | null }> = []
  const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, 60)
  const implicit: Record<string, string> = {
    a: "link",
    button: "button",
    select: "combobox",
    textarea: "textbox",
    h1: "heading",
    h2: "heading",
    h3: "heading",
  }
  const selector =
    "h1,h2,h3,button,a[href],input:not([type=hidden]),select,textarea,[role=button],[role=tab],[role=link],[role=checkbox],[role=switch],[role=menuitem],[role=combobox],[data-testid]"
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
    const rect = el.getBoundingClientRect()
    if (!rect.width || !rect.height || getComputedStyle(el).visibility === "hidden") continue
    const tag = el.tagName.toLowerCase()
    const input = el as HTMLInputElement
    const role =
      el.getAttribute("role") ??
      implicit[tag] ??
      (tag === "input"
        ? ["checkbox", "radio"].includes(input.type)
          ? input.type
          : "textbox"
        : tag)
    const label = input.labels?.[0]?.innerText
    const name = clean(
      el.getAttribute("aria-label") ||
        label ||
        el.innerText ||
        el.getAttribute("placeholder") ||
        el.getAttribute("title") ||
        input.value,
    )
    items.push({ role, name, testId: el.getAttribute("data-testid") })
    if (items.length >= 100) break
  }
  return items
}

/** `--probe`: one page, what the locators match, nothing recorded. */
async function probe(url: string, role: string | undefined, finds: ReadonlyArray<string>) {
  const browser = await chromium.launch()
  try {
    await mkdir(out, { recursive: true })
    const storageState = role ? await signIn(browser, role) : undefined
    const context = await browser.newContext({
      ...CONTEXT,
      viewport: file.viewport,
      ...(storageState ? { storageState } : {}),
    })
    const page = await context.newPage()
    const response = await page.goto(absolute(url), {
      waitUntil: "load",
      timeout: WARMUP_TIMEOUT_MS,
    })
    await settle(page)
    const found: Array<{
      locator: string
      count?: number
      matches?: Array<ProbeMatch>
      error?: string
    }> = []
    for (const raw of finds) {
      let spec: LocatorSpec
      try {
        const parsed = locatorSchema.safeParse(JSON.parse(raw))
        if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "not a locator")
        spec = parsed.data
      } catch (error) {
        found.push({ locator: raw, error: (error as Error).message })
        continue
      }
      const all = locateAll(page, spec)
      const count = await all.count()
      const matches: Array<ProbeMatch> = []
      for (let i = 0; i < Math.min(count, 5); i++) {
        const el = all.nth(i)
        const box = await el.boundingBox()
        matches.push({
          visible: await el.isVisible(),
          box: box && {
            x: Math.round(box.x),
            y: Math.round(box.y),
            width: Math.round(box.width),
            height: Math.round(box.height),
          },
          tag: await el.evaluate((node) => node.tagName.toLowerCase()),
          text: (await el.innerText().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 80),
        })
      }
      found.push({ locator: describe(spec), count, matches })
    }
    await page.screenshot({ path: join(out, "probe.png") })
    const report = {
      url: page.url(),
      status: response?.status() ?? null,
      title: await page.title(),
      viewport: file.viewport,
      finds: found,
      outline: finds.length ? [] : await page.evaluate(pageOutline),
    }
    await writeFile(join(out, "probe.json"), `${JSON.stringify(report, null, 2)}\n`)
    await context.close()
  } finally {
    await browser.close()
  }
}

if (values.probe) {
  await probe(values.probe, values.role, values.find ?? [])
  process.exit(0)
}

const browser = await chromium.launch()
try {
  await mkdir(out, { recursive: true })
  const only = values.only?.split(",").map((id) => id.trim())
  const scenes = file.scenes.filter((s) => !only || only.includes(s.id))
  const auth = new Map<string, string>()
  try {
    for (const given of values.auth ?? []) {
      const at = given.indexOf("=")
      if (at < 1) throw new Error(`--auth is role=<storage state file>, not ${given}`)
      auth.set(given.slice(0, at), given.slice(at + 1))
    }
    for (const role of new Set(
      scenes.flatMap((s) => (s.role && !auth.has(s.role) ? [s.role] : [])),
    ))
      auth.set(role, await signIn(browser, role))
  } catch (error) {
    const screenshot = error instanceof SignInError ? error.screenshot : null
    await writeFile(
      join(out, "summary.json"),
      `${JSON.stringify({ side, scenes: [], signIn: { message: (error as Error).message, screenshot } }, null, 2)}\n`,
    )
    throw error
  }
  if (file.warmup) await warmUp(browser, scenes, auth)
  const results: Array<SceneResult> = []
  for (const scene of scenes) results.push(await recordScene(browser, scene, auth))
  await writeFile(
    join(out, "summary.json"),
    `${JSON.stringify({ side, scenes: results.map((r) => ({ scene: r.scene, status: r.status, error: r.error })) }, null, 2)}\n`,
  )
} finally {
  await browser.close()
}
