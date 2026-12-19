/**
 * Writes infra/argocd/ from the stack builders (infra/argocd.ts).
 *
 *   node infra/render-argocd.ts                 re-render with the pinned image
 *   node infra/render-argocd.ts --sha <sha>     pin CI's image for that commit, then render
 *   node infra/render-argocd.ts --check         exit 1 if a file is stale; write nothing
 *
 * Run it after changing app.config.ts, a stage profile or a builder, and
 * commit the result: Argo CD reads the pushed files, not this checkout.
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { appConfig } from './app.config.ts'
import { type ArgocdSource, parseArgocdSource, renderArgocdTree } from './argocd.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), 'argocd')
const sourcePath = join(root, 'source.json')

const args = process.argv.slice(2)
const check = args.includes('--check')
const shaIndex = args.indexOf('--sha')
const sha = shaIndex === -1 ? undefined : args[shaIndex + 1]
const known = new Set(['--check', '--sha', ...(sha === undefined ? [] : [sha])])
const unknown = args.filter((arg) => !known.has(arg))
if (unknown.length > 0 || (shaIndex !== -1 && sha === undefined) || (check && sha !== undefined)) {
  console.error('usage: node infra/render-argocd.ts [--sha <full commit sha>] | --check')
  process.exit(2)
}

let source: ArgocdSource = parseArgocdSource(readFileSync(sourcePath, 'utf8'))
if (sha !== undefined) {
  source = parseArgocdSource(JSON.stringify({ ...source, imageTag: sha }))
  writeFileSync(sourcePath, `${JSON.stringify(source, null, 2)}\n`)
}

const wanted = renderArgocdTree(appConfig, source)
const existing = new Set(listYaml(root))
const stale: string[] = []

for (const [path, text] of wanted) {
  const full = join(root, path)
  const current = existing.has(path) ? readFileSync(full, 'utf8') : undefined
  existing.delete(path)
  if (current === text) continue
  stale.push(path)
  if (check) continue
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, text)
}
for (const path of existing) {
  stale.push(`${path} (not rendered)`)
  if (!check) rmSync(join(root, path))
}

if (check && stale.length > 0) {
  console.error(`infra/argocd is stale; run node infra/render-argocd.ts:\n  ${stale.join('\n  ')}`)
  process.exit(1)
}
console.log(stale.length === 0 ? 'infra/argocd is up to date' : `wrote infra/argocd:\n  ${stale.join('\n  ')}`)

function listYaml(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.yaml'))
    .map((path) => relative(dir, join(dir, path)))
}
