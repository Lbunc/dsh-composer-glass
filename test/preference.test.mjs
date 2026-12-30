/**
 * Tests for the durable on/off preference (DSH 0.1.7-rc.1 API).
 *
 * Two layers are covered:
 *
 * 1. The Host Config (`lib/index.js`) — the Schemastery schema declaring the
 *    volatile `enabled` field, run directly.
 * 2. The browser half's settings wiring (`lib/client.js`) — loaded the way
 *    DSH loads it (a `window.__ModuleLoader__.load` factory), then driven with
 *    fake `slots` / `locale` / `configForms` services and a fake DOM. That
 *    proves the two behaviours this change exists for: a stored choice wins on
 *    first paint, and a click writes back through the config form.
 *
 * The browser half is re-imported per test with a cache-busting query so each
 * test gets fresh module scope (the real page does the same on every reload).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import {
  Config,
  DEFAULT_ENABLED,
  SETTINGS_FIELD,
  WALLPAPER_ROUTE,
  WALLPAPER_STATUS_ROUTE,
  WALLPAPER_UPLOAD_ROUTE,
  apply as hostApply,
  discoverOwnProfile,
  discoverPatchPath,
  kindFor,
  mimeFor,
  name as hostName,
  normalizeWallpaperPath,
  parseRange,
  patchWallpaperVirgin,
  saveWallpaperUpload,
  wallpaperStatus,
} from '../lib/index.js'

/** A volatile field resolves to a frozen `{ get() }` reference; unwrap either shape. */
function unwrap(value) {
  return value && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
}

// ------------------------------------------------------------------- host half

test('host name: matches the bundle patch row id', () => {
  assert.equal(hostName, 'composer-glass')
})

test('Config: volatile enabled defaults to on', () => {
  const resolved = Config({})
  assert.equal(unwrap(resolved[SETTINGS_FIELD]), DEFAULT_ENABLED)
})

test('Config: a stored boolean survives resolution, non-boolean input is rejected by the schema', () => {
  assert.equal(unwrap(Config({ [SETTINGS_FIELD]: false })[SETTINGS_FIELD]), false)
  assert.equal(unwrap(Config({ [SETTINGS_FIELD]: true })[SETTINGS_FIELD]), true)
  assert.throws(() => Config({ [SETTINGS_FIELD]: 'off' }), undefined, 'schemastery rejects non-boolean input')
})

test('host apply: Config is the whole contribution; the route hook degrades gracefully', () => {
  // The Config declaration is the real contribution; apply only asks (via the
  // callback form of ctx.inject) for a webServer and registers the wallpaper
  // route where one exists — an environment without the service never calls
  // the callback, so a bare no-op inject must be enough to apply cleanly.
  hostApply({ inject: () => {} })
})

// ----------------------------------------------------------------- client half

let importCounter = 0

/** One fake DOM element with just the surface the plugin touches. */
function makeElement(tag) {
  const element = {
    tag,
    dataset: {},
    textContent: '',
    className: '',
    style: {},
    attrs: {},
    listeners: {},
    children: [],
    parent: null,
    connected: true,
    get isConnected() {
      return element.connected
    },
    get firstChild() {
      return element.children[0]
    },
    appendChild(child) {
      element.children.push(child)
      child.parent = element
    },
    insertBefore(child) {
      element.children.unshift(child)
      child.parent = element
    },
    remove() {
      element.connected = false
      if (element.parent) element.parent.children = element.parent.children.filter((c) => c !== element)
    },
    addEventListener(type, fn) {
      ;(element.listeners[type] || (element.listeners[type] = [])).push(fn)
    },
    click() {},
  }
  Object.defineProperty(element, 'src', {
    get: () => element.attrs.src,
    set: (value) => {
      element.attrs.src = value
    },
  })
  return element
}

/** A minimal fake DOM; only the surfaces the plugin actually touches. */
function makeDocument() {
  const attributes = new Map()
  const styles = []
  const doc = {
    attributes,
    styles,
    documentElement: {
      setAttribute: (name, value) => attributes.set(name, String(value)),
      getAttribute: (name) => attributes.get(name),
      removeAttribute: (name) => attributes.delete(name),
    },
    // The head keeps a children array too: a teardown run removes the style
    // tag through the ordinary element.remove(), which filters parent.children.
    head: { children: [], appendChild: (el) => { styles.push(el); el.parent = doc.head; doc.head.children.push(el) } },
    createElement: (tag) => makeElement(tag),
    body: makeElement('body'),
  }
  return doc
}

/**
 * A React stand-in: createElement builds a plain tree, hooks are inert except
 * that `useRef`/`useReducer` slots persist across renders — real refs survive
 * a re-render, and panel state (a pick error line) is read back after acting.
 * Call `resetHooks()` before every manual `Component(...)` render so the slot
 * cursor starts at 0 and re-renders address the same slots.
 */
const hookSlots = []
let hookCursor = 0

function resetHooks() {
  hookCursor = 0
}

function makeReact() {
  return {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (initial) => {
      const slot = (hookSlots[hookCursor] ||= { value: initial })
      hookCursor++
      return [slot.value, () => {}]
    },
    useEffect: (effect) => effect(),
    useReducer: (reducer, initial) => {
      const slot = (hookSlots[hookCursor] ||= { value: initial })
      hookCursor++
      return [slot.value, () => {}]
    },
    useRef: (initial) => {
      const slot = (hookSlots[hookCursor] ||= { current: initial })
      hookCursor++
      return slot
    },
  }
}

/**
 * Recursively call function components by hand (the fake React does not expand
 * them) until every node is a host element, and flatten `children` arrays (a
 * `.map(...)` result stays a raw array in the fake) so tree walks can descend.
 */
function expand(node, maxDepth = 8) {
  if (Array.isArray(node)) return node.flatMap((child) => expand(child, maxDepth))
  if (!node || typeof node !== 'object') return node
  let cur = node
  for (let depth = 0; depth < maxDepth && cur && typeof cur.type === 'function'; depth++) {
    cur = cur.type(cur.props)
  }
  if (Array.isArray(cur)) return expand(cur, maxDepth)
  if (cur && Array.isArray(cur.children)) {
    cur.children = cur.children.flatMap((child) => expand(child, maxDepth))
  }
  return cur
}

/**
 * A primitives stand-in. `Menu` renders only its anchor and exposes `onSelect`
 * on the element tree; the popup itself belongs to DSH and is not exercised.
 */
function makePrimitives() {
  const Menu = function Menu(props) { return props.anchor }
  const IconChevronDownOutline14 = function IconChevronDownOutline14() { return null }
  return { Menu, IconChevronDownOutline14 }
}

/**
 * Load one fresh instance of the browser half and apply it against `form`.
 * @returns the captured registrations, the fake DOM, and the requested entry id.
 */
async function loadAndApply(form) {
  let definition = null
  // The shell's global is `__ModuleLoader__`; build the name from parts so the
  // literal never depends on how the surrounding text renders underscores.
  const loaderKey = '__Module' + 'Loader__'
  globalThis.window = {}
  globalThis.window[loaderKey] = { load: (def) => { definition = def } }
  const doc = makeDocument()
  globalThis.document = doc

  const url = new URL('../lib/client.js', import.meta.url).href + '?case=' + String(++importCounter)
  await import(url)
  assert.ok(definition, 'the browser half must call window.__ModuleLoader__.load')

  const primitives = makePrimitives()
  const mod = definition.factory((spec) => {
    if (spec === 'react') return makeReact()
    if (spec === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error('unexpected require: ' + spec)
  })

  const registered = []
  const requested = []
  const cleanups = []
  const ctx = {
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    locale: {
      register: () => () => {},
      bind: () => (key) => key,
    },
    slots: {
      inject: (name, cb) => cb(),
      register: (options, Component) => {
        registered.push({ options, Component })
        return () => {}
      },
    },
    remote: {},
    configForms: {
      get: (entryId) => {
        requested.push(entryId)
        return form
      },
    },
  }
  mod.apply(ctx)
  return { mod, doc, registered, requested, styles: doc.styles, primitives, cleanups }
}

/** A config form whose snapshot the test drives by hand (ConfigForm shape). */
function makeForm() {
  const listeners = new Set()
  const writes = []
  const form = {
    writes,
    snapshot: { status: 'loading', value: undefined, base: undefined, user: undefined, revision: undefined, writable: true, mode: 'host' },
    getSnapshot: () => form.snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set: (field, value) => {
      writes.push([field, value])
      return Promise.resolve(true)
    },
    unset: () => Promise.resolve(true),
    mutate: () => Promise.resolve(true),
    /** Simulate the Host document arriving / committing. */
    publish: (status, value) => {
      form.snapshot = { ...form.snapshot, status, value, revision: (form.snapshot.revision || 0) + 1 }
      for (const listener of [...listeners]) listener()
    },
  }
  return form
}

/**
 * A bare req surface with deferred event firing AND async-iteration support,
 * like a node:http IncomingMessage: the upload handler consumes the body with
 * `for await`, tests push chunks with fire('data', ...), finish with
 * fire('end'), and drop the connection with fire('error', err) — which
 * rejects the iteration exactly like a real aborted request.
 */
function makeReq(headers) {
  const cbs = {}
  const queue = []
  let ended = false
  let pendingError = null
  let wake = null
  const req = {
    method: 'POST',
    headers,
    destroyed: false,
    on: (ev, cb) => { (cbs[ev] ||= []).push(cb); return req },
    fire: (ev, ...args) => {
      for (const cb of cbs[ev] || []) cb(...args)
      if (ev === 'data') queue.push(args[0])
      else if (ev === 'end') ended = true
      else if (ev === 'error') pendingError = args[0]
      if (wake) { const w = wake; wake = null; w() }
    },
    destroy() {
      this.destroyed = true
      ended = true
      if (wake) { const w = wake; wake = null; w() }
    },
  }
  req[Symbol.asyncIterator] = () => {
    const step = () => {
      if (queue.length > 0) return Promise.resolve({ done: false, value: queue.shift() })
      if (pendingError) { const e = pendingError; pendingError = null; return Promise.reject(e) }
      if (ended) return Promise.resolve({ done: true })
      return new Promise((resolve) => { wake = () => resolve(step()) })
    }
    return { next: step, return: () => Promise.resolve({ done: true }) }
  }
  return req
}

/** A bare res surface recording status, headers and written chunks. */
function makeRes() {
  const res = { statusCode: 0, headers: {}, chunks: [] }
  res.setHeader = (k, v) => { res.headers[k] = v }
  res.writeHead = (code, extra) => { res.statusCode = code; if (extra) Object.assign(res.headers, extra) }
  res.end = (chunk) => { if (chunk) res.chunks.push(chunk) }
  return res
}

/** Depth-first search for the first element built from `type`. */
function findByType(node, type) {
  if (!node || typeof node !== 'object') return null
  if (node.type === type) return node
  for (const child of node.children || []) {
    const found = findByType(child, type)
    if (found) return found
  }
  return null
}

/** Collect every element whose className contains the given class. */
function collectByClass(node, cls, acc = []) {
  if (!node || typeof node !== 'object') return acc
  if (typeof node.props?.className === 'string' && node.props.className.split(' ').includes(cls)) {
    acc.push(node)
  }
  for (const child of node.children || []) collectByClass(child, cls, acc)
  return acc
}

test('client: the shared material covers the composer, todo dock, to-bottom button, and status chip', async () => {
  const form = makeForm()
  const { styles } = await loadAndApply(form)
  const css = styles.map((el) => el.textContent).join('\n')
  // Every surface is gated by the persisted on/off attribute, never applied unconditionally.
  assert.match(css, /:root\[data-dsh-glass="on"\] \[data-composer-card\]/)
  assert.match(css, /:root\[data-dsh-glass="on"\] \[data-testid="todo-panel"\]/)
  assert.match(css, /:root\[data-dsh-glass="on"\] \.EvIC1a_toBottom\b/)
  // The two stat pills ride ONE glass capsule rebuilt on the dock's slot
  // wrapper (0.2.1 split the old combined chip into per-pill anchors).
  assert.match(css, /:root\[data-dsh-glass="on"\] \[data-slot="conversation\.composer\.dock"\]:has\(\[data-composer-stat\]\)/)
  // The context-usage pill is its own capsule next to the stats pill.
  assert.match(css, /:root\[data-dsh-glass="on"\] \.JObwrW_root\b/)
  // The transcript plan card shares the material (the goal bar frosts itself).
  assert.match(css, /:root\[data-dsh-glass="on"\] \.k74WwW_card\b/)
  // The goal bar's ::before gets the shared tint/blur, the bar gets the ring.
  assert.match(css, /:root\[data-dsh-glass="on"\] \.nLMEza_bar::before/)
  // Both platform builds are covered in the SAME rule: the web build (hashes
  // stable across dsh 0.1.7 → 0.2.1-rc.1) and the desktop (DeepSeek Harness)
  // build share no hashed prefix — the split is per-platform packaging, not a
  // version boundary — so each hashed surface lists its desktop counterpart
  // alongside, gated individually.
  assert.match(css, /:root\[data-dsh-glass="on"\] \.V4vHZW_toBottom\b/)
  assert.match(css, /:root\[data-dsh-glass="on"\] \.A6Bq1a_root\b/)
  assert.match(css, /:root\[data-dsh-glass="on"\] \.lLdGaq_card\b/)
  assert.match(css, /:root\[data-dsh-glass="on"\] \.Gc24Bq_bar::before/)
  // A naive comma-join would leave selectors after the first ungated; every
  // listed selector must carry the gate itself.
  assert.doesNotMatch(css, /(^|\n)[^:]+\.an3WzG_/)
  // The todo dock is one surface for both collapsed and expanded states.
  assert.match(css, /\[data-testid="todo-panel"\]::after/)
  // Nine glass surfaces (eight composer-area ones plus the sidebar column)
  // plus the card's ::before underlay (the card itself sets
  // backdrop-filter:none so the slash popover can blur the real page) — ten
  // blur carriers, each with the prefixed and unprefixed declaration.
  // The lookbehind keeps the slash menu's `--dsw-menu-backdrop-filter:` token
  // declaration (0.4.0-rc.1: MenuSurface's `.material` child reads it) out of
  // the carrier count — it feeds one carrier's blur, it is not a carrier.
  assert.equal((css.match(/(?<!--dsw-menu-)backdrop-filter:\s*blur\(/g) || []).length, 20)

  // The 1px edge line rides on outline (offset -1px), not an inset box-shadow
  // layer: a ring layer scatters into a ~20px fog band on surfaces whose render
  // path carries a backdrop-filter (the card's ::before underlay, the plan
  // card's own filter). Nine surfaces carry the line — eight through the
  // shared material, the goal bar in its own rule.
  assert.equal((css.match(/outline: 1px solid var\(--dsh-glass-ring\)/g) || []).length, 9)
  assert.equal((css.match(/outline-offset: -1px/g) || []).length, 9)
  assert.doesNotMatch(css, /inset 0 0 0 1px/, 'no inset ring layer may remain')

  // The sidebar column's tint + blur ride its ::before, NEVER the column
  // itself: the collapse toggle ([data-windows-titlebar] …_toggle) is
  // `position: fixed` and a DOM descendant of the column, so a backdrop-filter
  // on the column would make the column the toggle's containing block — the
  // button re-anchors inside the column and vanishes under its overflow clip
  // (the misplaced-toggle bug). The column keeps the fixed-safe parts only:
  // transparent background (the wallpaper must show through), relative
  // positioning, the shadow bundle.
  assert.doesNotMatch(css, /:root\[data-dsh-glass="on"\] \.(?:pI_x6G|mP3x-q)_sidebarCol \{[^}]*backdrop-filter/)
  assert.match(css, /:root\[data-dsh-glass="on"\] \.pI_x6G_sidebarCol, :root\[data-dsh-glass="on"\] \.mP3x-q_sidebarCol \{[^}]*background: transparent !important;/)
  assert.match(css, /:root\[data-dsh-glass="on"\] \.pI_x6G_sidebarCol::before, :root\[data-dsh-glass="on"\] \.mP3x-q_sidebarCol::before \{[^}]*z-index: -1;[^}]*backdrop-filter/)
  // The desktop titlebar drag strip is deliberately left shipped: it is the
  // window-caption region, and its theme fill (near-white light / near-black
  // dark) is what stays consistent with the OS-composited WCO window
  // controls at its right end. No frost, no wallpaper clear.
  assert.doesNotMatch(css, /_frame::before/)
})

test('client: the chips layout switch picks merged capsule vs split pills', async () => {
  // Default (no stored choice): ONE glass capsule rebuilt on the dock's slot
  // wrapper hugging both stat pills; the pills themselves stay unstyled.
  {
    const form = makeForm()
    const { styles } = await loadAndApply(form)
    const css = styles.map((el) => el.textContent).join('\n')
    assert.match(css, /:root\[data-dsh-glass="on"\] \[data-slot="conversation\.composer\.dock"\]:has\(\[data-composer-stat\]\)/)
    assert.match(css, /\[data-slot="conversation\.composer\.dock"\]:has\(\[data-composer-stat\]\) \[data-composer-stat\] \{ padding-top: 0; padding-bottom: 0; \}/, 'merged mode drops the pills\' vertical padding so the capsule keeps the old 24px height')
    assert.doesNotMatch(css, /:root\[data-dsh-glass="on"\] \[data-composer-stat\] \{/, 'merged mode leaves the pills transparent')
  }
  // Split: each stat pill carries its own frosted surface and the slot
  // wrapper stays `display:contents` — no capsule rule may exist.
  {
    const form = makeForm()
    form.publish('ready', { enabled: true, chips_style: 'split' })
    const { styles } = await loadAndApply(form)
    const css = styles.map((el) => el.textContent).join('\n')
    assert.match(css, /:root\[data-dsh-glass="on"\] \[data-composer-stat\] \{/)
    assert.doesNotMatch(css, /conversation\.composer\.dock/, 'split mode must not touch the slot wrapper')
  }
})

test('client: the shipped chrome is restored when the preference is OFF', async () => {
  const form = makeForm()
  const { styles } = await loadAndApply(form)
  const css = styles.map((el) => el.textContent).join('\n')
  // Clearing the opaque chrome is part of the glass, not a permanent override:
  // ungated, it kept the message flow running to the bottom of the seat with the
  // preference OFF instead of letting the shipped fade mask it again.
  assert.match(css, /:root\[data-dsh-glass="on"\] \.wSkVaW_composerSeat, :root\[data-dsh-glass="on"\] \.an3WzG_composerSeat \{ background: none !important; \}/)
  assert.doesNotMatch(css, /(^|\n)\.wSkVaW_/)
  assert.doesNotMatch(css, /(^|\n)\.an3WzG_/)
})

test('client: declares configForms and remote alongside slots and locale', async () => {
  const form = makeForm()
  const { mod } = await loadAndApply(form)
  assert.deepEqual(mod.inject, ['slots', 'locale', 'remote', 'configForms'])
  assert.equal(form.writes.length, 0, 'apply must not fabricate a user write')
})

test('client: a stored "off" wins on first paint', async () => {
  const form = makeForm()
  form.publish('ready', { enabled: false })
  const { doc, requested } = await loadAndApply(form)
  assert.deepEqual(requested, ['composer-glass'])
  assert.equal(doc.attributes.get('data-dsh-glass'), 'off')
  assert.equal(form.writes.length, 0)
})

test('client: a stored "on" paints on', async () => {
  const form = makeForm()
  form.publish('ready', { enabled: true })
  const { doc } = await loadAndApply(form)
  assert.equal(doc.attributes.get('data-dsh-glass'), 'on')
})

test('client: with no document yet the pane starts on and corrects on commit', async () => {
  const form = makeForm()
  const { doc } = await loadAndApply(form)
  assert.equal(doc.attributes.get('data-dsh-glass'), 'on', 'schema default on first paint')

  form.publish('ready', { enabled: false })
  assert.equal(doc.attributes.get('data-dsh-glass'), 'off', 'subscription adopts the stored value')
  assert.equal(form.writes.length, 0, 'adopting the stored value is not a write')
})

test('client: choosing an option writes the choice through the form', async () => {
  const form = makeForm()
  form.publish('ready', { enabled: true })
  const { doc, registered, primitives } = await loadAndApply(form)

  const section = registered.find((entry) => entry.options.name === 'settings.section')
  assert.ok(section, 'the settings-dialog section must be registered')
  assert.ok(!registered.some((entry) => entry.options.name === 'plugins.row.config'),
    'the old Plugins-page config entry must be gone')
  assert.equal(section.options.id, 'composer-glass')
  assert.equal(section.options.order, 22, 'the page sits directly below «Agent 预设» and the local-model section')
  assert.equal(section.options.locale, 'dsh-composer-glass')

  // The page is [pageHead, WallpaperPanel, GlassRow, GroupsPanel]; expand the
  // GlassRow element by hand (the fake React does not) before searching for pills.
  assert.ok(!findByType(section.Component({ t: (key) => key }), primitives.Menu),
    'no Menu primitive may be used — profiles do not ship it')
  const pageTree = section.Component({ t: (key) => key })
  const rowHead = expand(pageTree.children[2])
  // The master switch is not a bare toggle: a visible label names what the pills control.
  const rowTitle = collectByClass(rowHead, 'dsh-glass-groupTitle')[0]
  assert.equal(rowTitle.children[0], 'row.master', 'the master switch row carries a text label')
  const pills = collectByClass(rowHead, 'dsh-glass-pill')
  assert.equal(pills.length, 2, 'the row must offer exactly two pill buttons')
  assert.match(pills[0].props.className, / on$/, 'on pill starts selected')
  assert.doesNotMatch(pills[1].props.className, / on$/)

  pills[1].props.onClick()
  assert.deepEqual(form.writes, [['enabled', false]])
  assert.equal(doc.attributes.get('data-dsh-glass'), 'off')

  pills[0].props.onClick()
  assert.deepEqual(form.writes, [['enabled', false], ['enabled', true]])
  assert.equal(doc.attributes.get('data-dsh-glass'), 'on')
})

test('client: the settings page hosts one tuning panel per surface group', async () => {
  const form = makeForm()
  form.publish('ready', { enabled: true })
  const { registered } = await loadAndApply(form)
  const section = registered.find((entry) => entry.options.name === 'settings.section')
  const pageTree = section.Component({ t: (key) => key })

  const groups = collectByClass(expand(pageTree.children[3]), 'dsh-glass-group')
  assert.equal(groups.length, 7, 'seven surface groups: card, floaters, chips, toBottom, sidebar, content, dialogs')

  const sliders = collectByClass(expand(pageTree.children[3]), 'dsh-glass-slider')
  assert.equal(sliders.length, 42, 'six sliders (blur/tint/saturate/brightness/shadow/highlight) per group')

  const resets = collectByClass(expand(pageTree.children[3]), 'dsh-glass-reset')
  assert.equal(resets.length, 1, 'exactly one reset-to-preset button')
})

test('client: group pills and the reset write flat Config fields', async () => {
  const form = makeForm()
  form.publish('ready', { enabled: true })
  const { registered } = await loadAndApply(form)
  const section = registered.find((entry) => entry.options.name === 'settings.section')
  const panelTree = expand(section.Component({ t: (key) => key }).children[3])

  // The first group box's off pill writes `<group>_on = false`.
  const groups = collectByClass(panelTree, 'dsh-glass-group')
  const groupPills = collectByClass(groups[0], 'dsh-glass-pill')
  groupPills[1].props.onClick()
  assert.deepEqual(form.writes, [['card_on', false]])

  // The reset button restores every group field (7 groups x 7 fields, plus
  // the chips group's layout choice).
  form.writes.length = 0
  collectByClass(panelTree, 'dsh-glass-reset')[0].props.onClick()
  assert.equal(form.writes.length, 50)
  assert.deepEqual(
    form.writes.filter(([field]) => field.startsWith('card_')),
    [
      ['card_on', true],
      ['card_blur', 10],
      ['card_tint', 17],
      ['card_saturate', 165],
      ['card_brightness', 91],
      ['card_shadow', 55],
      ['card_highlight', 100],
    ],
    'reset restores the first-run defaults (the author-tuned values)'
  )
})

test('client: a slider commit persists the value the gesture previewed', async () => {
  const form = makeForm()
  form.publish('ready', { enabled: true })
  const { registered } = await loadAndApply(form)
  const section = registered.find((entry) => entry.options.name === 'settings.section')
  const panelTree = expand(section.Component({ t: (key) => key }).children[3])

  // The first group's first slider (card blur). Mid-drag previews live; the
  // release reads the value off the input itself — a captured prop would have
  // gone stale during the preview — and persists it.
  const input = collectByClass(panelTree, 'dsh-glass-slider')[0].children.find((c) => c.type === 'input')
  input.props.onChange({ target: { value: '18' } })
  assert.deepEqual(form.writes, [], 'a live preview must not write')
  input.props.onPointerUp({ target: { value: '18' } })
  assert.deepEqual(form.writes, [['card_blur', 18]])
})

test('client: shadow and highlight strengths override the glass variables, light and dark', async () => {
  const form = makeForm()
  form.publish('ready', {
    enabled: true,
    card_shadow: 0,
    card_highlight: 50,
  })
  const { styles } = await loadAndApply(form)
  const css = styles.map((el) => el.textContent).join('\n')

  // Highlight halves the edge pair: ring 0.34 * 0.5 = 0.17, inner 0.05 -> 0.025.
  assert.match(css, /--dsh-glass-ring: rgba\(255,255,255,0\.17\)/)
  assert.match(css, /--dsh-glass-inner: rgba\(255,255,255,0\.025\)/)
  // Shadow 0 flattens the drop pair to fully transparent.
  assert.match(css, /--dsh-glass-shade: rgba\(0,0,0,0\)/)
  assert.match(css, /--dsh-glass-halo: 0 12px 36px rgba\(0,0,0,0\)/)
  // The dark theme restates the override with its own palette (ring 0.22 * 0.5).
  assert.match(css, /:root\[data-dsh-glass="on"\] body\[data-ds-dark-theme\] \[data-composer-card\] \{[^}]*--dsh-glass-ring: rgba\(255,255,255,0\.11\)/)
  // Groups left at the preset strengths emit no element-scoped overrides.
  assert.doesNotMatch(css, /:root\[data-dsh-glass="on"\] \[data-testid="todo-panel"\] \{\s*--dsh-glass-ring/)
})

test('client: a group switched off drops its surfaces from the stylesheet', async () => {
  const form = makeForm()
  form.publish('ready', {
    enabled: true,
    floaters_on: false,
    chips_tint: 40,
  })
  const { styles } = await loadAndApply(form)
  const css = styles.map((el) => el.textContent).join('\n')

  assert.doesNotMatch(css, /\[data-testid="todo-panel"\]/, 'floaters off removes the todo dock rule')
  assert.doesNotMatch(css, /\.nLMEza_bar/, 'floaters off removes the goal bar rule')
  assert.doesNotMatch(css, /\.k74WwW_card/, 'floaters off removes the plan card rule')
  assert.doesNotMatch(css, /\[data-trigger-menu\]/, 'floaters off removes the slash menu rule')
  assert.match(css, /:root\[data-dsh-glass="on"\] \[data-composer-card\]/, 'other groups stay on')

  // The chips group stays on and adopts the stored tint.
  assert.match(css, /calc\(0\.4 \* 100%\)/, 'chips tint follows the stored value')
})

test('client: global on with every group off restores the shipped chrome', async () => {
  const form = makeForm()
  form.publish('ready', {
    enabled: true,
    card_on: false,
    floaters_on: false,
    chips_on: false,
    toBottom_on: false,
    sidebar_on: false,
    content_on: false,
    dialogs_on: false,
  })
  const { styles } = await loadAndApply(form)
  const css = styles.map((el) => el.textContent).join('\n')

  // No glass surface exists, so the chrome-clearing preconditions must stand
  // down with it — otherwise the page loses its backgrounds with nothing to
  // show for the clearing.
  assert.doesNotMatch(css, /\.wSkVaW_/, 'no chrome-clearing rule may survive all groups off')
  assert.doesNotMatch(css, /\.an3WzG_/, 'no desktop chrome-clearing rule may survive')
  assert.doesNotMatch(css, /\.pI_x6G_/, 'no wallpaper chrome may leak into a glass-only stylesheet')
  assert.doesNotMatch(css, /\.hKdVjq_ioCard/, 'content off removes the tool-row io card rule')
  assert.doesNotMatch(css, /\.bakhba_body/, 'content off removes the command-result body rule')
  assert.doesNotMatch(css, /\.hSzSIW_root/, 'content off removes the turn-trigger card rule')
  assert.doesNotMatch(css, /backdrop-filter:\s*blur\(/, 'no glass surface rule may survive')
  // The shadow variables stay: inert defaults, not chrome.
  assert.match(css, /--dsh-glass-ring: rgba\(255,255,255,0\.34\)/)
})

test('client: the slash-command menu anchors on its stable data attribute', async () => {
  const form = makeForm()
  const { styles } = await loadAndApply(form)
  const css = styles.map((el) => el.textContent).join('\n')

  assert.match(css, /:root\[data-dsh-glass="on"\] \[data-trigger-menu\]/)
  // 0.4.0-rc.1: MenuSurface paints through a child `.material` layer reading
  // the menu tokens; the plugin overrides them on the surface so the child
  // renders the shared material, and strips the container's own background/
  // blur so exactly one glass layer remains (a container filter would also
  // blind the child's blur to the page — the same trap the card avoids).
  assert.match(css, /--dsw-menu-surface-fill: color-mix\(in srgb, var\(--dsw-specific-input-major\) calc\(/)
  assert.match(css, /--dsw-menu-backdrop-filter: blur\(/)
  assert.match(css, /\[data-trigger-menu\][^{]*\{[^}]*background-color: transparent !important/)
  // The shipped bottom "scroll for more" gradient (.menu[data-overflow-below]::after,
  // fading to the opaque --dsw-specific-menu) only appears while the list is not
  // scrolled to the last row; over the frosted pane it reads as a white mask slab,
  // so the plugin drops it — scoped to this menu by its stable data attributes.
  assert.match(css, /:root\[data-dsh-glass="on"\] \[data-trigger-menu\]\[data-overflow-below\]::after \{ display: none !important; \}/)
  // A structural :has selector would frost every other listbox holder too.
  assert.doesNotMatch(css, /div:has\(> \[role=listbox\]\)/)
})

test('client: a snapshot with no group fields falls back to the preset', async () => {
  const form = makeForm()
  form.publish('ready', { enabled: true }) // an older profile: only `enabled`
  const { styles } = await loadAndApply(form)
  const css = styles.map((el) => el.textContent).join('\n')

  // The preset blur (10px) appears on every glass surface.
  assert.match(css, /blur\(10px\) saturate\(165%\) brightness\(0\.91\)/)
  assert.match(css, /:root\[data-dsh-glass="on"\] \.nLMEza_bar::before/)
})

// ------------------------------------------------------------------- wallpaper

test('host: wallpaper Config fields default to off / empty / cover / 0 / keep', () => {
  const resolved = Config({})
  assert.equal(unwrap(resolved.wallpaper_on), false)
  assert.equal(unwrap(resolved.wallpaper_path), '')
  assert.equal(unwrap(resolved.wallpaper_fit), 'cover')
  assert.equal(unwrap(resolved.wallpaper_dim), 0)
  // Keeping every upload is the safe default; only an explicit false prunes.
  assert.equal(unwrap(resolved.wallpaper_keep), true)
  // A stored cover/contain choice survives; anything else normalizes to cover.
  assert.equal(unwrap(Config({ wallpaper_fit: 'contain' }).wallpaper_fit), 'contain')
  assert.equal(unwrap(Config({ wallpaper_keep: false }).wallpaper_keep), false)
})

test('host: kindFor and mimeFor classify by extension, case-insensitively', () => {
  assert.equal(kindFor('E:/Pictures/壁纸/1_OceanDream1_4k.jpg'), 'image')
  assert.equal(kindFor('E:/Pictures/2560x1440pro.MP4'), 'video')
  assert.equal(kindFor('clip.webm'), 'video')
  assert.equal(kindFor('no-extension'), null)
  assert.equal(kindFor('archive.zip'), null)
  assert.equal(mimeFor('a.JPG'), 'image/jpeg')
  assert.equal(mimeFor('a.mp4'), 'video/mp4')
  assert.equal(mimeFor('a.weird'), 'application/octet-stream')
})

test('host: parseRange honours plain, open, and suffix forms, rejects unsatisfiable ones', () => {
  assert.equal(parseRange(undefined, 1000), null)
  assert.equal(parseRange('items=0-5', 1000), null)
  assert.deepEqual(parseRange('bytes=0-', 1000), { start: 0, end: 999 })
  assert.deepEqual(parseRange('bytes=100-199', 1000), { start: 100, end: 199 })
  assert.deepEqual(parseRange('bytes=100-99999', 1000), { start: 100, end: 999 }, 'end clamps to size-1')
  assert.deepEqual(parseRange('bytes=-100', 1000), { start: 900, end: 999 }, 'suffix = the last N bytes')
  assert.deepEqual(parseRange('bytes=0-99,200-299', 1000), { start: 0, end: 99 }, 'only the first range of a list')
  assert.equal(parseRange('bytes=1000-', 1000), 'invalid', 'start beyond the file is unsatisfiable')
  assert.equal(parseRange('bytes=-0', 1000), 'invalid')
  assert.equal(parseRange('bytes=5-4', 1000), 'invalid')
  assert.equal(parseRange('bytes=x-y', 1000), 'invalid')
})

test('host: apply registers the wallpaper route only where a webServer exists', () => {
  const registrations = []
  const injected = []
  const ctx = {
    inject: (deps, callback) => injected.push({ deps, callback }),
    effect: (fn) => fn(),
  }
  hostApply(ctx, { wallpaper_on: false })
  assert.equal(injected.length, 1)
  assert.deepEqual(injected[0].deps, ['webServer'])

  // The web composition answers the inject: one prefix route under /plugins.
  const dispose = () => {}
  injected[0].callback({
    webServer: {
      register: (route) => {
        registrations.push(route)
        return dispose
      },
    },
  })
  assert.equal(registrations.length, 3)
  assert.equal(registrations[0].kind, 'prefix')
  assert.equal(registrations[0].path, WALLPAPER_ROUTE)
  assert.equal(typeof registrations[0].handler, 'function')
  // The upload route is exact and nests under the serving prefix.
  assert.equal(registrations[1].kind, 'exact')
  assert.equal(registrations[1].path, WALLPAPER_UPLOAD_ROUTE)
  assert.equal(typeof registrations[1].handler, 'function')
  // The status route (first-install probe) is exact as well.
  assert.equal(registrations[2].kind, 'exact')
  assert.equal(registrations[2].path, WALLPAPER_STATUS_ROUTE)
  assert.equal(typeof registrations[2].handler, 'function')

  // The desktop composition never carries a webServer: the callback staying
  // uncalled is the whole story — nothing throws, nothing registers.
  hostApply({ inject: () => {}, effect: () => {} })
})

test('host: the wallpaper handler reads the apply-time config, never ctx.config', async () => {
  // Regression: cordis 4 gates `ctx.config` behind an inject declaration and
  // throws `cannot get property "config" without inject` on ANY read. The
  // original handler read it per-request, so every GET/HEAD rejected and the
  // webServer wrapper answered a bare 400 — the browser showed a broken-image
  // glyph in the media box's top-left corner. The handler must work from
  // apply's second parameter alone, on a ctx that cannot serve config at all.
  const registerThrough = (config) => {
    let route
    const ctx = {
      inject: (deps, callback) => callback({
        webServer: {
          // Two routes register now; the serve handler is the one under the
          // wallpaper prefix (apply also registers the exact upload route).
          register: (r) => {
            if (r.path === WALLPAPER_ROUTE) route = r
            return () => {}
          },
        },
      }),
      effect: (fn) => fn(),
    }
    hostApply(ctx, config)
    return route.handler
  }
  // Volatile fields arrive as frozen `{ get() }` live references.
  const ref = (value) => ({ get: () => value })

  const missing = registerThrough({ wallpaper_on: ref(true), wallpaper_path: ref('E:/definitely/missing/wallpaper.jpg') })
  const res1 = makeRes()
  await missing({ method: 'GET', headers: {} }, res1)
  assert.equal(res1.statusCode, 404)
  assert.match(res1.chunks.join(''), /wallpaper-not-found/)

  // Plain values unwrap identically, so tests and tools can pass bare configs.
  const plain = registerThrough({ wallpaper_on: true, wallpaper_path: 'E:/definitely/missing/wallpaper.jpg' })
  const res2 = makeRes()
  await plain({ method: 'GET', headers: {} }, res2)
  assert.equal(res2.statusCode, 404)
  assert.match(res2.chunks.join(''), /wallpaper-not-found/)

  // Switched off — through the same live reference — answers no-wallpaper.
  const off = registerThrough({ wallpaper_on: ref(false), wallpaper_path: ref('E:/x.jpg') })
  const res3 = makeRes()
  await off({ method: 'GET', headers: {} }, res3)
  assert.equal(res3.statusCode, 404)
  assert.match(res3.chunks.join(''), /no-wallpaper/)

  // Windows `copy as path` quotes must stat like the bare path.
  const quoted = registerThrough({ wallpaper_on: true, wallpaper_path: '"E:/quoted path/wallpaper.jpg"' })
  const res4 = makeRes()
  await quoted({ method: 'GET', headers: {} }, res4)
  assert.equal(res4.statusCode, 404)
  assert.match(res4.chunks.join(''), /wallpaper-not-found/)
})

test('host: normalizeWallpaperPath strips one surrounding quote pair', () => {
  assert.equal(normalizeWallpaperPath('"E:\\Pictures\\壁纸\\a.jpg"'), 'E:\\Pictures\\壁纸\\a.jpg')
  assert.equal(normalizeWallpaperPath("'E:/a b/c.png'"), 'E:/a b/c.png')
  assert.equal(normalizeWallpaperPath('  E:/a.jpg  '), 'E:/a.jpg')
  // An unmatched quote is content, not a wrapper — it survives untouched.
  assert.equal(normalizeWallpaperPath('"E:/a.jpg'), '"E:/a.jpg')
  assert.equal(normalizeWallpaperPath(''), '')
  assert.equal(normalizeWallpaperPath(null), '')
})

test('host: the upload route stores picked files under the plugin storage dir', async () => {
  const prevHome = process.env.DSH_HOME
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-glass-upload-'))
  process.env.DSH_HOME = tmp
  try {
    const handler = saveWallpaperUpload()

    // A happy path: the bytes land under storages/composer-glass with the
    // original extension and the answer carries the stored absolute path.
    const req = makeReq({ 'x-dsh-filename': encodeURIComponent('我的壁纸.PNG') })
    const res = makeRes()
    const done = handler(req, res)
    req.fire('data', Buffer.from('hello '))
    req.fire('data', Buffer.from('world'))
    req.fire('end')
    await done
    assert.equal(res.statusCode, 200)
    const body = JSON.parse(res.chunks.join(''))
    assert.match(body.path, /storages[/\\]composer-glass[/\\]wallpaper-\d+\.png$/)
    assert.equal(await readFile(body.path, 'utf8'), 'hello world')

    // An unknown extension is refused before any byte is read.
    const badKind = makeReq({ 'x-dsh-filename': 'notes.txt' })
    const resBad = makeRes()
    await handler(badKind, resBad)
    assert.equal(resBad.statusCode, 415)

    // Wrong method is refused.
    const wrongMethod = makeReq({})
    wrongMethod.method = 'GET'
    const resMethod = makeRes()
    await handler(wrongMethod, resMethod)
    assert.equal(resMethod.statusCode, 405)

    // An empty body is refused.
    const empty = makeReq({ 'x-dsh-filename': 'a.jpg' })
    const resEmpty = makeRes()
    const doneEmpty = handler(empty, resEmpty)
    empty.fire('end')
    await doneEmpty
    assert.equal(resEmpty.statusCode, 400)

    // Keep-only-current (`wallpaper_keep: false`): after the fresh file
    // lands, earlier plugin-generated uploads are pruned; foreign files in
    // the directory are never touched.
    const storeDir = join(tmp, 'storages', 'composer-glass')
    const oldWall = join(storeDir, 'wallpaper-42.jpg')
    const foreign = join(storeDir, 'notes.txt')
    await mkdir(storeDir, { recursive: true })
    await writeFile(oldWall, 'stale')
    await writeFile(foreign, 'mine')
    const pruner = saveWallpaperUpload({ wallpaper_keep: false })
    const reqPrune = makeReq({ 'x-dsh-filename': 'b.png' })
    const resPrune = makeRes()
    const donePrune = pruner(reqPrune, resPrune)
    reqPrune.fire('data', Buffer.from('fresh'))
    reqPrune.fire('end')
    await donePrune
    assert.equal(resPrune.statusCode, 200)
    const stored = JSON.parse(resPrune.chunks.join('')).path
    assert.equal(await readFile(stored, 'utf8'), 'fresh')
    await assert.rejects(() => readFile(oldWall), 'the stale upload is pruned')
    assert.equal(await readFile(foreign, 'utf8'), 'mine', 'foreign files survive')

    // Default (keep-all): the previous upload stays.
    const keeper = saveWallpaperUpload({})
    const reqKeep = makeReq({ 'x-dsh-filename': 'c.png' })
    const resKeep = makeRes()
    const doneKeep = keeper(reqKeep, resKeep)
    reqKeep.fire('data', Buffer.from('kept'))
    reqKeep.fire('end')
    await doneKeep
    assert.equal(resKeep.statusCode, 200)
    assert.equal(await readFile(stored, 'utf8'), 'fresh', 'the earlier upload survives by default')
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    await rm(tmp, { recursive: true, force: true })
  }
})

test('host: the serve route refuses non-media paths the config may carry', async () => {
  // wallpaper_path is a free-form string every settings writer controls, so
  // the serve route must never stream an arbitrary readable file over it:
  // only the media kinds the client would render anyway (the same whitelist
  // the upload route enforces). The host stays a file server for wallpapers,
  // not for whatever path lands in the config.
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-glass-serve-'))
  try {
    const secret = join(tmp, 'credentials.txt')
    await writeFile(secret, 'top-secret-bytes')
    const pic = join(tmp, 'wallpaper.jpg')
    await writeFile(pic, 'jpeg-bytes')

    const registerThrough = (config) => {
      let route
      const ctx = {
        inject: (deps, callback) => callback({
          webServer: {
            register: (r) => {
              if (r.path === WALLPAPER_ROUTE) route = r
              return () => {}
            },
          },
        }),
        effect: (fn) => fn(),
      }
      hostApply(ctx, config)
      return route.handler
    }

    // A non-media extension is refused (415, the upload route's code) before
    // the file is even stat-ed, and the body never carries its bytes.
    const refused = registerThrough({ wallpaper_on: true, wallpaper_path: secret })
    const resBad = makeRes()
    await refused({ method: 'HEAD', headers: {} }, resBad)
    assert.equal(resBad.statusCode, 415)
    assert.match(resBad.chunks.join(''), /unsupported-media-type/)
    assert.doesNotMatch(resBad.chunks.join(''), /top-secret-bytes/)

    // A real media kind passes the gate and serves (HEAD: headers only, no
    // body) with the right content type and length.
    const served = registerThrough({ wallpaper_on: true, wallpaper_path: pic })
    const resOk = makeRes()
    await served({ method: 'HEAD', headers: {} }, resOk)
    assert.equal(resOk.statusCode, 200)
    assert.equal(resOk.headers['content-type'], 'image/jpeg')
    assert.equal(resOk.headers['content-length'], 'jpeg-bytes'.length)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('host: a mid-stream request failure leaves no partial file behind', async () => {
  // A dropped connection mid-upload maps to the buffered version's 400
  // upload-read-failed, and neither the final name nor a `.part` remnant
  // survives in the store: a failed upload must never leave a wallpaper-
  // shaped file for the pruner or the user to trip over.
  const prevHome = process.env.DSH_HOME
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-glass-abort-'))
  process.env.DSH_HOME = tmp
  try {
    const handler = saveWallpaperUpload()
    const req = makeReq({ 'x-dsh-filename': 'a.jpg' })
    const res = makeRes()
    const done = handler(req, res)
    req.fire('data', Buffer.from('partial-bytes'))
    req.fire('error', Object.assign(new Error('client went away'), { code: 'ECONNRESET' }))
    await done
    assert.equal(res.statusCode, 400)
    assert.deepEqual(JSON.parse(res.chunks.join('')), { code: 'upload-read-failed' })
    const storeDir = join(tmp, 'storages', 'composer-glass')
    assert.deepEqual(await readdir(storeDir), [], 'no partial or final file survives')
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    await rm(tmp, { recursive: true, force: true })
  }
})

test('host: a multi-chunk upload lands in order under backpressure', async () => {
  // The streaming rewrite honours the write stream's backpressure: many
  // chunks land in order without the handler holding the whole body in
  // memory, and the rename-into-place leaves the exact bytes behind.
  const prevHome = process.env.DSH_HOME
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-glass-stream-'))
  process.env.DSH_HOME = tmp
  try {
    const handler = saveWallpaperUpload()
    const req = makeReq({ 'x-dsh-filename': 'clip.webm' })
    const res = makeRes()
    const done = handler(req, res)
    const chunks = []
    // 300 × 32 KiB ≈ 9.4 MiB: enough to push a real write stream past its
    // high-water mark so the drain/backpressure path runs for real.
    for (let i = 0; i < 300; i++) {
      const chunk = Buffer.alloc(32 * 1024, i % 251)
      chunks.push(chunk)
      req.fire('data', chunk)
    }
    req.fire('end')
    await done
    assert.equal(res.statusCode, 200)
    const stored = JSON.parse(res.chunks.join('')).path
    assert.match(stored, /storages[/\\]composer-glass[/\\]wallpaper-\d+\.webm$/)
    const landed = await readFile(stored)
    assert.ok(landed.equals(Buffer.concat(chunks)), 'the bytes land in order, complete')
    const dir = join(tmp, 'storages', 'composer-glass')
    assert.deepEqual((await readdir(dir)).filter((n) => n.endsWith('.part')), [], 'no `.part` remnant beside the stored file')
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    await rm(tmp, { recursive: true, force: true })
  }
})

test('host: patchWallpaperVirgin reads user history from the row config, not row existence', () => {
  // No patch text / no row at all: a virgin profile.
  assert.equal(patchWallpaperVirgin(null), true)
  assert.equal(patchWallpaperVirgin('other: text'), true)
  assert.equal(patchWallpaperVirgin(''), true)
  // The row exists (dsh writes it on install) with no wallpaper keys: virgin.
  assert.equal(patchWallpaperVirgin('- id: composer-glass\n  name: dsh-composer-glass\n  config:\n    enabled: true\n  disabled: false\n- id: ui-settings\n'), true)
  // Any persisted wallpaper_* key is a user gesture: never reseed.
  assert.equal(patchWallpaperVirgin('- id: composer-glass\n  config:\n    wallpaper_on: false\n'), false, 'an explicit off vetoes seeding')
  assert.equal(patchWallpaperVirgin('- id: composer-glass\n  config:\n    wallpaper_path: E:/mine.jpg\n    wallpaper_on: true\n'), false)
  // The block ends at the next column-0 `- id:` — another row's keys don't count.
  assert.equal(patchWallpaperVirgin('- id: composer-glass\n  config:\n    enabled: true\n- id: other\n  config:\n    wallpaper_on: true\n'), true)
  // The row's own id must anchor exactly (another row merely mentioning the name is not the row).
  assert.equal(patchWallpaperVirgin('  path: /plugins/dsh-composer-glass/wallpaper\n'), true)
})

test('host: discoverOwnProfile finds the profile whose plugin dir resolves back to this package', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-glass-discover-'))
  try {
    // A real install layout: profiles/web/node_modules/dsh-composer-glass.
    const self = join(tmp, 'profiles', 'web', 'node_modules', 'dsh-composer-glass')
    await mkdir(self, { recursive: true })
    assert.equal(discoverOwnProfile(join(tmp, 'profiles'), self), join(tmp, 'profiles', 'web'))
    assert.equal(discoverPatchPath(join(tmp, 'profiles'), self), join(tmp, 'profiles', 'web', 'cordis.patch.yml'))
    // A second profile pointing elsewhere (a stale junction target) is skipped.
    await mkdir(join(tmp, 'profiles', 'desktop', 'node_modules', 'dsh-composer-glass'), { recursive: true })
    assert.equal(discoverOwnProfile(join(tmp, 'profiles'), self), join(tmp, 'profiles', 'web'), 'the matching profile wins')
    // Nothing matches a foreign self path.
    assert.equal(discoverOwnProfile(join(tmp, 'profiles'), join(tmp, 'elsewhere')), null)
    // A missing profiles dir yields null instead of throwing.
    assert.equal(discoverOwnProfile(join(tmp, 'nonexistent'), self), null)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('host: the status route seeds only a wallpaper-virgin profile with an existing asset', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-glass-status-'))
  const makeJsonRes = () => ({ statusCode: 0, headers: {}, chunks: [], setHeader(k, v) { this.headers[k] = v }, end(data) { this.chunks.push(data) } })
  try {
    const asset = join(tmp, 'assets', 'wallpaper-default.jpg')
    await mkdir(join(tmp, 'assets'), { recursive: true })
    await writeFile(asset, 'asset-bytes')
    const patchPath = join(tmp, 'cordis.patch.yml')

    // Fresh profile: no patch file at all → seed, and the asset path rides along.
    const fresh = wallpaperStatus(patchPath, asset)
    const resFresh = makeJsonRes()
    await fresh({ method: 'GET' }, resFresh)
    assert.equal(resFresh.statusCode, 200)
    assert.deepEqual(JSON.parse(resFresh.chunks.join('')), { seed: true, path: asset })

    // An existing install: the row carries a persisted wallpaper key → never seeded.
    await writeFile(patchPath, 'plugins:\n  - id: composer-glass\n    name: dsh-composer-glass\n    config:\n      enabled: true\n      wallpaper_on: false\n')
    const existing = wallpaperStatus(patchPath, asset)
    const resExisting = makeJsonRes()
    await existing({ method: 'GET' }, resExisting)
    assert.deepEqual(JSON.parse(resExisting.chunks.join('')), { seed: false, path: asset })

    // A row with NO wallpaper keys (dsh writes the row on install itself) still seeds.
    await writeFile(patchPath, 'plugins:\n  - id: composer-glass\n    name: dsh-composer-glass\n    config:\n      enabled: true\n')
    const rowOnly = wallpaperStatus(patchPath, asset)
    const resRowOnly = makeJsonRes()
    await rowOnly({ method: 'GET' }, resRowOnly)
    assert.deepEqual(JSON.parse(resRowOnly.chunks.join('')), { seed: true, path: asset })

    // A missing asset (broken package) never seeds a dead path.
    const broken = wallpaperStatus(patchPath, join(tmp, 'assets', 'missing.jpg'))
    const resBroken = makeJsonRes()
    await broken({ method: 'GET' }, resBroken)
    assert.deepEqual(JSON.parse(resBroken.chunks.join('')), { seed: false, path: join(tmp, 'assets', 'missing.jpg') })

    // A dev checkout (patchPath null) answers false regardless.
    const dev = wallpaperStatus(null, asset)
    const resDev = makeJsonRes()
    await dev({ method: 'GET' }, resDev)
    assert.deepEqual(JSON.parse(resDev.chunks.join('')), { seed: false, path: asset })
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('client: the wallpaper starts off and emits nothing', async () => {
  const form = makeForm()
  const { doc, styles } = await loadAndApply(form)
  const css = styles.map((el) => el.textContent).join('\n')
  assert.equal(doc.attributes.get('data-dsh-wallpaper'), 'off')
  assert.doesNotMatch(css, /data-dsh-wallpaper/)
  assert.equal(doc.body.children.length, 0, 'no media layer may exist while off')
})

test('client: a stored image wallpaper paints the layer and clears the window chrome', async () => {
  const form = makeForm()
  form.publish('ready', {
    enabled: true,
    wallpaper_on: true,
    wallpaper_path: 'E:/Pictures/壁纸/wallpaper/1_OceanDream1_4k.jpg',
  })
  const { doc, styles } = await loadAndApply(form)
  const css = styles.map((el) => el.textContent).join('\n')

  assert.equal(doc.attributes.get('data-dsh-wallpaper'), 'on')
  // One body-level fixed layer: an <img> media element under a dim veil.
  assert.equal(doc.body.children.length, 1)
  const layer = doc.body.children[0]
  assert.equal(layer.tag, 'div')
  assert.match(String(layer.style.cssText), /z-index:-1/)
  assert.equal(layer.children.length, 2)
  assert.equal(layer.children[0].tag, 'img')
  // The media URL is cache-busted by the configured path: a pick or edit
  // changes the query, so the browser fetches the new file instead of
  // reusing the decoded-image cache of the old one (keyed by URL, it skips
  // HTTP revalidation — a same-URL swap used to stick until a restart).
  assert.equal(layer.children[0].attrs.src, '/plugins/dsh-composer-glass/wallpaper?v=' + encodeURIComponent('E:/Pictures/壁纸/wallpaper/1_OceanDream1_4k.jpg'))
  assert.equal(layer.children[0].style.objectFit, 'cover')
  assert.equal(layer.children[1].style.background, 'rgba(255,255,255,0)', 'dim starts at 0: no veil either way')

  // The wallpaper-gated chrome clearing: body (canvas propagation), the
  // AppFrame root, the conversation chrome, the inner sidebar root — all
  // under the wallpaper attribute, none under the glass one.
  assert.match(css, /:root\[data-dsh-wallpaper="on"\] body \{ background: none !important; \}/)
  // The AppFrame/inner-sidebar chrome carries BOTH platform twins (web
  // `pI_x6G`/`hHd-Xa` + desktop `mP3x-q`/`wtg9ga`) in one comma-joined rule.
  assert.match(css, /:root\[data-dsh-wallpaper="on"\] \.pI_x6G_frame, :root\[data-dsh-wallpaper="on"\] \.mP3x-q_frame \{ background: none !important; \}/)
  assert.match(css, /:root\[data-dsh-wallpaper="on"\] \.wSkVaW_root/)
  assert.match(css, /:root\[data-dsh-wallpaper="on"\] \.hHd-Xa_root, :root\[data-dsh-wallpaper="on"\] \.wtg9ga_root \{ background: none !important; \}/)
  // The sidebar's built-in bottom fade (an opaque gradient toward the
  // theme fill) reads as a white band wherever we removed that fill — cleared
  // under both the wallpaper gate and the glass gate (sidebar group). A
  // blur+mask "true fade" was tried instead, but its edge scatter shows as a
  // fog band over a moving wallpaper, so fading is simply dropped. 0.2.2-rc.3
  // moved the strip into the sidebar root module as `scrollFade`; the old
  // list-module names (`bhn1Oq`/`GAkraW`) remain as inert guards.
  assert.match(css, /:root\[data-dsh-wallpaper="on"\] \.bhn1Oq_fade, :root\[data-dsh-wallpaper="on"\] \.GAkraW_fade, :root\[data-dsh-wallpaper="on"\] \.hHd-Xa_scrollFade, :root\[data-dsh-wallpaper="on"\] \.wtg9ga_scrollFade \{ background: none !important; \}/)
  assert.match(css, /:root\[data-dsh-glass="on"\] \.bhn1Oq_fade, :root\[data-dsh-glass="on"\] \.GAkraW_fade, :root\[data-dsh-glass="on"\] \.hHd-Xa_scrollFade, :root\[data-dsh-glass="on"\] \.wtg9ga_scrollFade \{ background: none !important; \}/)
  // Desktop-only opaque layers the wallpaper must also clear: the center
  // column (titlebar/rightbar variants paint --dsw-alias-bg-base — the white
  // slab behind the conversation and the plugin page) — and the titlebar
  // variant's 16px top-left content radius, which keeps clipping the column's
  // frosted children along an arc after the background is gone (the bare
  // wallpaper peeking through the notch reads as a phantom rounded corner).
  assert.match(css, /:root\[data-dsh-wallpaper="on"\] \.pI_x6G_centerCol, :root\[data-dsh-wallpaper="on"\] \.mP3x-q_centerCol \{ background: none !important; border-radius: 0 !important; \}/)
  // The titlebar drag strip is never cleared under the wallpaper gate — in
  // any group state: it is the window-caption region, and its shipped theme
  // fill stays consistent with the OS-composited WCO window controls.
  assert.doesNotMatch(css, /:root\[data-dsh-wallpaper="on"\] \.pI_x6G_frame::before/)
  assert.doesNotMatch(css, /:root\[data-dsh-wallpaper="on"\] \.mP3x-q_frame::before/)
  // Content surfaces (new-session pill, user bubble, code blocks, inline
  // code, file cards) turn glass under the same wallpaper gate AND the glass
  // gate — they are glass features, so the master switch controls them too
  // (this test runs with the glass off; the rules ship but never match).
  // One shared rule, so assert per surface across the selector list; code
  // blocks additionally get their paint variables pinned to transparent so
  // the shiki <pre> and the sticky banner clear with the card.
  assert.match(css, /:root\[data-dsh-wallpaper="on"\]\[data-dsh-glass="on"\] \.md-code-block[^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  assert.match(css, /\[data-message-bubble\][^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  assert.match(css, /\.nyYjTG_file[^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  // 0.4.0-rc.1: the tool-row io card (input/output sections), the
  // command-result body and the turn-trigger card join the same content
  // frost on both builds; the trigger card also keeps a hover cue.
  assert.match(css, /:root\[data-dsh-wallpaper="on"\]\[data-dsh-glass="on"\] \.hKdVjq_ioCard[^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  assert.match(css, /\.o3BgMG_ioCard[^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  assert.match(css, /\.bakhba_body[^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  assert.match(css, /\.hSzSIW_root[^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  assert.match(css, /:root\[data-dsh-wallpaper="on"\]\[data-dsh-glass="on"\] \.hSzSIW_root:hover/)
  assert.match(css, /--dsl-code-block-background: transparent/)
  assert.match(css, /:root\[data-dsh-wallpaper="on"\]\[data-dsh-glass="on"\] code:not\(pre code\) \{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  // Chromium samples an inline box's backdrop THROUGH its own text, so a
  // chip that wraps across lines renders frosted illegible — the plugin pins
  // frosted chips to atomic inline-block boxes under both theme gates.
  assert.match(css, /:root\[data-dsh-wallpaper="on"\]\[data-dsh-glass="on"\] code:not\(pre code\) \{[^}]*display: inline-block;[^}]*max-width: 100%;/)
  assert.match(css, /:root\[data-dsh-wallpaper="on"\]\[data-dsh-glass="on"\] body\[data-ds-dark-theme\] code:not\(pre code\) \{ display: inline-block; max-width: 100%; \}/)
  // Approval + ask-user cards join the glass (they paint input-major at full
  // strength); the nested custom-answer block gets a plain tint.
  assert.match(css, /\.mna1RW_card[^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  assert.match(css, /\.LVzXQa_card[^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  assert.match(css, /\.Mbwy4a_card[^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  // 0.4.0-rc.1: the ask-user record card (AskQuestionCard) paints
  // `--dsw-alias-bg-base` at full strength as its own shell, so it joins the
  // dialogs frost on both builds.
  assert.match(css, /\.ZG377q_card[^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  assert.match(css, /\.fsXYAq_card[^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  assert.match(css, /:root\[data-dsh-wallpaper="on"\]\[data-dsh-glass="on"\] \.Mbwy4a_customBlock, :root\[data-dsh-wallpaper="on"\]\[data-dsh-glass="on"\] \.wnLwla_customBlock \{ background-color: rgba\(255, 255, 255, 0\.17\) !important; \}/)
  // The expanded reasoning row (a sticky header painting `--dsw-alias-bg-base`)
  // gets the glass material instead of the near-black slab. The frost must
  // sit on the sticky `[data-disclosure-header]` — the node that owns the
  // opaque fill — never on the paint-less `[data-disclosure-row]` nested
  // inside it (that only blurs the already-opaque fill: same solid slab).
  assert.match(css, /\.lcKema_root\[data-expanded\] \[data-open\] \[data-disclosure-header\][^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  assert.doesNotMatch(css, /\[data-disclosure-row\][^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  // The header cap gets rounded top corners (bottom edge continues into the
  // body) under both theme gates.
  assert.match(css, /\.lcKema_root\[data-expanded\] \[data-open\] \[data-disclosure-header\][^{]*\{ border-radius: 10px 10px 0 0; \}/)
  // The code-block banner is matched by structure, not by its build hash:
  // 0.3.0-rc.1 re-hashed it on both builds, so the selector hangs off the
  // stable `md-code-block` root class instead.
  assert.match(css, /\.md-code-block > \[class\*="bannerWrap"\][^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  // 0.3.0-rc.1 removed the compaction marker's inline body; the old
  // `:has(.compactionBody)` selectors were dead and must not ship.
  assert.doesNotMatch(css, /compactionBody/)
  // Tool result cards and output blocks (ToolDetails + Search / Web / JSON /
  // Terminal) paint `--dsw-alias-markdown-code-block` at full strength inside
  // the transcript, so they join the same content frost on both builds.
  const toolCardSelectors = [
    '.DXqwVW_root', '._1h1PMq_root',
    '.MYdCAa_block', '.CZiK_q_block',
    '.b-Urba_block', '.dAOQIW_block',
    '.foRYiq_root', '.x5c08G_root',
    '.fOr9eG_block', '.YktDMq_block'
  ]
  for (const sel of toolCardSelectors) {
    const escaped = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    assert.match(css, new RegExp(escaped + '[^{]*\\{[^}]*rgba\\(255, 255, 255, 0\\.17\\)'))
    assert.match(css, new RegExp(escaped + '[^{]*\\{[^}]*--dsw-alias-markdown-code-block: transparent'))
  }
  // 0.4.0-rc.1: the presented-artifact output block (PresentRow) paints
  // `--dsw-alias-bg-layer-1` and the context-injection row body (the
  // "system prompt updated" disclosure) paints
  // `--dsw-alias-markdown-code-block` at full strength inside the
  // transcript; both join the content frost on both builds.
  assert.match(css, /\.YcWBLa_output[^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  assert.match(css, /\._93YTAG_output[^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  assert.match(css, /\.iFrn8G_body[^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  assert.match(css, /\.XrJvXW_body[^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  // The conversation-stats page is restored to its native opaque look under
  // the wallpaper: neither the page root nor the table body cells paint a
  // background natively — they sit on the conversation chrome's
  // `--dsw-alias-bg-base`, which the wallpaper section clears — so the root
  // gets the theme's base fill back (both builds), as a plain panel, not glass.
  assert.match(css, /\.OiOZ0a_root, :root\[data-dsh-wallpaper="on"\] \.O9N_wq_root \{ background: var\(--dsw-alias-bg-base\) !important; \}/)
  // The plugin-manager page column frosts into one glass panel under the
  // wallpaper (its rows otherwise sit straight on the photo) — both builds.
  assert.match(css, /\.X_2TxG_page, :root\[data-dsh-wallpaper="on"\]\[data-dsh-glass="on"\] \.V7pFBG_page[^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  // The plugin page's sticky header band: 0.4.0-rc.1 paints its opaque fill on
  // the bar element itself (`[data-plugin-bar]`, the only element in the app
  // carrying that attribute, on both builds); the page frost never covered the
  // element's fill, so the band stayed an opaque slab over the wallpaper. It
  // joins the same content frost — one attribute selector, same material.
  assert.match(css, /:root\[data-dsh-wallpaper="on"\]\[data-dsh-glass="on"\] \[data-plugin-bar\][^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  assert.match(css, /:root\[data-dsh-wallpaper="on"\]\[data-dsh-glass="on"\] body\[data-ds-dark-theme\] \[data-plugin-bar\][^{]*\{[^}]*rgba\(28, 28, 32, 0\.45\)/)
  // The automation-tasks page root paints an opaque --dsw-alias-bg-base panel
  // across the whole content column (no sticky header pseudo on this page),
  // so the root itself joins the same content frost — both builds.
  assert.match(css, /\.t-XoWW_page[^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  assert.match(css, /\.olCj9W_page[^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
  // The sidebar column keeps its tinted glass (the sidebar group is on by
  // default), so the wallpaper section must NOT clear it — the two rules
  // would fight and the later one would strip the tint.
  assert.doesNotMatch(css, /:root\[data-dsh-wallpaper="on"\] \.pI_x6G_sidebarCol/)
  assert.doesNotMatch(css, /:root\[data-dsh-wallpaper="on"\] \.mP3x-q_sidebarCol/)
})

test('client: wallpaper with the sidebar group off clears the column', async () => {
  const form = makeForm()
  form.publish('ready', {
    enabled: true,
    wallpaper_on: true,
    wallpaper_path: 'E:/Pictures/壁纸/wallpaper/1_OceanDream1_4k.jpg',
    sidebar_on: false,
  })
  const { styles } = await loadAndApply(form)
  const css = styles.map((el) => el.textContent).join('\n')

  // With the sidebar glass group off there is no frost rule to fight: the
  // column falls back to bare wallpaper under the wallpaper gate (the
  // titlebar strip stays shipped in every group state).
  assert.match(css, /:root\[data-dsh-wallpaper="on"\] \.pI_x6G_sidebarCol, :root\[data-dsh-wallpaper="on"\] \.mP3x-q_sidebarCol \{ background: none !important; \}/)
  assert.doesNotMatch(css, /_frame::before/)
})

test('client: the dialogs group owns the approval and ask cards', async () => {
  const form = makeForm()
  form.publish('ready', {
    enabled: true,
    wallpaper_on: true,
    wallpaper_path: 'E:/Pictures/壁纸/wallpaper/1_OceanDream1_4k.jpg',
    dialogs_on: false,
  })
  const { styles } = await loadAndApply(form)
  const css = styles.map((el) => el.textContent).join('\n')

  assert.doesNotMatch(css, /\.mna1RW_card/, 'dialogs off removes the approval card rule')
  assert.doesNotMatch(css, /\.LVzXQa_card/, 'dialogs off removes the question card rule')
  assert.doesNotMatch(css, /\.ZG377q_card/, 'dialogs off removes the ask-question record card rule')
  assert.doesNotMatch(css, /\.Mbwy4a_customBlock/, 'dialogs off removes the nested answer block rule')
  // The content surfaces are the content group's business and stay on.
  assert.match(css, /\[data-message-bubble\][^{]*\{[^}]*rgba\(255, 255, 255, 0\.17\)/)
})

test('client: a video wallpaper mounts a looping muted video element', async () => {
  const form = makeForm()
  form.publish('ready', {
    enabled: false,
    wallpaper_on: true,
    wallpaper_path: 'E:/Pictures/2560x1440pro.mp4',
    wallpaper_fit: 'contain',
    wallpaper_dim: -35,
  })
  const { doc } = await loadAndApply(form)
  assert.equal(doc.attributes.get('data-dsh-glass'), 'off', 'the wallpaper runs with the glass off')
  assert.equal(doc.attributes.get('data-dsh-wallpaper'), 'on')

  const layer = doc.body.children[0]
  const video = layer.children[0]
  assert.equal(video.tag, 'video')
  assert.equal(video.muted, true, 'the autoplay policy requires a muted video')
  assert.equal(video.loop, true)
  assert.equal(video.playsInline, true)
  assert.equal(video.autoplay, true)
  assert.equal(video.style.objectFit, 'contain')
  assert.equal(layer.style.background, '#000', 'contained media letterboxes on black')
  assert.equal(layer.children[1].style.background, 'rgba(0,0,0,0.35)', 'a negative dim veils the wallpaper black')
})

test('client: turning the wallpaper off removes the layer and the attribute', async () => {
  const form = makeForm()
  form.publish('ready', {
    enabled: true,
    wallpaper_on: true,
    wallpaper_path: 'E:/Pictures/壁纸/wallpaper/1_OceanDream1_4k.jpg',
  })
  const { doc } = await loadAndApply(form)
  assert.equal(doc.attributes.get('data-dsh-wallpaper'), 'on')
  assert.equal(doc.body.children.length, 1)

  form.publish('ready', {
    enabled: true,
    wallpaper_on: false,
    wallpaper_path: 'E:/Pictures/壁纸/wallpaper/1_OceanDream1_4k.jpg',
  })
  assert.equal(doc.attributes.get('data-dsh-wallpaper'), 'off')
  assert.equal(doc.body.children.length, 0, 'the layer is torn down with the switch')
})

test('client: an unknown extension never activates the wallpaper', async () => {
  const form = makeForm()
  form.publish('ready', {
    enabled: true,
    wallpaper_on: true,
    wallpaper_path: 'E:/Documents/notes.zip',
  })
  const { doc, styles } = await loadAndApply(form)
  assert.equal(doc.attributes.get('data-dsh-wallpaper'), 'off', 'unknown media, no wallpaper')
  assert.equal(doc.body.children.length, 0)
  const css = styles.map((el) => el.textContent).join('\n')
  // The stylesheet gate follows the attribute, so no wallpaper chrome clears.
  assert.doesNotMatch(css, /data-dsh-wallpaper/)
})

test('client: the wallpaper panel writes flat Config fields', async () => {
  const form = makeForm()
  form.publish('ready', { enabled: true })
  const { registered, doc } = await loadAndApply(form)
  const section = registered.find((entry) => entry.options.name === 'settings.section')
  const pageTree = section.Component({ t: (key) => key })
  const wallpaperBox = collectByClass(expand(pageTree.children[1]), 'dsh-glass-group')[0]
  assert.ok(wallpaperBox, 'the page card hosts a wallpaper box at the top')

  // The head pills enable the wallpaper first (a path alone shows nothing).
  const pills = collectByClass(wallpaperBox, 'dsh-glass-pill')
  assert.equal(pills.length, 6, 'three pill pairs: the on/off switch, the fit choice and the keep choice')
  pills[0].props.onClick()
  assert.deepEqual(form.writes, [['wallpaper_on', true]])
  assert.equal(doc.attributes.get('data-dsh-wallpaper'), 'off', 'no path yet, nothing to show')

  // The path input writes per keystroke; the media sync (fetch) waits for
  // the Host to ack the write — the serve route keeps serving the OLD file
  // until then, so syncing early would show one pick behind.
  const input = collectByClass(wallpaperBox, 'dsh-glass-input')[0]
  input.props.onChange({ target: { value: 'E:/Pictures/2560x1440pro.mp4' } })
  assert.deepEqual(form.writes, [['wallpaper_on', true], ['wallpaper_path', 'E:/Pictures/2560x1440pro.mp4']])
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(doc.attributes.get('data-dsh-wallpaper'), 'on')
  assert.equal(doc.body.children[0].children[0].tag, 'video')

  // The dim slider previews without writing and commits on release. Positive
  // values veil the wallpaper white, negative ones black.
  form.writes.length = 0
  const dimSlider = collectByClass(wallpaperBox, 'dsh-glass-slider')[0]
  dimSlider.children.find((c) => c.type === 'input').props.onChange({ target: { value: '40' } })
  assert.deepEqual(form.writes, [], 'a live dim preview must not write')
  assert.equal(doc.body.children[0].children[1].style.background, 'rgba(255,255,255,0.4)')
  dimSlider.children.find((c) => c.type === 'input').props.onPointerUp({ target: { value: '40' } })
  assert.deepEqual(form.writes, [['wallpaper_dim', 40]])
  dimSlider.children.find((c) => c.type === 'input').props.onChange({ target: { value: '-40' } })
  assert.equal(doc.body.children[0].children[1].style.background, 'rgba(0,0,0,0.4)')
  dimSlider.children.find((c) => c.type === 'input').props.onPointerUp({ target: { value: '-40' } })
  assert.deepEqual(form.writes, [['wallpaper_dim', 40], ['wallpaper_dim', -40]])
})

test('client: the picker pre-checks the size cap and uploads small files', async () => {
  const form = makeForm()
  form.publish('ready', { enabled: true, wallpaper_on: true })
  const { doc, registered } = await loadAndApply(form)
  const section = registered.find((entry) => entry.options.name === 'settings.section')
  // WallpaperPanel's hooks run inside expand() (where function components are
  // invoked), so the slot cursor must reset around the whole render+expand.
  const renderBox = () => {
    resetHooks()
    const tree = section.Component({ t: (key) => key })
    return collectByClass(expand(tree.children[1]), 'dsh-glass-group')[0]
  }
  const wallpaperBox = renderBox()

  const calls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (url, options) => {
    calls.push([String(url), options])
    return Promise.resolve({ ok: true, json: async () => ({ path: 'C:/stored/wallpaper-9.png' }) })
  }
  try {
    // Browse mounts a hidden file input and opens the OS dialog.
    const browse = collectByClass(wallpaperBox, 'dsh-glass-reset')[0]
    browse.props.onClick()
    const input = doc.body.children.find((el) => el.tag === 'input')
    assert.ok(input, 'the hidden file input is mounted')

    // Oversize: refused before any byte travels, and the failure is surfaced
    // in the box as an error line (512 MiB cap, mirrored from the Host).
    input.files = [{ name: 'huge.png', size: 513 * 1024 * 1024 }]
    input.onchange()
    assert.equal(calls.length, 0, 'oversize files never travel')
    const oversized = collectByClass(renderBox(), 'dsh-glass-hint')
    assert.ok(oversized.some((h) => String(h.children) === 'wall.tooLarge'), 'the error line names the cap')

    // A small file uploads and the answered absolute path is written.
    input.files = [{ name: 'ok.png', size: 1024 }]
    input.onchange()
    assert.equal(calls.length, 1)
    assert.equal(calls[0][0], '/plugins/dsh-composer-glass/wallpaper/upload')
    assert.equal(calls[0][1].method, 'POST')
    assert.equal(calls[0][1].headers['x-dsh-filename'], encodeURIComponent('ok.png'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.ok(form.writes.some(([field, value]) => field === 'wallpaper_path' && value === 'C:/stored/wallpaper-9.png'))
    // The success clears the error line.
    const cleared = collectByClass(renderBox(), 'dsh-glass-hint')
    assert.ok(!cleared.some((h) => String(h.children) === 'wall.tooLarge'), 'no error line after a clean upload')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('client: teardown removes the picker input, the wall layer and the root attributes', async () => {
  const form = makeForm()
  form.publish('ready', { enabled: true, wallpaper_on: true, wallpaper_path: 'E:/Pictures/wallpaper.jpg' })
  const { doc, registered, cleanups } = await loadAndApply(form)
  assert.equal(doc.body.children.length, 1, 'the wallpaper layer is mounted')

  // Mount the settings page and open the file picker so the hidden input
  // exists beside the layer.
  const section = registered.find((entry) => entry.options.name === 'settings.section')
  resetHooks()
  const tree = section.Component({ t: (key) => key })
  const wallpaperBox = collectByClass(expand(tree.children[1]), 'dsh-glass-group')[0]
  const browse = collectByClass(wallpaperBox, 'dsh-glass-reset')[0]
  browse.props.onClick()
  const input = doc.body.children.find((el) => el.tag === 'input')
  assert.ok(input, 'the hidden file input is mounted beside the wallpaper layer')
  assert.equal(doc.body.children.length, 2)

  // Plugin unload disposes every effect (reverse registration order).
  for (const dispose of [...cleanups].reverse()) dispose()
  assert.ok(!doc.attributes.has('data-dsh-glass'), 'the glass attribute is removed')
  assert.ok(!doc.attributes.has('data-dsh-wallpaper'), 'the wallpaper attribute is removed')
  assert.ok(!input.connected, 'the hidden file input leaves the body')
  assert.equal(doc.body.children.length, 0, 'the wallpaper layer leaves the body too')
  assert.equal(doc.head.children.length, 0, 'the style tag leaves the head')
})

test('client: a first install adopts the bundled default wallpaper, an existing one never asks', async () => {
  // Fresh profile: the ready snapshot has no wallpaper fields at all, so the
  // client probes the Host's status route and writes the answered default.
  const form = makeForm()
  form.publish('ready', { enabled: true })
  const realFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = (url) => {
    calls.push(String(url))
    return Promise.resolve({ ok: true, json: async () => ({ seed: true, path: 'C:/pkg/assets/wallpaper-default.png' }) })
  }
  try {
    const { doc } = await loadAndApply(form)
    assert.deepEqual(calls, ['/plugins/dsh-composer-glass/wallpaper/status'], 'exactly one status probe')
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(form.writes, [
      ['wallpaper_path', 'C:/pkg/assets/wallpaper-default.png'],
      ['wallpaper_dim', 75],
      ['wallpaper_on', true],
    ])
    assert.equal(doc.attributes.get('data-dsh-wallpaper'), 'on')
    assert.equal(doc.body.children[0].children[0].tag, 'img')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('client: the seeding probe answers false for an existing install and stays silent', async () => {
  const form = makeForm()
  form.publish('ready', { enabled: true })
  const realFetch = globalThis.fetch
  globalThis.fetch = () => Promise.resolve({ ok: true, json: async () => ({ seed: false, path: 'C:/pkg/assets/wallpaper-default.png' }) })
  try {
    const { doc } = await loadAndApply(form)
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(form.writes, [], 'an existing profile keeps its virgin state')
    assert.equal(doc.attributes.get('data-dsh-wallpaper'), 'off')
    // A configured user (on or a path on record) is never probed at all.
    const form2 = makeForm()
    form2.publish('ready', { enabled: true, wallpaper_on: false, wallpaper_path: 'E:/mine.jpg' })
    const seen = []
    globalThis.fetch = (url) => {
      seen.push(String(url))
      return Promise.resolve({ ok: true, json: async () => ({ seed: true, path: 'C:/pkg/assets/wallpaper-default.png' }) })
    }
    await loadAndApply(form2)
    assert.deepEqual(seen, [], 'a recorded path means an existing user: no probe')
  } finally {
    globalThis.fetch = realFetch
  }
})
