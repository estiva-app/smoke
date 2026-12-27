/**
 * One headless Chromium, one browser context per account, a tab per app: Peek's `scripts/probe.mjs` (PER-23) cut
 * down to what the smoke test needs and kept signed in across steps, so a run signs each account in once.
 *
 * Signing in is the real one: the Estiva ID session is set as a cookie and each app is loaded signed out, so its
 * silent boot (`/authorize?prompt=none`) turns that into the app's token exactly as it does for a person.
 *
 * `serve: { peek: '<dist>' }` answers that app's origin from a local build, so a build nobody else is served runs
 * at the real origin, against the real relay and Estiva ID: how a bug is put back on purpose to prove the run
 * catches it (`--serve peek=<dist>`).
 *
 * Every request and socket frame an account's tabs send to the relay is counted, and a "busy" answer recorded:
 * an HTTP 429 or 503 from the relay, or a socket frame that says `rate-limited`.
 */
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { ID, fresh, session } from './accounts.mjs'
import { ensureKey, holdKey } from './passkey.mjs'

export const APPS = {
  peek: 'https://peek.estiva.app',
  ship: 'https://ship.estiva.app',
  leaf: 'https://leaf.estiva.app',
}
export const RELAY = 'estiva.estiva.app'
const SIGN_IN_MS = 60_000
/** A write older than this that has reported no end is taken as abandoned (a `/sign` answers in well under 5 s). */
const STUCK_MS = 45_000
/** How long a write the relay refused as too fast or busy is waited for: the apps hold one for up to 70 s, then give up. */
const HELD_MS = 80_000
/**
 * How long a write may take to start after the click or key that made it. The apps sign on the device (PEEKS-7), so nothing
 * shows between Enter and the relay's request: 23 to 102 ms in Leaf on 23 Dec, and a step that looked at once saw no write
 * and reloaded the page (LFB-35).
 */
const START_MS = 1000
/** The event a relay `/events` POST (the event itself) or a socket `["EVENT", event]` frame carries, or `undefined`. */
export function eventOf(text) {
  try {
    const value = JSON.parse(text ?? '')
    const event = Array.isArray(value) ? value[1] : value
    return typeof event?.id === 'string' ? event : undefined
  } catch {
    return undefined
  }
}
/** What an event says, without its id, signature and time: an app that signs a refused change again sends the same one. */
export function changeOf(event) {
  return JSON.stringify([event.kind, event.pubkey, event.tags, event.content])
}
/** At most this many relay requests in the last minute before a page opens: 300 less the dearest open (~100) and a margin. */
const PACE = 170
/** Each account's relay requests in the last minute, by account number. */
const RECENT = {}
/** The relay's socket window, and how many messages may be in it before a page opens. */
const WS_WINDOW_MS = 5_000
const WS_PACE = 5
/** Each account's socket messages in the last window, by account number. */
const SENT = {}

/** The Chromium build `playwright-core` 1.61.1 matches; `npx playwright-core install chromium` puts it there. */
const executablePath = join(homedir(), '.cache/ms-playwright/chromium-1228/chrome-linux64/chrome')

export async function launch() {
  if (!existsSync(executablePath)) throw new Error(`no Chromium at ${executablePath}: run npx playwright-core install chromium`)
  // Each account's browser is a persistent context (its own process, see `account`): `close` closes them with this one.
  const browser = await chromium.launch({ executablePath })
  const closeBrowser = browser.close.bind(browser)
  browser.close = async () => {
    for (const context of [...profiles]) await context.close().catch(() => {})
    await closeBrowser()
  }
  return browser
}

/** The persistent contexts `account` opened and nothing has closed yet. */
const profiles = new Set()

/**
 * Account `n`'s browser context. `peekSlot` is Peek's read-state slot version pair from the deployed source
 * ({@link peekSlotVersion}); without it every run would leave a new read-state slot on the relay.
 * `signsOut`: a sign-out wipes the profile's key and ends its sign-in, so the browser runs on a copy of the profile,
 * removed when it closes, with a sign-in of its own.
 */
export async function account(browser, n, { serve = {}, peekSlot = null, profile = '', signsOut = false } = {}) {
  let signIn = await session(n)
  // The browser keeps a profile of its own so the key Peek needs (see passkey.mjs) is made once, not every run. What the
  // apps keep is wiped below, and the cookies, so each run still starts as a person arriving with a sign-in only.
  const userDataDir = join(homedir(), '.cache', 'estiva-smoke', `profile-smoke${n}${profile}`)
  const start = async (dir) => {
    const opened = await chromium.launchPersistentContext(dir, {
      executablePath,
      viewport: { width: 1280, height: 800 },
      ...(Object.keys(serve).length ? { serviceWorkers: 'block' } : {}),
    })
    profiles.add(opened)
    opened.on('close', () => profiles.delete(opened))
    return opened
  }
  let context = await start(userDataDir)
  const idOrigin = new URL(ID)
  const setCookie = (s) =>
    context.addCookies([
      { name: s.cookie_name, value: s.session_token, domain: idOrigin.hostname, path: '/', httpOnly: true, secure: true, sameSite: 'Lax' },
    ])
  await context.clearCookies()
  {
    const page = context.pages()[0] ?? (await context.newPage())
    const cdp = await context.newCDPSession(page)
    for (const origin of Object.values(APPS)) await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' })
    await cdp.detach()
  }
  await setCookie(signIn)
  signIn = await ensureKey(context, n, signIn, { fresh, setCookie })
  if (signsOut) {
    await context.close()
    const copy = mkdtempSync(join(tmpdir(), 'estiva-smoke-'))
    cpSync(userDataDir, copy, { recursive: true, filter: (path) => !/Singleton|[\\/](Cache|Code Cache|GPUCache)$/.test(path) })
    context = await start(copy)
    context.on('close', () => rmSync(copy, { recursive: true, force: true, maxRetries: 5 }))
    signIn = await fresh(n, { keep: false })
    await context.clearCookies()
    await setCookie(signIn)
  }
  await context.addInitScript(pinReadStateSlots, pinnedSlots(signIn.pubkey, peekSlot))
  for (const [app, dist] of Object.entries(serve)) await serveBuild(context, APPS[app], dist)
  if (Object.keys(serve).length > 0) await serveSignIn(context, Object.keys(serve).map((app) => APPS[app]), idOrigin)

  // `published`: every event this account sent to the relay (HTTP or socket), its kind and text, in order — how a removal proves
  // it went out.
  const stats = { http: 0, frames: 0, busy: [], published: [], stuck: [], trace: [], ran: {} }
  // Writes on their way to the relay: an app shows a change before it is published, so a step that ends (or a
  // browser that closes) at the screen can drop the write itself. `settled()` waits for these.
  // Each write and when it started. A few never report an end (19 Nov: one held every later wait of a run for 60 s);
  // past `STUCK_MS` one is no longer waited for, and is named in `stats.stuck`.
  const writing = new Map()
  let lastWrite = 0
  // Writes the relay refused as too fast or busy, by event id, and when it first did. An app holds such a write, shows
  // it as sent, and sends the same signed event again once the wait is over: nothing is on its way meanwhile, so
  // `settled()` passed, the next step reloaded the tab and the write was lost (LFB-22, 8 Dec: Leaf's comment in flow 9,
  // with a second run on the same account). One is waited for until the relay takes it, by that id or signed again
  // (interop's writeChange signs each attempt), for at most `HELD_MS` from its first refusal.
  const held = new Map()
  const refusedAsBusy = (event) => {
    if (!event || held.has(event.id)) return
    const change = changeOf(event)
    const first = [...held.values()].find((h) => h.change === change)
    held.set(event.id, { at: first?.at ?? Date.now(), change })
  }
  const taken = (event) => {
    if (!event) return
    const change = changeOf(event)
    for (const [id, h] of held) if (id === event.id || h.change === change) held.delete(id)
  }
  // The events sent on a socket, by id, until the relay answers them: its OK names only the id.
  const onSocket = new Map()
  // Estiva ID's `/sign` comes first, so a write counts from its signing. Not every sign is a write: each relay read
  // is authorized by a signed `kind:27235` (NIP-98), and a socket by a `kind:22242` (NIP-42). Counted as writes, a
  // page's reads cut off as the run moved its tab on were named stuck, two a run (SHI-83, 5 Dec: Ship's home starts
  // reads as it is left; the browser cancels them with the page, and Playwright reports no end for some).
  const AUTHORIZATIONS = [27235, 22242]
  const signedKind = (r) => {
    try {
      return JSON.parse(r.postData() ?? '{}').event?.kind
    } catch {
      return undefined
    }
  }
  const isWrite = (r) => {
    if (r.method() !== 'POST') return false
    const url = new URL(r.url())
    if (url.hostname === RELAY && url.pathname === '/events') return true
    return url.origin === ID && url.pathname === '/sign' && !AUTHORIZATIONS.includes(signedKind(r))
  }
  // The page a write started on and how many documents that tab had loaded, so a stuck one says what it was and
  // whether its page had gone on to another document, which cancels it unseen.
  const origins = new WeakMap()
  const documents = new WeakMap()
  context.on('page', (page) => page.on('domcontentloaded', () => documents.set(page, (documents.get(page) ?? 0) + 1)))
  // The version each page says it runs, by app: one that keeps its own page on the device (Leaf) may open an older one
  // than the server has. The device's copy of it is wiped above, so a run starts on what the server serves.
  context.on('page', (page) =>
    page.on('domcontentloaded', async () => {
      const [origin, version] = await page.evaluate(() => [location.origin, document.querySelector('meta[name=app-version]')?.content]).catch(() => [])
      const app = Object.keys(APPS).find((name) => new URL(APPS[name]).origin === origin)
      if (!app || !version) return
      const pages = (stats.ran[app] ??= {})
      pages[version] = (pages[version] ?? 0) + 1
    }),
  )
  const originOf = (r) => {
    let page = null
    let at = null
    try {
      // The frame's own address: a leaving document's request is named for it, not for the page it is going to.
      page = r.frame().page()
      at = new URL(r.frame().url())
    } catch {
      /* a worker's request has no frame */
    }
    return { page, from: at ? at.host + at.pathname : null, loaded: page ? (documents.get(page) ?? 0) : 0, kind: signedKind(r) }
  }
  const named = (r, at) => {
    const url = new URL(r.url())
    const { page, from, loaded, kind } = origins.get(r) ?? {}
    const what = url.pathname === '/sign' ? ` (kind ${kind ?? '?'})` : ''
    if (!page) return `${new Date(at).toISOString()} ${url.host}${url.pathname}${what}`
    const left = page.isClosed() || (documents.get(page) ?? 0) > loaded
    return `${new Date(at).toISOString()} ${url.host}${url.pathname}${what}, from ${from}${left ? ', a page since left' : ''}`
  }
  const done = (r) => {
    if (writing.delete(r)) lastWrite = Date.now()
  }
  // The relay allows 300 requests a minute for each account; a page open costs 55–100. Before an open, wait until the
  // last minute's requests leave room for one (`PACE`), so a run never reaches the limit.
  // One list per account, shared by every browser it has open: the relay counts the account, not the browser.
  const recent = (RECENT[n] ??= [])
  context.on('request', (r) => {
    if (new URL(r.url()).hostname === RELAY) {
      stats.http++
      recent.push(Date.now())
    }
    if (isWrite(r)) {
      writing.set(r, Date.now())
      origins.set(r, originOf(r))
    }
    if (isWrite(r) && new URL(r.url()).hostname === RELAY) {
      const raw = r.postData() ?? ''
      try {
        stats.published.push({ kind: JSON.parse(raw).kind, raw: raw.slice(0, 4000) })
      } catch {
        stats.published.push({ kind: undefined, raw: raw.slice(0, 4000) })
      }
    }
  })
  // The relay also allows each account 50 socket messages (REQ, EVENT, COUNT) in any 5 s. One page open stays under
  // it, two in a row did not (19 Nov: Peek's room, then its Teams list): before an open, the last open's burst must
  // have left the window.
  const sent = (SENT[n] ??= [])
  // `socketOnly`: a click that opens a file inside a page bursts like an open (19 Nov: Peek's search, then its answer).
  const paced = async ({ socketOnly = false } = {}) => {
    // A page held open keeps talking; its trickle is not a burst, so the socket wait gives up after two windows.
    const socketUntil = Date.now() + 2 * WS_WINDOW_MS
    for (;;) {
      while (recent.length && recent[0] < Date.now() - 60_000) recent.shift()
      while (sent.length && sent[0] < Date.now() - WS_WINDOW_MS) sent.shift()
      if ((socketOnly || recent.length <= PACE) && (sent.length <= WS_PACE || Date.now() > socketUntil)) return
      stats.pacedMs = (stats.pacedMs ?? 0) + 1000
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }
  context.on('requestfinished', done)
  context.on('requestfailed', done)
  // What led to each error report an app sent (cc003e40): a report says only "the server was not reached", so the
  // run keeps, per account, every page load, every failed request to the apps, the relay and Estiva ID, and every
  // report, and the summary prints the 15 s before each report. A report is the app's word, not the run's verdict.
  // Capped, but a report is always kept: the reports this hunts come at the run's end, in its removals.
  const trace = (entry) => {
    if (entry.what === 'report' || stats.trace.length < 5000) stats.trace.push({ at: Date.now(), ...entry })
  }
  const watched = (url) => url.hostname === RELAY || url.origin === ID || Object.values(APPS).includes(url.origin)
  context.on('requestfailed', (r) => {
    const url = new URL(r.url())
    if (!watched(url) || url.pathname === '/timing') return
    trace({ what: 'failed', request: `${r.method()} ${url.host}${url.pathname}`, error: r.failure()?.errorText ?? '' })
  })
  context.on('request', (r) => {
    const url = new URL(r.url())
    if (r.method() !== 'POST' || url.origin !== ID || url.pathname !== '/report') return
    let body = {}
    try {
      body = JSON.parse(r.postData() ?? '{}')
    } catch {
      /* not JSON: kept as unnamed */
    }
    // The report's own origin when it carries one: a page that is leaving can send it after its frame moved on.
    const from = (() => {
      try {
        return new URL(body.origin ?? r.frame().url()).host
      } catch {
        return '?'
      }
    })()
    trace({ what: 'report', from, how: body.how, named: body.named ?? body.error?.type, reason: body.reason, screen: body.screen })
  })
  context.on('response', (r) => {
    const url = new URL(r.url())
    if (url.hostname !== RELAY) return
    const busy = r.status() === 429 || r.status() === 503
    if (busy) stats.busy.push({ at: new Date().toISOString(), what: `${r.status()} ${url.pathname}` })
    if (url.pathname !== '/events' || r.request().method() !== 'POST') return
    const event = eventOf(r.request().postData())
    if (busy) refusedAsBusy(event)
    else taken(event)
  })
  // `went to`: any change of address, a route inside the app included; `new page`: a new document began loading.
  context.on('page', (page) => {
    const path = () => {
      const url = new URL(page.url())
      return watched(url) ? `${url.host}${url.pathname}` : null
    }
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame() && path()) trace({ what: 'went to', page: path() })
    })
    page.on('domcontentloaded', () => {
      if (path()) trace({ what: 'new page', page: path() })
    })
  })
  const watchSockets = (page) =>
    page.on('websocket', (ws) => {
      if (new URL(ws.url()).hostname !== RELAY) return
      ws.on('framesent', ({ payload }) => {
        stats.frames++
        const text = String(payload)
        if (/^\["(REQ|EVENT|COUNT)"/.test(text)) sent.push(Date.now())
        if (!text.startsWith('["EVENT"')) return
        const event = eventOf(text)
        if (event) onSocket.set(event.id, event)
        stats.published.push({ kind: event?.kind, raw: text.slice(0, 4000) })
      })
      ws.on('framereceived', ({ payload }) => {
        const text = String(payload)
        // Only the relay's own answers (OK / CLOSED / NOTICE), never an event that quotes the words.
        if (/^\["(OK|CLOSED|NOTICE)"/.test(text) && /rate-limited|busy/i.test(text)) stats.busy.push({ at: new Date().toISOString(), what: text.slice(0, 200) })
        if (!text.startsWith('["OK"')) return
        try {
          const [, id, accepted, reason] = JSON.parse(text)
          const event = onSocket.get(id)
          onSocket.delete(id)
          if (!accepted && /rate-limited|busy/i.test(String(reason ?? ''))) refusedAsBusy(event)
          else taken(event)
        } catch {
          /* not the relay's OK */
        }
      })
    })
  context.on('page', watchSockets)

  const tabs = new Map()
  return {
    n,
    pubkey: signIn.pubkey,
    stats,
    context,
    /**
     * The account's one tab for `app`, at `path`, signed in. One tab per app, so a page left behind does not keep
     * reading the relay; a flow that holds a page open while another account writes keeps it by not reopening it.
     */
    async open(app, path = '/') {
      let page = tabs.get(app)
      const url = APPS[app] + path
      if (!page) {
        page = await context.newPage()
        tabs.set(app, page)
      }
      await paced()
      await page.goto(url)
      if (!(await signedIn(page, app))) {
        // The kept sign-in ended: sign in again, once.
        signIn = await fresh(n)
        await setCookie(signIn)
        await page.goto(url)
        if (!(await signedIn(page, app))) throw new Error(`${app} did not sign Smoke Test ${n} in within ${SIGN_IN_MS / 1000} s`)
      }
      // An app can drop the path on its way back from sign-in (Leaf did): go there again, signed in now.
      if (new URL(page.url()).pathname !== new URL(url).pathname) await page.goto(url)
      return page
    },
    /** Before a click that opens something inside a page: wait until the last burst has left the relay's 5 s window. */
    calm() {
      return paced({ socketOnly: true })
    },
    /**
     * Wait until an event sent since `since` (an index into `stats.published`) matches `match`, then until the writes
     * settle; return whether one did. An app may read before it writes (Leaf's and Ship's Delete read the file's
     * current state first), and reads are not writes `settled()` waits for (SHI-83): a single look after it found
     * nothing, and the browser closing next dropped the write (5 Dec, 2b9f1577).
     */
    async sent(since, match, { timeout = 30_000 } = {}) {
      const end = Date.now() + timeout
      const found = () => stats.published.slice(since).some(match)
      while (!found() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 250))
      await this.settled()
      return found()
    },
    /**
     * Wait until no write is on its way to the relay, none the relay refused as too fast or busy is still waiting to be
     * taken, and none started for `quietMs`. A held write is waited for to the end of its own `HELD_MS`, even past
     * `timeout`: it is bounded on its own, and one refused late in the wait would otherwise fail a step that lands.
     * It always waits `START_MS` first, for a write just made to start.
     */
    async settled({ quietMs = 2000, timeout = 90_000 } = {}) {
      const from = Date.now()
      const end = from + timeout
      const live = () => {
        for (const [r, at] of writing) {
          if (Date.now() - at < STUCK_MS) continue
          writing.delete(r)
          stats.stuck.push(named(r, at))
        }
        for (const [id, { at }] of held) {
          if (Date.now() - at < HELD_MS) continue
          held.delete(id)
          stats.stuck.push(`${new Date(at).toISOString()} event ${id.slice(0, 12)}, refused as too fast or busy and not taken within ${HELD_MS / 1000} s`)
        }
        return writing.size + held.size
      }
      const deadline = () => Math.max(end, ...[...held.values()].map(({ at }) => at + HELD_MS + 1000))
      while (live() > 0 || Date.now() - lastWrite < quietMs || Date.now() - from < START_MS) {
        if (Date.now() > deadline())
          throw new Error(`${writing.size} write(s) still on their way to the relay and ${held.size} waiting out its limit after ${timeout / 1000} s`)
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    },
    /** What `app` keeps of the person, read on its address with the app not running: names, never values. */
    async kept(app) {
      const page = await context.newPage()
      try {
        await page.goto(`${APPS[app]}/version.json`)
        return await page.evaluate(keptHere, [app, signIn.pubkey])
      } finally {
        await page.close()
      }
    },
    /** The tab `app` is open in, as it is: nothing is loaded again. */
    tab: (app) => tabs.get(app),
    /** This browser's key, held to be put back after a sign-in that ended ({@link holdKey}). */
    holdKey: () => holdKey(context),
    /** The sign-in ends at Estiva ID alone, as when it runs out: this browser hears of no sign-out. */
    async signInEnds() {
      const response = await fetch(new URL('/logout', ID), {
        method: 'POST',
        redirect: 'manual',
        headers: { cookie: `${signIn.cookie_name}=${signIn.session_token}`, origin: ID },
      })
      if (response.status >= 400) throw new Error(`ending the sign-in of Smoke Test ${n}: ${response.status}`)
    },
    /** The person signs in again at Estiva ID; `key` (from `holdKey`) opens with it, as with a passkey tap. */
    async signsInAgain(key) {
      signIn = await fresh(n, { keep: false })
      await setCookie(signIn)
      await key.putBack()
    },
    /** Close `app`'s tab, as a person who is done with it. */
    async leave(app) {
      await tabs.get(app)?.close()
      tabs.delete(app)
    },
    async close() {
      await this.settled().catch(() => {})
      await context.close()
    },
  }
}

/** Runs in the page. A copy that is there belongs to `who`, or its owner mark says it was cleared. */
async function keptHere([app, who]) {
  const has = []
  if ((localStorage.getItem(`${app}-device-copy-owner`) ?? '').includes(who)) has.push('a copy that is theirs')
  for (const key of Object.keys(localStorage)) if (/token|\.draft\.v1:/.test(key)) has.push(key.split(':')[0])
  // Its pages as they were last seen, and which teams they may show (LEAFO-5).
  if (Object.keys(localStorage).some((key) => key.startsWith(`${app}-screen-picture`))) has.push('a page as last seen')
  if (localStorage.getItem(`${app}.listedTeams`)) has.push('their teams')
  for (const { name } of await indexedDB.databases()) {
    // The copy's database gets a new name when what it holds changes shape, so every one of the app's counts.
    if (!name.startsWith(`${app}-device-copy`)) continue
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open(name)
      open.onsuccess = () => resolve(open.result)
      open.onerror = () => reject(open.error)
    })
    const blocks = !db.objectStoreNames.contains('blocks')
      ? 0
      : await new Promise((resolve) => {
          const count = db.transaction('blocks').objectStore('blocks').count()
          count.onsuccess = () => resolve(count.result)
        })
    db.close()
    if (blocks > 0) has.push('what they read')
  }
  return has
}

async function signedIn(page, app) {
  try {
    await page.waitForFunction(
      (origin) =>
        location.origin === origin &&
        location.pathname !== '/auth/callback' &&
        [sessionStorage, localStorage].some((store) =>
          Object.keys(store).some((key) => /^[a-z0-9-]+\.estiva-?id\b/i.test(key) && /token/i.test(key)),
        ),
      APPS[app],
      { timeout: SIGN_IN_MS, polling: 250 },
    )
    return true
  } catch {
    return false
  }
}

/** Answer `origin` from a local build `dist`. */
async function serveBuild(context, origin, dist) {
  if (!existsSync(join(dist, 'index.html'))) throw new Error(`--serve: no index.html in ${dist}`)
  // A predicate, not a glob: `${origin}/**` misses `/?code=…`, and the page then silently comes from production.
  await context.route(
    (url) => url.origin === origin,
    (route) => {
      const path = join(dist, decodeURIComponent(new URL(route.request().url()).pathname))
      return route.fulfill({ path: existsSync(path) && statSync(path).isFile() ? path : join(dist, 'index.html') })
    },
  )
}

/**
 * Turn Estiva ID's redirect back to any served app into a navigation we route. One handler for every served app: with
 * one per app, the last registered answered every sign-in and passed the others' redirects through unrouted, so a
 * second served app never signed in (HIGH-9, serving Peek and Leaf together).
 */
async function serveSignIn(context, origins, idOrigin) {
  await context.route(
    (url) => url.origin === idOrigin.origin,
    async (route) => {
      if (!route.request().isNavigationRequest()) return route.continue()
      let response
      try {
        response = await route.fetch({ maxRedirects: 0 })
      } catch {
        return route.abort('connectionreset')
      }
      const location = response.headers()['location']
      if (response.status() >= 300 && response.status() < 400 && location && origins.includes(new URL(location, idOrigin).origin)) {
        const to = JSON.stringify(new URL(location, idOrigin).href)
        return route.fulfill({ status: 200, contentType: 'text/html', body: `<script>location.replace(${to})</script>` })
      }
      return route.fulfill({ response })
    },
  )
}

/**
 * Peek's read-state slot version, read from the source Peek is serving (its `version.json` commit): a slot planted
 * without it is moved to a new random id on load, and every run would mint one.
 */
export async function peekSlotVersion(commit) {
  const response = await fetch(`https://raw.githubusercontent.com/estiva-app/peek/${commit}/src/nostr/readState.ts`)
  if (!response.ok) return null
  const source = await response.text()
  const key = /export const SLOT_VERSION_STORAGE_KEY = '([^']+)'/.exec(source)?.[1]
  const value = /export const SLOT_VERSION = '([^']+)'/.exec(source)?.[1]
  return key && value ? { key, value } : null
}

/** One read-state slot per account and app, the same every run. */
function pinnedSlots(pubkey, peekSlot) {
  const hex = (label) => createHash('sha256').update(`smoke-read-state:${label}:${pubkey}`).digest('hex')
  return {
    [APPS.peek]: {
      'estiva-peek:read-state-slot': JSON.stringify({ slotId: hex('peek').slice(0, 32), clientId: `peek-${hex('peek-client').slice(0, 8)}` }),
      ...(peekSlot ? { [peekSlot.key]: peekSlot.value } : {}),
    },
    [APPS.ship]: {
      'ship.readstate.slot': JSON.stringify({ slotId: hex('ship').slice(0, 32), clientId: `ship-${hex('ship-client').slice(0, 8)}` }),
    },
  }
}

/** Runs in the page before the app: plant this origin's slot unless the app already holds one. */
function pinReadStateSlots(byOrigin) {
  const plant = byOrigin[location.origin]
  if (!plant) return
  const [first] = Object.keys(plant)
  if (localStorage.getItem(first)) return
  for (const [key, value] of Object.entries(plant)) localStorage.setItem(key, value)
}
