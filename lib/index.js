/**
 * dsh-composer-glass — Host half (DSH 0.1.7-rc.1 plugin API).
 *
 * The pane itself is CSS and one React row in the browser, so the Host has no
 * rendering to do. What it owns is the *preference*: whether the pane is on,
 * and how strongly each group of surfaces frosts.
 *
 * 0.1.7 model: the preference is the plugin's own `Config`, a Schemastery
 * object whose fields are marked `.volatile()` so edits never restart the row
 * and the settings projection (Settings → Plugins page) exposes them as form
 * fields. There is no `settings.register` any more: the namespace IS the
 * profile entry id (`composer-glass`, from `cordis.patch.yml`), and writes
 * land in the profile's `cordis.patch.yml` — durable across page reloads,
 * which is exactly what this plugin needs. The browser half reads and writes
 * the same fields through `ctx.configForms.get('composer-glass')`.
 *
 * Field layout is deliberately FLAT: every field is a top-level volatile
 * scalar (`card_blur`, `floaters_tint`, …). The volatile field kind is the only
 * one the settings projection exposes, and nesting groups as objects would
 * make the whole group restart the row on every slider tick. Flat scalars
 * keep the already-proven single-field write path (`form.set(name, value)`).
 */

import { createReadStream, createWriteStream, existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'

/** Stable plugin name, matching `cordis.patch.yml` and the client module id. */
export const name = 'composer-glass'

/** Field holding the global on/off choice; matches the client's PREF_FIELD. */
export const SETTINGS_FIELD = 'enabled'

/** Value with no stored choice: fresh installs start with the pane on. */
export const DEFAULT_ENABLED = true

/**
 * The tuned material, as shipped. Every group starts here and the reset
 * button restores it. Percentages are stored as integers (tint 17 = 17%,
 * brightness 91 = 0.91) so slider steps stay exact. `shadow` scales the
 * glass shadow palette's alphas (100 = the shipped shadows, 0 = none) and
 * `highlight` the edge-light pair (ring stroke + inner top light).
 */
export const PRESET = Object.freeze({
  blur: 10,
  tint: 17,
  saturate: 165,
  brightness: 91,
  shadow: 100,
  highlight: 100,
})

/**
 * The surface groups the client draws, in card order. Each key prefixes seven
 * flat Config fields: `<key>_on`, `<key>_blur`, `<key>_tint`,
 * `<key>_saturate`, `<key>_brightness`, `<key>_shadow`, `<key>_highlight`.
 *
 * - `card`     the composer card itself (and its ::before blur underlay)
 * - `floaters` the pieces floating around the composer: todo dock + goal bar,
 *              the slash-command popover, the plan cards in the transcript
 * - `chips`    the bottom status capsules: session stats + context usage
 * - `toBottom` the floating back-to-bottom button
 * - `sidebar`  the left sidebar column — meaningful over a wallpaper, where it
 *              frosts the image/video the way the conversation panes do
 * - `content`  the wallpaper's content surfaces (new-session pill, user
 *              bubble, code blocks, inline code, file cards, reasoning row,
 *              plugins page) — gated by the wallpaper attribute; its
 *              shadow/highlight sliders are no-ops
 * - `dialogs`  the wallpaper's dialog cards (approval, ask-user question /
 *              option / answer bubbles) — same wallpaper gating as `content`
 */
export const GROUPS = Object.freeze(['card', 'floaters', 'chips', 'toBottom', 'sidebar', 'content', 'dialogs'])

/**
 * First-run defaults that differ from the shared PRESET, mirroring the values
 * the author actually runs with (a fresh install starts where the author's
 * setup does). Must match GROUP_DEFAULTS in `lib/client.js`.
 */
export const GROUP_DEFAULTS = Object.freeze({
  card: { shadow: 55 },
  sidebar: { shadow: 0 },
  content: { shadow: 0 },
  dialogs: { shadow: 0 },
})

/** Per-group scalar ranges; the client renders sliders from the same table. */
export const RANGE = Object.freeze({
  blur: { min: 0, max: 30, step: 1 },
  tint: { min: 0, max: 100, step: 1 },
  saturate: { min: 50, max: 200, step: 5 },
  brightness: { min: 50, max: 130, step: 1 },
  shadow: { min: 0, max: 200, step: 5 },
  highlight: { min: 0, max: 200, step: 5 },
})

/** One group's seven flat fields, each volatile so edits never restart the row.
 * Field defaults come from GROUP_DEFAULTS where overridden, else PRESET. */
function groupFields(key) {
  const fallback = (field) => (GROUP_DEFAULTS[key] && GROUP_DEFAULTS[key][field] !== undefined ? GROUP_DEFAULTS[key][field] : PRESET[field])
  return {
    [key + '_on']: z.boolean().default(true).volatile(),
    [key + '_blur']: z.number().min(RANGE.blur.min).max(RANGE.blur.max).step(RANGE.blur.step).default(fallback('blur')).volatile(),
    [key + '_tint']: z.number().min(RANGE.tint.min).max(RANGE.tint.max).step(RANGE.tint.step).default(fallback('tint')).volatile(),
    [key + '_saturate']: z.number().min(RANGE.saturate.min).max(RANGE.saturate.max).step(RANGE.saturate.step).default(fallback('saturate')).volatile(),
    [key + '_brightness']: z.number().min(RANGE.brightness.min).max(RANGE.brightness.max).step(RANGE.brightness.step).default(fallback('brightness')).volatile(),
    [key + '_shadow']: z.number().min(RANGE.shadow.min).max(RANGE.shadow.max).step(RANGE.shadow.step).default(fallback('shadow')).volatile(),
    [key + '_highlight']: z.number().min(RANGE.highlight.min).max(RANGE.highlight.max).step(RANGE.highlight.step).default(fallback('highlight')).volatile(),
  }
}

/**
 * The live preference. One global switch plus one seven-field group per
 * surface bundle, all flat volatile scalars (see the header note).
 */
export const Config = z.object({
  [SETTINGS_FIELD]: z.boolean().default(DEFAULT_ENABLED).volatile(),
  ...GROUPS.reduce((fields, key) => Object.assign(fields, groupFields(key)), {}),
  // The bottom status capsules' layout: 'merged' rebuilds ONE glass capsule on
  // the dock's slot wrapper around both stat pills (the 0.2.x combined-chip
  // look); 'split' frosts each stat pill separately. Volatile like the rest —
  // a layout flip must not restart the row.
  chips_style: z.union([z.const('merged'), z.const('split')]).default('merged').volatile(),
  ...WALLPAPER_FIELDS(),
})

// ------------------------------------------------------------------ wallpaper

/** Wallpaper Config fields; matches the client's wallpaper snapshot reader. */
export const WALLPAPER_FIELDS_KEYS = Object.freeze({
  on: 'wallpaper_on',
  path: 'wallpaper_path',
  fit: 'wallpaper_fit',
  dim: 'wallpaper_dim',
  keep: 'wallpaper_keep',
})

/** Fresh wallpaper defaults: off, no path, cover fit, no veil. Dim is
 * bidirectional: negative darkens (black veil), positive lightens (white).
 * `wallpaper_keep` governs the upload store: true keeps every picked
 * wallpaper, false prunes the previous ones once a new file lands. */
export function WALLPAPER_FIELDS() {
  return {
    wallpaper_on: z.boolean().default(false).volatile(),
    wallpaper_path: z.string().default('').volatile(),
    wallpaper_fit: z.union([z.const('cover'), z.const('contain')]).default('cover').volatile(),
    wallpaper_dim: z.number().min(-100).max(100).step(1).default(0).volatile(),
    wallpaper_keep: z.boolean().default(true).volatile(),
  }
}

/**
 * The HTTP route the served wallpaper file lives under. It is a prefix route
 * nested INSIDE the client-modules `/plugins` namespace — the web server's
 * longest-prefix match picks the deeper one, so the bundle route is untouched.
 * The local file path itself never travels in the URL; it is read from Config
 * at request time, so a path edit takes effect on the next fetch (the ETag is
 * derived from the file's size+mtime, which also busts the browser cache).
 */
export const WALLPAPER_ROUTE = '/plugins/dsh-composer-glass/wallpaper'

/**
 * The exact route accepting wallpapers picked through the settings panel's
 * file dialog (POST). Exact beats any prefix in the web server's matcher, and
 * the prefix match itself requires a `/` boundary, so this path can never be
 * swallowed by — or collide with — the serving route above.
 */
export const WALLPAPER_UPLOAD_ROUTE = WALLPAPER_ROUTE + '/upload'

/**
 * The exact route the client consults once per load to learn whether this
 * profile is a FIRST install (see `wallpaperStatus`). Answers `seed: true`
 * only when the profile patch has no `composer-glass` row yet, plus the
 * bundled default wallpaper's absolute path to write into `wallpaper_path`.
 */
export const WALLPAPER_STATUS_ROUTE = WALLPAPER_ROUTE + '/status'

/** The bundled default wallpaper shipped inside the package. */
export const DEFAULT_WALLPAPER_FILE = 'wallpaper-default.png'

/** This package's own root, derived from this module's location (lib/ → root). */
export const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/** The default wallpaper asset, bundled under images/. */
export const DEFAULT_WALLPAPER_PATH = join(PLUGIN_ROOT, 'images', DEFAULT_WALLPAPER_FILE)

/**
 * Locate THIS install's profile by scanning the harness home's profiles for
 * a plugin directory that resolves back to this very package. Both layouts
 * resolve here: a production install is a real directory under
 * `profiles/<name>/node_modules/dsh-composer-glass`, and a plugin-manager
 * install of a dev checkout is a junction (pnpm link) pointing at it — Node
 * loads this module through the link, so the module path is the REAL path
 * and the link is what matches. Returns the owning profile's directory, or
 * null when no profile carries this package (bare `node --test` runs).
 */
export function discoverOwnProfile(profilesDir = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles'), selfPath = PLUGIN_ROOT) {
  // The dsh CLI starts the host in-process with its `--profile <name>` flag
  // intact, so prefer that explicit name: the realpath scan below cannot
  // disambiguate several profiles linking the same checkout (web + desktop +
  // scratch copies all realpath to this repo and the scan would answer the
  // first hit, mis-reading another profile's patch for this one's).
  let argvProfile = null
  const argv = Array.isArray(process.argv) ? process.argv : []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--profile') argvProfile = argv[i + 1] ?? null
    else if (typeof arg === 'string' && arg.startsWith('--profile=')) argvProfile = arg.slice('--profile='.length)
  }
  if (argvProfile) {
    const dir = join(profilesDir, argvProfile)
    let stat = null
    try {
      stat = statSync(dir)
    } catch {
      stat = null
    }
    if (stat?.isDirectory()) return dir
    // A named profile that does not exist is not ours to guess — fall through
    // to the scan rather than returning a directory nothing lives in.
  }
  let self = null
  try {
    self = realpathSync(selfPath)
  } catch {
    return null
  }
  let entries = []
  try {
    entries = readdirSync(profilesDir, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const own = join(profilesDir, entry.name, 'node_modules', 'dsh-composer-glass')
    let real = null
    try {
      real = realpathSync(own)
    } catch {
      continue // not installed in this profile, or a dangling link
    }
    if (real === self) return join(profilesDir, entry.name)
  }
  return null
}

/** Convenience: the owning profile's patch file, or null outside any profile. */
export function discoverPatchPath(profilesDir, selfPath) {
  const profileDir = discoverOwnProfile(profilesDir, selfPath)
  return profileDir ? join(profileDir, 'cordis.patch.yml') : null
}

/**
 * Whether a patch leaves the wallpaper section untouched. dsh's plugin
 * manager creates the `composer-glass` row the moment the plugin is
 * installed, so row EXISTENCE says nothing about user history — the row's
 * config does: any `wallpaper_*` key (a path on record, an explicit on/off)
 * is a persisted gesture and vetoes seeding. A missing row or a missing
 * patch file counts as virgin. Line-based on purpose (no YAML dependency):
 * the block spans from the row's `- id:` line to the next column-0 `- id:`.
 */
export function patchWallpaperVirgin(patchText) {
  if (typeof patchText !== 'string') return true
  const match = patchText.match(/^[ \t]*-[ \t]*id:[ \t]*['"]?composer-glass['"]?[ \t]*$/m)
  if (!match) return true
  const rest = patchText.slice(match.index + match[0].length)
  const nextRow = rest.search(/^- id:/m)
  const block = nextRow < 0 ? rest : rest.slice(0, nextRow)
  return !/^[ \t]+wallpaper_\w+:[ \t]*/m.test(block)
}

/**
 * Answer the client's per-load first-install probe. `seed` is true only when
 * the owning profile's patch leaves the wallpaper section virgin AND the
 * bundled asset exists — every other case (a configured wallpaper, a toggled
 * switch, an unreadable patch, a missing asset, a bare test run) answers
 * false, so a seeding write can never land where it is not wanted. Because
 * the first seeding write lands `wallpaper_path` in the row, the answer
 * self-retires: the probe fires at most once per profile lifetime, and a
 * partially-persisted previous attempt simply retries next boot. The asset
 * path rides along so the client writes a real absolute path the serve
 * route can stream.
 */
export function wallpaperStatus(patchPath = discoverPatchPath(), assetPath = DEFAULT_WALLPAPER_PATH) {
  return async (req, res) => {
    let seed = false
    if (patchPath && existsSync(assetPath)) {
      let text = ''
      try {
        text = await readFile(patchPath, 'utf8')
      } catch (err) {
        // A MISSING patch is a virgin profile — exactly the seedable case.
        // Any other read failure stays conservative: never seed on doubt.
        text = err.code === 'ENOENT' ? '' : null
      }
      if (text !== null) seed = patchWallpaperVirgin(text)
    }
    res.statusCode = 200
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.end(JSON.stringify({ seed, path: assetPath }))
  }
}

/** Hard cap for one upload; beyond it the request is destroyed with a 413. */
export const WALLPAPER_UPLOAD_LIMIT = 512 * 1024 * 1024

/**
 * Where picked wallpapers land: the harness home's `storages` area, under the
 * plugin's own directory (`DSH_HOME` honours the same override the harness
 * reads). The host invents every filename, so a client-supplied name can
 * never traverse out of this directory.
 */
function wallpaperStoreDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'storages', 'composer-glass')
}

/** Media content types this plugin knows how to declare. */
const MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.ogv': 'video/ogg',
}

/**
 * Media kind for a wallpaper path: 'image', 'video', or null when the
 * extension is unknown (the client refuses to render unknown kinds).
 */
export function kindFor(filePath) {
  const ext = extname(String(filePath || '')).toLowerCase()
  if (MIME_BY_EXT[ext]?.startsWith('image/')) return 'image'
  if (MIME_BY_EXT[ext]?.startsWith('video/')) return 'video'
  return null
}

/** Content type for a wallpaper path; unknown extensions fall back to octet-stream. */
export function mimeFor(filePath) {
  return MIME_BY_EXT[extname(String(filePath || '')).toLowerCase()] || 'application/octet-stream'
}

/**
 * Trim a wallpaper path and strip ONE matching pair of surrounding quotes.
 * Windows' `copy as path` hands you `"E:\a b\c.jpg"` and the quoted form must
 * stat like the bare one; unmatched quotes survive untouched (quotes cannot
 * appear in Windows filenames, so the ambiguity is theoretical only).
 */
export function normalizeWallpaperPath(raw) {
  let out = String(raw ?? '').trim()
  const quote = out.length > 1 ? out[0] : ''
  if ((quote === '"' || quote === "'") && out.charAt(out.length - 1) === quote) {
    out = out.slice(1, -1).trim()
  }
  return out
}

/**
 * Parse one `Range: bytes=...` header against a known size. Returns
 * `{ start, end }` (end inclusive, clamped to size-1), `null` when the header
 * is absent or syntactically ignorable, and `'invalid'` when it is
 * unsatisfiable (the caller answers 416). Only the first range of a list is
 * honoured — media elements request one range at a time.
 * @returns {{start: number, end: number} | 'invalid' | null}
 */
export function parseRange(header, size) {
  if (typeof header !== 'string' || !header.startsWith('bytes=')) return null
  const spec = header.slice(6).split(',')[0].trim()
  const match = /^(\d*)-(\d*)$/.exec(spec)
  if (!match || (match[1] === '' && match[2] === '')) return 'invalid'
  let start
  let end
  if (match[1] === '') {
    // Suffix form: the LAST N bytes.
    const suffix = Number(match[2])
    if (suffix === 0) return 'invalid'
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
  }
  if (!Number.isSafeInteger(start) || start >= size || start > end) return 'invalid'
  return { start, end }
}

/**
 * Unwrap a volatile Config field. The loader resolves the plugin's Config with
 * `resolveConfig`, so every `.volatile()` field arrives as a frozen
 * `{ get() }` live reference — `form.set` commits land in that reference
 * (`updateVolatile`) and are visible to the next `get()`. Plain values pass
 * through untouched, which keeps the handler testable with bare objects.
 */
function unwrap(value) {
  return value && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
}

/**
 * Serve the configured wallpaper file over the Web carrier. The handler reads
 * the live Config on every request, answers GET with byte ranges (206) so the
 * video element can loop/seek, and revalidates through an ETag built from the
 * file's size+mtime — a path or file change gets a fresh ETag, so the browser
 * refetches without any cache-busting query.
 *
 * The config comes from `apply`'s SECOND parameter, NOT from `ctx.config`:
 * cordis 4 gates the context's `config` property on an inject declaration and
 * throws `cannot get property "config" without inject` on any read — the
 * request-time read this handler originally used turned every GET/HEAD into a
 * bare 400 (the webServer wrapper's handler-rejection response), which the
 * browser rendered as a broken-image glyph at the media box's top-left corner.
 * The second parameter IS the fiber's resolved config: its volatile references
 * stay live across `form.set` commits, and a non-volatile change reloads the
 * fiber and re-runs `apply` with a fresh object.
 *
 * The route registers through the callback form of `ctx.inject`: the web
 * composition carries the `webServer` service, the Electron desktop build
 * does not (it loads the renderer from file:// and never starts node:http) —
 * there the callback simply never fires and the plugin still loads.
 *
 * The configured path is a free-form string, so the handler serves ONLY the
 * media kinds `kindFor` recognises (the upload route's whitelist): without
 * that gate the route would stream any readable file over HTTP for whatever
 * path lands in the config.
 */
export function serveWallpaper(config) {
  return async (req, res) => {
    const send = (code, message) => {
      res.statusCode = code
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ code: message }))
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD')
      send(405, 'method-not-allowed')
      return
    }
    // Quoted `copy as path` strings must stat like the bare path (see
    // normalizeWallpaperPath).
    const filePath = normalizeWallpaperPath(unwrap(config?.wallpaper_path))
    if (!unwrap(config?.wallpaper_on) || filePath === '') {
      send(404, 'no-wallpaper')
      return
    }
    // Media gate: the config path is free-form, so the route refuses anything
    // that is not a media kind the client would render anyway. Without it the
    // route would stream ANY readable file over HTTP for whatever path lands
    // in the config (the whitelist mirrors the upload route's check).
    if (kindFor(filePath) === null) {
      send(415, 'unsupported-media-type')
      return
    }
    let fileStat
    try {
      fileStat = await stat(filePath)
    } catch {
      send(404, 'wallpaper-not-found')
      return
    }
    if (!fileStat.isFile()) {
      send(404, 'wallpaper-not-found')
      return
    }
    const size = fileStat.size
    const etag = '"' + size + '-' + Math.round(fileStat.mtimeMs) + '"'
    if (req.headers['if-none-match'] === etag) {
      res.statusCode = 304
      res.end()
      return
    }
    const headers = {
      'content-type': mimeFor(filePath),
      'accept-ranges': 'bytes',
      'cache-control': 'no-cache',
      etag,
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, { ...headers, 'content-length': size })
      res.end()
      return
    }
    const range = parseRange(req.headers.range, size)
    if (range === 'invalid') {
      res.writeHead(416, { 'content-range': 'bytes */' + size })
      res.end()
      return
    }
    let stream
    try {
      stream = createReadStream(filePath, range === null ? undefined : { start: range.start, end: range.end })
    } catch {
      send(404, 'wallpaper-not-found')
      return
    }
    stream.on('error', () => res.destroy())
    if (range === null) {
      res.writeHead(200, { ...headers, 'content-length': size })
    } else {
      res.writeHead(206, {
        ...headers,
        'content-range': 'bytes ' + range.start + '-' + range.end + '/' + size,
        'content-length': range.end - range.start + 1,
      })
    }
    stream.pipe(res)
  }
}

/**
 * Accept one wallpaper picked through the settings panel. A renderer
 * `<input type="file">` can never know absolute paths, so the BYTES travel:
 * the request body is the raw file, the original name rides the
 * `x-dsh-filename` header (extension only is honoured), and the host stores
 * it under a generated name in the plugin's storage directory. The answer is
 * the absolute path the client writes into `wallpaper_path` — from there the
 * ordinary serve route, ETag and Config flow take over, unchanged.
 *
 * The body STREAMS into a `.part` file that is renamed into place only after
 * the whole body lands: the earlier in-memory buffering peaked near the cap
 * (512 MiB of chunks plus the concat copy) for every upload. Every failure
 * path removes the partial file, so a failed upload never leaves a
 * `wallpaper-*` name behind — and the keep-only-current pruner's pattern
 * (`wallpaper-<digits>.<ext>`) cannot match a `.part` name anyway.
 */
export function saveWallpaperUpload(config) {
  return async (req, res) => {
    const send = (code, payload) => {
      res.statusCode = code
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(JSON.stringify(payload))
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      send(405, { code: 'method-not-allowed' })
      return
    }
    const rawName = String(req.headers['x-dsh-filename'] || '')
    let filename = rawName
    try {
      filename = decodeURIComponent(rawName)
    } catch {
      // A malformed escape keeps the raw name; kindFor rejects it below.
    }
    if (kindFor(filename) === null) {
      send(415, { code: 'unsupported-media-type' })
      return
    }
    const dir = wallpaperStoreDir()
    const currentName = 'wallpaper-' + Date.now() + extname(filename).toLowerCase()
    const target = join(dir, currentName)
    const partPath = target + '.part'
    let bytes = 0
    let stream = null

    /** Close the write stream (if any) and remove the partial file. */
    const discardPartial = () =>
      new Promise((resolve) => {
        // Await the unlink before resolving: the thread pool can run the
        // caller's next fs operation concurrently with the unlink (a test's
        // readdir right after the handler settles, for one), which would
        // still observe the .part file — the flaky "no partial file survives"
        // assertion. Chaining resolve onto the unlink closes that window.
        const remove = () => {
          unlink(partPath).catch(() => {}).then(resolve, resolve)
        }
        if (!stream || stream.closed) return remove()
        stream.once('close', remove)
        stream.destroy()
      })

    try {
      try {
        await mkdir(dir, { recursive: true })
      } catch {
        send(500, { code: 'store-failed' })
        return
      }
      stream = createWriteStream(partPath)
      // Tag every stream-borne error as a store failure so the catch below
      // can tell a disk problem (500) from a request-read problem (400).
      stream.on('error', (err) => { err.storeFailed = true })
      for await (const chunk of req) {
        bytes += chunk.length
        if (bytes > WALLPAPER_UPLOAD_LIMIT) {
          // Tearing down the iteration stops the request, exactly like the
          // buffered version's req.destroy(); the 413 rides the catch.
          throw Object.assign(new Error('upload too large'), { code: 'too-large' })
        }
        if (!stream.write(chunk)) {
          // Backpressure: stop pulling from the request until the stream's
          // buffer empties — otherwise a fast client makes the host buffer
          // the whole body in memory, the very spike this rewrite removes.
          await new Promise((resolve, reject) => {
            const settle = (err) => {
              stream.removeListener('drain', onDrain)
              stream.removeListener('error', onError)
              if (err) reject(err)
              else resolve()
            }
            const onDrain = () => settle()
            const onError = (err) => settle(err)
            stream.once('drain', onDrain)
            stream.once('error', onError)
          })
        }
      }
      await new Promise((resolve, reject) => {
        stream.end((err) => {
          if (err) { err.storeFailed = true; reject(err) } else resolve()
        })
      })
      if (bytes === 0) {
        await discardPartial()
        send(400, { code: 'empty-upload' })
        return
      }
      try {
        await rename(partPath, target)
      } catch (err) {
        err.storeFailed = true
        throw err
      }
    } catch (err) {
      await discardPartial()
      if (err && err.code === 'too-large') send(413, { code: 'too-large' })
      else if (err && err.storeFailed) send(500, { code: 'store-failed' })
      else send(400, { code: 'upload-read-failed' })
      return
    }
    // Keep-only-current mode: once the new file is safely on disk, prune the
    // store of earlier uploads — strictly files this plugin generated
    // (`wallpaper-<timestamp>.<ext>`), never anything else that may share the
    // directory. Best effort: a failed cleanup never fails the upload.
    if (unwrap(config?.wallpaper_keep) === false) {
      try {
        const entries = await readdir(dir)
        await Promise.all(entries
          .filter((name) => name !== currentName && /^wallpaper-\d+\.[a-z0-9]+$/i.test(name))
          .map((name) => unlink(join(dir, name))))
      } catch {
        // Leave the stale copies; the next pick tries again.
      }
    }
    send(200, { path: target })
  }
}

/**
 * The Host registers the wallpaper route and owns nothing else: the effect is
 * CSS applied by the browser half, and the preference is owned by Config.
 * `config` is apply's second parameter (the fiber's resolved Config — see
 * `serveWallpaper` for why `ctx.config` is not an option).
 */
export function apply(ctx, config) {
  ctx.inject(['webServer'], (webCtx) => {
    ctx.effect(() => webCtx.webServer.register({
      kind: 'prefix',
      path: WALLPAPER_ROUTE,
      handler: serveWallpaper(config),
    }), 'composer-glass: wallpaper route')
    ctx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: WALLPAPER_UPLOAD_ROUTE,
      handler: saveWallpaperUpload(config),
    }), 'composer-glass: wallpaper upload route')
    ctx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: WALLPAPER_STATUS_ROUTE,
      handler: wallpaperStatus(),
    }), 'composer-glass: wallpaper status route')
  })
}
