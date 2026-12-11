import { readFile, writeFile } from 'node:fs/promises'

const root = new URL('../', import.meta.url)
const packageUrl = new URL('package.json', root)
const clientUrl = new URL('client.js', root)
const readmeUrl = new URL('README.md', root)
const pkg = JSON.parse(await readFile(packageUrl, 'utf8'))
const client = await readFile(clientUrl, 'utf8')
const readme = await readFile(readmeUrl, 'utf8')
const marker = `const VERSION = '${pkg.version}'`
const readmeMarker = `Current version: **${pkg.version}**`
if (client.split(marker).length !== 2 || !readme.includes(readmeMarker)) {
  throw new Error('Client and package versions must match before bumping the release')
}
const [major, minor] = pkg.version.split('.').map(Number)
pkg.version = `${major}.${minor + 1}.0`
await writeFile(clientUrl, client.replace(marker, `const VERSION = '${pkg.version}'`))
await writeFile(readmeUrl, readme.replace(readmeMarker, `Current version: **${pkg.version}**`))
await writeFile(packageUrl, `${JSON.stringify(pkg, null, 2)}\n`)
console.log(`Session Purge v${pkg.version}`)
