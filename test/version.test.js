import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { version } from '../index.js'

const run = promisify(execFile)
const root = new URL('../', import.meta.url)
const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))

test('host, client, README and manifest dependencies match the published release', async () => {
  assert.equal(version, pkg.version)
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-api-session-controller'))
  assert.ok((await readFile(new URL('client.js', root), 'utf8')).includes(`const VERSION = '${version}'`))
  assert.ok((await readFile(new URL('README.md', root), 'utf8')).includes(`Current version: **${version}**`))
})

test('each version bump increments the minor and synchronizes every displayed version', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'session-purge-version-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'scripts'))
  for (const file of ['package.json', 'client.js', 'README.md', 'scripts/bump-version.js']) {
    await copyFile(new URL(file, root), join(dir, file))
  }
  const [major, minor] = version.split('.').map(Number)
  for (const offset of [1, 2]) {
    const expected = `${major}.${minor + offset}.0`
    await run(process.execPath, [join(dir, 'scripts/bump-version.js')])
    assert.equal(JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).version, expected)
    assert.ok((await readFile(join(dir, 'client.js'), 'utf8')).includes(`const VERSION = '${expected}'`))
    assert.ok((await readFile(join(dir, 'README.md'), 'utf8')).includes(`Current version: **${expected}**`))
  }
  // An inconsistent release is rejected before touching any source file.
  await writeFile(join(dir, 'client.js'), "const VERSION = '0.0.0'\n")
  const before = await readFile(join(dir, 'package.json'), 'utf8')
  await assert.rejects(run(process.execPath, [join(dir, 'scripts/bump-version.js')]))
  assert.equal(await readFile(join(dir, 'package.json'), 'utf8'), before)
})
