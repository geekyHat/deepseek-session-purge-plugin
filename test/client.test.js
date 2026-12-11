import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

// Small hook runner: exercises the actual dialog event handlers without a
// browser reload, using the same injected-service boundary as the plugin.
function fixture({ refresh = async () => {}, ok = true } = {}) {
  let plugin
  let dialog
  let menu
  let hook = 0
  const hooks = []
  const effects = []
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children: children.flat() }),
    useState(initial) {
      const index = hook++
      if (!(index in hooks)) hooks[index] = initial
      return [hooks[index], value => { hooks[index] = value }]
    },
    useEffect(effect) {
      const index = hook++
      if (!(index in hooks)) { hooks[index] = true; effects.push(effect) }
    },
  }
  const window = {
    __ModuleLoader__: { load({ factory }) { plugin = factory(() => React) } },
    addEventListener() {}, removeEventListener() {},
  }
  let posts = 0
  vm.runInNewContext(source, {
    window,
    fetch: async () => {
      posts++
      return { ok, status: 200, json: async () => ok ? { ok: true } : { ok: false, result: { detail: 'live refusal' } } }
    },
  })
  const services = {
    sessions: { refresh },
    locale: { register() {}, bind: () => key => key },
    contextMenus: { register(value) { menu = value } },
    slots: {
      inject(name, callback) { return callback() },
      register({ name }, component) { if (name === 'shell.overlay') dialog = component },
    },
  }
  const ctx = new Proxy({ effect: effect => effect() }, {
    get(target, key) {
      if (key in target) return target[key]
      assert.ok(plugin.inject.includes(key), `undeclared service: ${String(key)}`)
      return services[key]
    },
  })
  plugin.apply(ctx)
  const render = () => {
    hook = 0
    const tree = dialog({ t: (key, values) => `${key}${values ? JSON.stringify(values) : ''}` })
    for (const effect of effects.splice(0)) effect()
    return tree
  }
  render()
  menu.resolve({ sessionId: 'session-fixture', displayTitle: 'Fixture' })[0].run()
  const nodes = tree => tree && typeof tree === 'object' ? [tree, ...tree.children.flatMap(nodes)] : []
  const start = () => {
    nodes(render()).find(node => node.type === 'button' && node.children.includes('confirm.delete')).props.onClick()
  }
  return { render, start, posts: () => posts, phase: () => hooks[1] }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

test('successful purge waits for sidebar refresh before showing completion', async () => {
  let finish
  let refreshes = 0
  const f = fixture({ refresh: () => { refreshes++; return new Promise(resolve => { finish = resolve }) } })
  f.start()
  await settle()
  assert.equal(refreshes, 1)
  assert.equal(f.phase(), 'sending')
  finish()
  await settle()
  assert.equal(f.phase(), 'done')
  assert.equal(f.posts(), 1)
})

test('a rejected refresh reports deletion success separately and is handled', async () => {
  const f = fixture({ refresh: async () => { throw new Error('offline') } })
  f.start()
  await settle()
  assert.equal(f.phase(), 'refresh-failed')
  assert.match(JSON.stringify(f.render()), /confirm.refreshFailed.*offline/)
})

test('a refused purge never refreshes or reports successful deletion', async () => {
  let refreshes = 0
  const f = fixture({ ok: false, refresh: async () => { refreshes++ } })
  f.start()
  await settle()
  assert.equal(f.phase(), 'failed')
  assert.equal(refreshes, 0)
})
