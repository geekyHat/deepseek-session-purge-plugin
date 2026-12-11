import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { apply, PURGE_ROUTE } from '../index.js'

async function fixture(t, { live = false, purgeLiveSessions = false, emitFailure = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'session-purge-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const id = 'session-fixture'
  const dir = join(root, 'project', id)
  const path = join(dir, 'session.v4.jsonl')
  await mkdir(dir, { recursive: true })
  await writeFile(path, 'temporary test log\n')
  const snapshot = { header: { id, createdAt: 0 }, location: { path } }
  const registrations = {}
  const events = []
  const store = new Map()
  if (live) store.set(id, {
    id, session: { id }, detach: () => { store.delete(id) },
  })
  const ctx = {
    tools: { register(tool) { registrations.tool = tool } },
    sessions: { store, get: id => store.get(id)?.session, list: () => [...store.values()].map(e => e.session) },
    sessionPersistence: {
      async stat(wanted) {
        if (wanted !== id) return undefined
        try { await access(path); return snapshot } catch { return undefined }
      },
      async list() { return await this.stat(id) === undefined ? [] : [snapshot] },
    },
    get: name => name === 'config' ? { resolveConfigByPackage: () => ({ root }) } : undefined,
    emit(event, sessionId) {
      if (emitFailure) throw new Error('test notification failure')
      events.push({ event, sessionId })
    },
    inject(names, callback) {
      const service = names[0]
      callback({
        [service]: { register(value) { registrations[service] = value } },
        effect: effect => effect(),
      })
    },
  }
  apply(ctx, { purgeLiveSessions })
  return { ctx, registrations, events, id, dir, path, snapshot }
}

async function route(f, { method = 'POST', owner = true } = {}) {
  const request = Readable.from([JSON.stringify({ sessionId: f.id })])
  request.method = method
  let status
  let body
  const response = {
    writeHead(code) { status = code },
    end(value) { body = JSON.parse(value) },
  }
  assert.equal(f.registrations.webServer.path, PURGE_ROUTE)
  await f.registrations.webServer.handler(request, response, { principal: { kind: owner ? 'owner' : 'guest' } })
  return { status, body }
}

for (const surface of ['route', 'tool', 'command']) {
  test(`${surface}: cold deletion removes files and notifies clients only after removal`, async t => {
    const f = await fixture(t)
    const emit = f.ctx.emit
    const pendingChecks = []
    f.ctx.emit = (...args) => {
      pendingChecks.push(assert.rejects(access(f.dir), { code: 'ENOENT' }))
      emit(...args)
    }
    if (surface === 'route') {
      const result = await route(f)
      assert.equal(result.status, 200)
      assert.equal(result.body.ok, true)
    } else if (surface === 'tool') {
      const result = await f.registrations.tool.execute({ action: 'purge', session_ids: [f.id] }, {})
      assert.equal(result.sessions[0].status, 'deleted')
    } else {
      const result = await f.registrations.commands.handler({ rawInput: f.id })
      assert.match(result.text, /1 deleted/)
    }
    await Promise.all(pendingChecks)
    assert.deepEqual(f.events, [{ event: 'api-session/removed', sessionId: f.id }])
    await assert.rejects(access(f.path), { code: 'ENOENT' })
  })
}

test('live session is detached before deletion when explicitly enabled', async t => {
  const f = await fixture(t, { live: true, purgeLiveSessions: true })
  assert.equal((await route(f)).body.ok, true)
  assert.equal(f.ctx.sessions.get(f.id), undefined)
  assert.equal(f.events.length, 1)
})

test('live refusal keeps files and emits no removal', async t => {
  const f = await fixture(t, { live: true })
  const result = await route(f)
  assert.equal(result.body.result.status, 'skipped-live')
  assert.deepEqual(f.events, [])
  await access(f.path)
})

test('containment refusal keeps files and emits no removal', async t => {
  const f = await fixture(t)
  f.snapshot.location.path = join(f.dir, 'wrong-directory', 'session.v4.jsonl')
  assert.equal((await route(f)).body.result.status, 'error')
  assert.deepEqual(f.events, [])
  await access(f.path)
})

test('bulk tool purge notifies for each successful deletion', async t => {
  const f = await fixture(t)
  const result = await f.registrations.tool.execute({ action: 'purge', all: true, confirm: 'DELETE-ALL' }, {})
  assert.equal(result.sessions[0].status, 'deleted')
  assert.equal(f.events.length, 1)
})

test('notification failure cannot misreport an already completed deletion', async t => {
  const f = await fixture(t, { emitFailure: true })
  assert.equal((await route(f)).body.ok, true)
  await assert.rejects(access(f.path), { code: 'ENOENT' })
})

for (const options of [{ method: 'GET' }, { owner: false }]) {
  test(`unauthorized request ${JSON.stringify(options)} keeps files and emits no removal`, async t => {
    const f = await fixture(t)
    assert.equal((await route(f, options)).body.ok, false)
    assert.deepEqual(f.events, [])
    await access(f.path)
  })
}
