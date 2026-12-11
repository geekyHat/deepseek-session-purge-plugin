/**
 * Session Purge — permanent session deletion for DSH.
 *
 * DSH can archive sessions but never delete them: archived logs stay on disk
 * forever. This plugin removes the persisted session logs themselves — one
 * session, a list of sessions, or every non-live session at once — through a
 * single Host operation exposed as both an agent tool (`purge_session`) and
 * the human command `/purge-sessions`.
 *
 * Deletion targets the per-session directory the mounted persistence backend
 * reports for each session (`sessionPersistence.stat().location`), guarded so
 * only a directory whose last segment re-encodes to the requested session id
 * — and, when the JSONL backend's root config is readable, strictly under
 * that root — is removed. The project directory is removed too when the purge
 * empties it.
 *
 * Live sessions are refused by default: a running session owns its log through
 * a write handle, and deleting the file from under a writer would silently
 * break its durability.
 *
 * Opt-in `purgeLiveSessions` lifts that refusal: the plugin then removes the
 * live session from the host's live store through the store's own detach seam
 * (feature-detected and guarded — see `detachLiveSession`) before deleting
 * the log, so the removal is instant. The seam is not part of the public
 * service contract; when a DSH version moves it, purges fall back to the
 * explicit refusal with a clear reason instead of guessing.
 *
 * Derived state self-heals after deletion: the session-query search index
 * drops rows for sessions the backend no longer lists on its next reconcile,
 * and workspace membership filters out ids that no longer resolve.
 *
 * The plugin is deliberately self-contained: it imports no `@deepseek-ai/*`
 * package at runtime. The tool definition is hand-built from the raw JSON
 * Schema subset the tool registry enforces, so the bundle loads from any
 * install location without a dependency tree beside it.
 *
 * @module @local/dsh-session-purge
 */

import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { lstat, rm, rmdir } from 'node:fs/promises'
import { readFileSync } from 'node:fs'

/** Cordis plugin identity. */
export const name = 'session-purge'

/** Release identity, shared with the package manager metadata. */
export const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version

/** Services this plugin cannot work without. */
export const inject = ['tools', 'sessions', 'sessionPersistence']

/** The exact token a bulk purge must carry, on both surfaces. */
export const BULK_CONFIRM_TOKEN = 'DELETE-ALL'

/**
 * Remove one live session from the host's live store through the store's own
 * detach seam: an entered session's detach closure runs the store's
 * `detachEntered`, which drops the store entry and emits `session/disposed` —
 * the persistence backend drains and closes the session's write handle on that
 * edge. The seam is private to the store implementation, so it is
 * feature-detected and every failure is reported as a reason instead of being
 * guessed around.
 * @param ctx - the plugin context.
 * @param id - the live session id to detach.
 * @returns undefined when detached or already gone; else the refusal reason.
 */
async function detachLiveSession(ctx, id) {
  const store = ctx.sessions?.store
  if (!(store instanceof Map)) {
    return 'the session store exposes no detach seam in this DSH version'
  }
  const entry = store.get(id)
  if (entry === undefined) return undefined
  if (typeof entry?.detach !== 'function') {
    return 'the live session entry exposes no detach function'
  }
  // Shape guard: entries that no longer look like entered sessions mean the
  // private seam has drifted. Refuse rather than invoke an unknown contract
  // with unknown effects.
  if (entry.id !== id || entry.session?.id !== id) {
    return 'the live session entry does not match the store contract'
  }
  try {
    entry.detach()
  } catch (error) {
    return `detaching the live session failed: ${errorMessage(error)}`
  }
  if (ctx.sessions.get(id) === undefined) return undefined
  // A detach requested while a publication is in flight defers until the
  // publication unwinds; give it a bounded chance to complete.
  if (entry.detachRequested === true) {
    for (let attempt = 0; attempt < 40 && ctx.sessions.get(id) !== undefined; attempt += 1) {
      await sleep(50)
    }
    if (ctx.sessions.get(id) === undefined) return undefined
  }
  return 'the session is still live after detach; it may be mid-publication'
}

/** Error message text for a thrown value. */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Wait without blocking the event loop. */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Discard any unread request body so an early error reply cannot desync a
 * keep-alive connection. Best effort: a dead stream is not our problem.
 * @param request - the incoming HTTP request.
 */
function drainRequest(request) {
  try {
    request.resume()
  } catch {
    // Nothing readable to discard.
  }
}

/**
 * Encode one path segment the way the JSONL session-persistence backend does,
 * so a purge can verify a directory name against the session id it claims to
 * hold. Mirrors `encodeSegment` in `dsh-session-persistence-jsonl`.
 * @param raw - the string to encode; must be non-empty.
 * @returns the escaped single path segment.
 */
function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * The JSONL backend's configured session root, when its activation is live
 * and exposes a string root. Used only as an extra containment guard; a
 * backend without that config still purges through the segment guard.
 * @param ctx - the plugin context.
 * @returns the resolved root, or undefined when unknown.
 */
function jsonlRoot(ctx) {
  try {
    const synced = ctx.get('config')?.resolveConfigByPackage?.('@deepseek-ai/dsh-session-persistence-jsonl')
    const root = synced?.root
    return typeof root === 'string' && root.length > 0 ? resolve(root) : undefined
  } catch {
    return undefined
  }
}

/**
 * Decide whether `dir` is safe to delete for `id`: its last segment must
 * re-encode to the session id, and — when the backend root is known — the
 * directory must sit at least two levels under that root (project directory,
 * then session directory).
 * @param ctx - the plugin context.
 * @param id - the session id the directory claims to hold.
 * @param dir - the candidate directory to delete.
 * @returns a refusal reason, or undefined when the path passes every guard.
 */
function containmentRefusal(ctx, id, dir) {
  if (basename(dir) !== encodeSegment(id)) {
    return `directory name does not encode session id '${id}'`
  }
  const root = jsonlRoot(ctx)
  if (root === undefined) return undefined
  const rel = relative(root, resolve(dir))
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return `directory is outside the session root '${root}'`
  }
  if (rel.split(sep).length < 2) {
    return `directory sits directly under the session root '${root}', not in a project directory`
  }
  return undefined
}

/**
 * Best-effort session title for display: the live projection when the session
 * is live, otherwise the projection cache. Titles are decorative — any
 * absence or failure yields null.
 * @param ctx - the plugin context.
 * @param header - the session header to read the title for.
 * @returns the title, or null when unavailable.
 */
function readTitle(ctx, header) {
  try {
    const live = ctx.sessions.get(header.id)
    if (live !== undefined) {
      const projections = ctx.get('sessionProjections')
      if (projections === undefined) return null
      return projections.snapshot(live, ['title']).values.title ?? null
    }
    const cache = ctx.get('sessionProjectionCache')
    if (cache === undefined) return null
    const snapshot = cache.cachedSnapshot(header, ['title']) ?? cache.cachedPredecessorTitle(header)
    return snapshot?.values.title ?? null
  } catch {
    return null
  }
}

/**
 * Permanently delete one stored session: its whole session-owned directory
 * under the persistence root, plus the project directory when the purge
 * empties it. Live sessions are refused; a session with no materialized file
 * has nothing to delete.
 * @param ctx - the plugin context.
 * @param id - the session id to purge.
 * @param signal - caller cancellation, forwarded to metadata reads.
 * @returns one outcome row: deleted, skipped, not-found, or error.
 */
async function purgeOne(ctx, id, signal, config) {
  const base = { session_id: id }
  if (ctx.sessions.get(id) !== undefined) {
    if (config?.purgeLiveSessions !== true) {
      return {
        ...base,
        status: 'skipped-live',
        detail: 'the session is live in this host; enable purgeLiveSessions to detach and delete it now, or close it / restart the host first',
      }
    }
    const failure = await detachLiveSession(ctx, id)
    if (failure !== undefined) {
      return { ...base, status: 'skipped-live', detail: `the session is live and could not be detached: ${failure}` }
    }
    // Detached: the session is no longer live, so its log is free to go.
  }
  let snapshot
  try {
    snapshot = await ctx.sessionPersistence.stat(id, { signal })
  } catch (error) {
    return { ...base, status: 'error', detail: `could not read session metadata: ${errorMessage(error)}` }
  }
  if (snapshot === undefined) {
    return { ...base, status: 'not-found', detail: 'session persistence holds no such session' }
  }
  const header = snapshot.header
  const info = {
    ...base,
    title: readTitle(ctx, header),
    live: false,
    origin: header.origin ?? null,
    created_at: new Date(header.createdAt).toISOString(),
    size_bytes: snapshot.sizeBytes ?? null,
    event_count: snapshot.eventCount ?? null,
    format_status: snapshot.formatStatus ?? null,
  }
  if (snapshot.location === undefined) {
    return { ...info, status: 'skipped-no-artifact', detail: 'the session has no materialized file on disk' }
  }
  const dir = dirname(snapshot.location.path)
  const refusal = containmentRefusal(ctx, id, dir)
  if (refusal !== undefined) {
    return { ...info, status: 'error', detail: `refusing to delete '${dir}': ${refusal}` }
  }
  let dirStat
  try {
    dirStat = await lstat(dir)
  } catch {
    return { ...info, status: 'skipped-no-artifact', detail: `the directory '${dir}' is already gone` }
  }
  if (!dirStat.isDirectory()) {
    return { ...info, status: 'error', detail: `'${dir}' exists but is not a directory` }
  }
  // Re-check liveness: a concurrent resume between the check above and the
  // deletion would put a live writer under the directory about to be removed;
  // refuse instead of breaking a running session. The window shrinks to the
  // microseconds between this check and the rm, which no caller-side guard
  // can close without holding a store-level lock.
  if (ctx.sessions.get(id) !== undefined) {
    return { ...info, status: 'skipped-live', detail: 'the session became live again during purge; nothing was deleted' }
  }
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch (error) {
    return { ...info, status: 'error', detail: `could not delete '${dir}': ${errorMessage(error)}` }
  }
  // Best effort: remove the project directory when this purge emptied it.
  try {
    await rmdir(dirname(dir))
  } catch {
    // Not empty or already gone: nothing to do.
  }
  // Detaching a live session emits removal BEFORE its log is deleted; cold
  // sessions emit nothing at all. Publish the controller's existing remote
  // event only after the disk operation succeeds, on every purge surface.
  // UI notification failure must never turn a completed deletion into an error.
  try {
    ctx.emit('api-session/removed', id)
  } catch {
    // The Web UI also pulls the authoritative list after a successful POST.
  }
  return { ...info, status: 'deleted', detail: `removed '${dir}'` }
}

/**
 * Enumerate every stored session plus every live session, with the metadata
 * the purge decision needs. Header-only: no cold log is opened. Live sessions
 * the backend has not materialized (or no longer lists) are appended so the
 * listing matches its contract: stored AND live.
 * @param ctx - the plugin context.
 * @param signal - caller cancellation, forwarded to the backend listing.
 * @param config - the resolved plugin config, for the `purgeable` verdict.
 * @returns one row per session, ordered by id.
 */
async function listSessions(ctx, signal, config) {
  const snapshots = await ctx.sessionPersistence.list({ signal })
  const liveSessions = ctx.sessions.list()
  const liveIds = new Set(liveSessions.map(session => session.id))
  const storedIds = new Set(snapshots.map(snapshot => snapshot.header.id))
  const rows = snapshots.map((snapshot) => {
    const header = snapshot.header
    const live = liveIds.has(header.id)
    return {
      session_id: header.id,
      status: 'listed',
      title: readTitle(ctx, header),
      live,
      origin: header.origin ?? null,
      created_at: header.createdAt === undefined ? null : new Date(header.createdAt).toISOString(),
      size_bytes: snapshot.sizeBytes ?? null,
      event_count: snapshot.eventCount ?? null,
      format_status: snapshot.formatStatus ?? null,
      purgeable: live ? config?.purgeLiveSessions === true : snapshot.location !== undefined,
      detail: null,
    }
  })
  for (const session of liveSessions) {
    if (storedIds.has(session.id)) continue
    const header = session.header ?? {}
    rows.push({
      session_id: session.id,
      status: 'listed',
      title: readTitle(ctx, header),
      live: true,
      origin: header.origin ?? null,
      created_at: header.createdAt === undefined ? null : new Date(header.createdAt).toISOString(),
      size_bytes: null,
      event_count: null,
      format_status: null,
      purgeable: config?.purgeLiveSessions === true,
      detail: config?.purgeLiveSessions === true ? null : 'live session with no materialized log',
    })
  }
  rows.sort((a, b) => (a.session_id < b.session_id ? -1 : a.session_id > b.session_id ? 1 : 0))
  return rows
}

/**
 * Purge the exact ids, in order, reporting one outcome row per id.
 * @param ctx - the plugin context.
 * @param ids - the session ids to purge.
 * @param signal - caller cancellation.
 * @returns the outcome rows, in the requested order.
 */
async function purgeByIds(ctx, ids, signal, config) {
  const results = []
  for (const id of ids) {
    results.push(await purgeOne(ctx, id, signal, config))
  }
  return results
}

/**
 * Purge every session the backend lists plus every live session (live ones are
 * detached first when `purgeLiveSessions` is on, else reported as skipped).
 * Subagent sessions follow `includeSubagents`. The dispatching session is
 * excluded: purging the session that runs the bulk would delete the log under
 * the very turn reporting the outcome.
 * @param ctx - the plugin context.
 * @param config - the resolved plugin config.
 * @param signal - caller cancellation.
 * @param excludeSessionId - the dispatching session id, skipped when known.
 * @returns the outcome rows, ordered by id.
 */
async function purgeAllSessions(ctx, config, signal, excludeSessionId) {
  const snapshots = await ctx.sessionPersistence.list({ signal })
  const ids = new Map()
  for (const snapshot of snapshots) {
    if (!config.includeSubagents && snapshot.header.origin === 'subagent') continue
    ids.set(snapshot.header.id, true)
  }
  for (const session of ctx.sessions.list()) {
    if (!config.includeSubagents && session.header.origin === 'subagent') continue
    ids.set(session.id, true)
  }
  if (excludeSessionId !== undefined && excludeSessionId !== null) ids.delete(excludeSessionId)
  const ordered = [...ids.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return purgeByIds(ctx, ordered, signal, config)
}

/**
 * One-line summary of a purge outcome list.
 * @param results - the outcome rows.
 * @returns a compact status tally.
 */
function summarize(results) {
  const counts = new Map()
  for (const row of results) counts.set(row.status, (counts.get(row.status) ?? 0) + 1)
  const parts = [...counts.entries()].map(([status, count]) => `${String(count)} ${status}`)
  return parts.length === 0 ? 'nothing to do' : parts.join(', ')
}

/** The route path the Web UI's delete menu entry posts to. */
export const PURGE_ROUTE = '/api/session-purge'

/** Largest request body accepted on the purge route. */
const PURGE_BODY_LIMIT = 8192

/**
 * The Web UI menu's Host entry point: one owner-peer POST purging the
 * session named in the JSON body. The response carries the same outcome
 * row the tool and the command produce, so the dialog can show exactly
 * what happened.
 * @param ctx - the plugin context.
 * @param request - the incoming HTTP request.
 * @param response - the outgoing HTTP response.
 * @param peer - the admitted peer, when the route admission supplied one.
 */
async function handlePurgeRequest(ctx, config, request, response, peer) {
  const send = (status, body) => {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    response.end(JSON.stringify(body))
  }
  if (request.method !== 'POST') {
    drainRequest(request)
    send(405, { ok: false, error: 'method not allowed' })
    return
  }
  if (peer?.principal?.kind !== 'owner') {
    drainRequest(request)
    send(403, { ok: false, error: 'an owner peer is required to purge sessions' })
    return
  }
  let raw = ''
  try {
    request.setEncoding('utf8')
    for await (const chunk of request) {
      raw += chunk
      if (raw.length > PURGE_BODY_LIMIT) {
        drainRequest(request)
        send(413, { ok: false, error: 'request body too large' })
        return
      }
    }
  } catch (error) {
    drainRequest(request)
    send(400, { ok: false, error: `could not read the request body: ${errorMessage(error)}` })
    return
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    send(400, { ok: false, error: 'request body is not valid JSON' })
    return
  }
  const sessionId = parsed?.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256) {
    send(400, { ok: false, error: 'sessionId must be a non-empty string of at most 256 characters' })
    return
  }
  try {
    const row = await purgeOne(ctx, sessionId, undefined, config)
    send(200, { ok: row.status === 'deleted', result: row })
  } catch (error) {
    send(500, { ok: false, error: errorMessage(error) })
  }
}

/** The row schema shared by list and purge results (raw JSON Schema subset). */
const SESSION_ROW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['session_id', 'status'],
  properties: {
    session_id: { type: 'string' },
    status: {
      type: 'string',
      description: "'listed' for list rows; purge rows: 'deleted', 'skipped-live', 'skipped-no-artifact', 'not-found', or 'error'.",
    },
    title: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    live: { type: 'boolean' },
    origin: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    created_at: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    size_bytes: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    event_count: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    format_status: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    purgeable: { type: 'boolean' },
    detail: { oneOf: [{ type: 'string' }, { type: 'null' }] },
  },
}

/** The tool's parameter schema: raw JSON Schema in the registry's subset. */
const TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['list', 'purge'],
      description: "'list' to enumerate sessions; 'purge' to delete permanently.",
    },
    session_ids: {
      type: 'array',
      items: { type: 'string' },
      description: "Session ids to delete (action 'purge'). Mutually exclusive with 'all'.",
    },
    all: {
      type: 'boolean',
      description: "Delete every session that is not live (action 'purge'). Requires confirm.",
    },
    confirm: {
      type: 'string',
      description: `Bulk-purge confirmation; must be exactly "${BULK_CONFIRM_TOKEN}" when 'all' is true.`,
    },
  },
  required: ['action'],
}

/** The tool's output schema: raw JSON Schema in the registry's subset. */
const TOOL_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  required: ['sessions', 'summary'],
  properties: {
    sessions: { type: 'array', items: SESSION_ROW_SCHEMA },
    summary: { type: 'string' },
  },
}

/**
 * Validate the tool arguments the raw schema describes, standing in for the
 * `defineTool` wrapper this self-contained bundle does not import.
 * @param args - the model-supplied arguments.
 * @throws Error listing every violation.
 */
function validateToolArgs(args) {
  const violations = []
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('invalid arguments: expected an arguments object')
  }
  const record = args
  if (record.action !== 'list' && record.action !== 'purge') {
    violations.push("action must be 'list' or 'purge'")
  }
  if (record.session_ids !== undefined) {
    if (!Array.isArray(record.session_ids) || record.session_ids.some(id => typeof id !== 'string')) {
      violations.push('session_ids must be an array of strings')
    }
  }
  if (record.all !== undefined && typeof record.all !== 'boolean') {
    violations.push('all must be a boolean')
  }
  if (record.confirm !== undefined && typeof record.confirm !== 'string') {
    violations.push('confirm must be a string')
  }
  if (violations.length > 0) throw new Error(`invalid arguments: ${violations.join('; ')}`)
}

/** Truncate display text to a maximum length. */
function truncate(text, max) {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/** Human-readable byte size. */
function formatBytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '?'
  if (n < 1024) return `${String(n)} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let value = n / 1024
  let i = 0
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024
    i += 1
  }
  return `${value.toFixed(1)} ${units[i]}`
}

/** Command usage text. */
function usageText() {
  return [
    `Session purge v${version} — permanently delete sessions (stored logs are removed from disk, not archived).`,
    'Usage:',
    '  /purge-sessions list                     list every session with id, title, and size',
    '  /purge-sessions <session-id> [...]       permanently delete the listed sessions',
    `  /purge-sessions all ${BULK_CONFIRM_TOKEN}             permanently delete every non-live session`,
    'Live sessions are always skipped: close them or restart the host, then purge again.',
  ].join('\n')
}

/** Render list rows as command text. */
function formatList(rows) {
  if (rows.length === 0) return 'No stored or live sessions.'
  const lines = rows.map((row) => {
    const title = row.title == null ? '—' : truncate(row.title, 48)
    const size = row.size_bytes == null ? '?' : formatBytes(row.size_bytes)
    const state = row.live ? 'live  ' : 'stored'
    return `${row.session_id}  ${state}  ${size.padStart(9)}  ${row.created_at}  ${title}`
  })
  return [`${String(rows.length)} session(s):`, ...lines].join('\n')
}

/** Render purge outcome rows as command text. */
function formatResults(results) {
  if (results.length === 0) return 'Nothing to do.'
  const lines = results.map((row) => {
    const detail = row.detail == null ? '' : ` (${row.detail})`
    return `- ${row.session_id}: ${row.status}${detail}`
  })
  return [summarize(results), ...lines].join('\n')
}

/**
 * The human command's grammar: no input or 'help' shows usage; 'list'
 * enumerates; 'all DELETE-ALL' bulk-purges; otherwise every token is a
 * session id to purge.
 * @param ctx - the plugin context.
 * @param config - the resolved plugin config.
 * @param invocation - the command invocation.
 * @returns the command result to render in the dispatching UI.
 */
async function handleCommand(ctx, config, invocation) {
  const tokens = invocation.rawInput.trim().split(/\s+/u).filter(token => token.length > 0)
  try {
    if (tokens.length === 0 || tokens[0] === 'help') {
      return { kind: 'success', text: usageText() }
    }
    if (tokens[0] === 'list') {
      const rows = await listSessions(ctx, invocation.signal, config)
      return { kind: 'success', text: formatList(rows) }
    }
    if (tokens[0] === 'all') {
      if (tokens.length !== 2 || tokens[1] !== BULK_CONFIRM_TOKEN) {
        return { kind: 'error', text: `A bulk purge needs the exact confirmation token. Run: /purge-sessions all ${BULK_CONFIRM_TOKEN}` }
      }
      const results = await purgeAllSessions(ctx, config, invocation.signal, invocation.agent?.id)
      return { kind: 'success', text: formatResults(results) }
    }
    const results = await purgeByIds(ctx, tokens, invocation.signal, config)
    return { kind: 'success', text: formatResults(results) }
  } catch (error) {
    return { kind: 'error', text: errorMessage(error) }
  }
}

/**
 * Register the purge tool, the `/purge-sessions` command, and the Web UI's
 * delete-dialog route. The command and route registrations wait for their
 * services through `ctx.inject`, so they load whenever those services become
 * available — including after this plugin applied — and never load in
 * compositions without them. All three call the same Host operation
 * functions.
 * @param ctx - the plugin context.
 * @param config - the plugin row's config; `includeSubagents` defaults to true.
 */
export function apply(ctx, config) {
  const includeSubagents = config?.includeSubagents !== false
  const purgeLive = config?.purgeLiveSessions === true
  ctx.tools.register({
    name: 'purge_session',
    description: 'Permanently delete sessions: remove their stored logs from disk forever. This is not archiving — deleted logs cannot be recovered. action \'list\' returns every stored and live session with its id, title, live flag, and log size. action \'purge\' with session_ids deletes exactly those sessions; action \'purge\' with all: true and confirm: "DELETE-ALL" deletes every session except the one dispatching this call. Live sessions are refused unless the profile enables purgeLiveSessions, in which case they are detached from the live store first. List first, then purge the ids the user named.',
    parameters: TOOL_PARAMETERS,
    environment: 'independent',
    output: {
      schema: TOOL_OUTPUT,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      validateToolArgs(args)
      if (args.action === 'list') {
        const sessions = await listSessions(ctx, exec.signal, { includeSubagents, purgeLiveSessions: purgeLive })
        return { sessions, summary: `${String(sessions.length)} session(s) listed` }
      }
      const ids = args.session_ids ?? []
      const all = args.all === true
      if (all && ids.length > 0) throw new Error("invalid arguments: provide either 'session_ids' or 'all', not both")
      if (!all && ids.length === 0) throw new Error("invalid arguments: action 'purge' needs 'session_ids' or 'all: true'")
      if (all && args.confirm !== BULK_CONFIRM_TOKEN) {
        throw new Error(`invalid arguments: a bulk purge requires confirm: "${BULK_CONFIRM_TOKEN}"`)
      }
      const sessions = all
        ? await purgeAllSessions(ctx, { includeSubagents, purgeLiveSessions: purgeLive }, exec.signal, exec.agent?.id)
        : await purgeByIds(ctx, ids, exec.signal, { includeSubagents, purgeLiveSessions: purgeLive })
      return { sessions, summary: summarize(sessions) }
    },
    presentCall: (args) => {
      if (args === null || typeof args !== 'object') return undefined
      if (args.action === 'list') {
        return { card: 'generic', title: 'List sessions', kind: 'read' }
      }
      if (args.action !== 'purge') return undefined
      return {
        card: 'generic',
        title: args.all === true ? 'Purge all non-live sessions' : `Purge ${String((args.session_ids ?? []).length)} session(s)`,
        kind: 'delete',
        rawInput: args.all === true ? { all: true } : { session_ids: args.session_ids },
      }
    },
  })

  // Command registration waits for the commands service through ctx.inject,
  // mirroring how DSH's own host plugins take optional services: a one-shot
  // ctx.get() here races the commands fiber on cold boot and silently drops
  // /purge-sessions when the service is not provided yet.
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.effect(() => commandCtx.commands.register({
      definitionId: '@local/dsh-session-purge',
      name: 'purge-sessions',
      description: 'Permanently delete sessions: list them, purge by id, or purge all non-live sessions.',
      input: { hint: 'list | <session-id> [...] | all DELETE-ALL' },
      handler: invocation => handleCommand(ctx, { includeSubagents, purgeLiveSessions: purgeLive }, invocation),
    }), 'session-purge command')
  })

  // The Web UI's session-menu delete entry posts here; route auth is required
  // by default and the handler additionally admits owner peers only.
  // Registration waits for the webServer service through ctx.inject — the
  // pattern DSH's own host plugins (e.g. host-authentication-token) use for
  // HTTP routes. A one-shot ctx.get() here raced the webserver fiber on cold
  // boot: when the service was not provided yet, the route was silently
  // skipped while the plugin still reported active, and every Web UI delete
  // answered 404 until the next warm reload. The callback also re-runs if the
  // web server is ever replaced, and never runs in compositions without one,
  // where the tool and command suffice.
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: PURGE_ROUTE,
      handler: (request, response, peer) => handlePurgeRequest(ctx, config, request, response, peer),
    }), 'session-purge web route')
  })
}
