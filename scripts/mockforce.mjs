#!/usr/bin/env node
// Mockforce command line. Plain Node ESM, no dependencies.
//
//   pnpm mockforce load <force-app dir> [--url URL] [--org SLUG]
//   pnpm mockforce snapshot export <file|->  [--url URL] [--org SLUG]
//   pnpm mockforce snapshot import <file|->  [--url URL] [--org SLUG]
//   pnpm mockforce reset   [--url URL] [--org SLUG]
//   pnpm mockforce orgs    [--url URL]
//   pnpm mockforce token   [--url URL] [--org SLUG] [--client-id ID] [--client-secret SECRET] [--json]
//
// Defaults: --url $MOCKFORCE_URL or http://127.0.0.1:3000, --org $MOCKFORCE_ORG or hub.
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const USAGE = `usage: mockforce <command> [options]

commands:
  load <dir>                 POST every *-meta.xml under <dir> to /admin/orgs/:org/metadata
  snapshot export <file|->   write the org snapshot as JSON (- for stdout)
  snapshot import <file|->   replace the org's data from a snapshot file (- for stdin)
  reset                      delete the org's records, jobs and events
  orgs                       list orgs
  token                      client_credentials login; prints the access token

options:
  --url <url>                Mockforce base URL (default $MOCKFORCE_URL or http://127.0.0.1:3000)
  --org <slug>               org slug (default $MOCKFORCE_ORG or hub)
  --client-id <id>           token: client id (default mockforce-cli)
  --client-secret <secret>   token: client secret (default mockforce-cli)
  --json                     print the full JSON response
  -h, --help                 show this help`

/** Directories that never hold deployable source. */
const SKIP_DIRS = new Set(['node_modules', '.git', '.sf', '.sfdx', '.localdevserver', '.vscode'])

class CliError extends Error {}

export function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      flags.help = true
    } else if (arg === '--json') {
      flags.json = true
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq)
      const value = eq === -1 ? argv[(i += 1)] : arg.slice(eq + 1)
      if (value === undefined || value === '') throw new CliError(`--${name} needs a value`)
      flags[name] = value
    } else {
      positional.push(arg)
    }
  }
  return { positional, flags }
}

/** Every `*-meta.xml` under `dir`, sorted, as `{path, content}` with `/` separators. */
export async function collectMetadataFiles(dir) {
  const root = resolve(dir)
  const found = []
  const walk = async (current) => {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch (error) {
      if (current === root) throw new CliError(`cannot read ${dir}: ${error.message}`)
      throw error
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(full)
      } else if (entry.isFile() && entry.name.endsWith('-meta.xml')) {
        found.push(full)
      }
    }
  }
  await walk(root)
  found.sort()
  // Keep the directory's own name in the path (force-app/main/default/objects/...),
  // which is what `sf project deploy` and the server's parser see.
  const prefix = basename(root)
  return Promise.all(
    found.map(async (file) => ({
      path: [prefix, ...relative(root, file).split(sep)].join('/'),
      content: await readFile(file, 'utf8'),
    })),
  )
}

export async function main(argv, io = {}) {
  const env = io.env ?? process.env
  const out = io.stdout ?? ((text) => process.stdout.write(text))
  const fetchImpl = io.fetch ?? globalThis.fetch
  const readStdin = io.readStdin ?? readAllStdin

  const { positional, flags } = parseArgs(argv)
  const [command, ...rest] = positional
  if (flags.help || command === undefined || command === 'help') {
    out(`${USAGE}\n`)
    return command === undefined && !flags.help ? 2 : 0
  }

  const baseUrl = String(flags.url ?? env.MOCKFORCE_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '')
  const org = String(flags.org ?? env.MOCKFORCE_ORG ?? 'hub').toLowerCase()
  if (!/^[a-z0-9][a-z0-9-]*$/.test(org)) throw new CliError(`--org must be a lowercase slug, got ${org}`)
  const orgPath = `${baseUrl}/admin/orgs/${encodeURIComponent(org)}`

  const request = async (method, url, body, headers = {}) => {
    let response
    try {
      response = await fetchImpl(url, {
        method,
        headers: { accept: 'application/json', ...headers },
        ...(body === undefined ? {} : { body }),
      })
    } catch (error) {
      throw new CliError(`${method} ${url} failed: ${error.cause?.message ?? error.message}. Is Mockforce running?`)
    }
    const text = await response.text()
    let parsed
    try {
      parsed = text === '' ? undefined : JSON.parse(text)
    } catch {
      parsed = text
    }
    if (!response.ok) {
      const detail =
        parsed && typeof parsed === 'object'
          ? (parsed.error_description ?? parsed.error ?? parsed[0]?.message ?? JSON.stringify(parsed))
          : text
      throw new CliError(`${method} ${url} -> ${response.status}${detail ? `: ${detail}` : ''}`)
    }
    return parsed
  }
  const json = (method, url, value) =>
    request(method, url, value === undefined ? undefined : JSON.stringify(value), { 'content-type': 'application/json' })

  switch (command) {
    case 'load': {
      const [dir] = rest
      if (dir === undefined) throw new CliError('load needs a directory, e.g. mockforce load force-app')
      const files = await collectMetadataFiles(dir)
      if (files.length === 0) throw new CliError(`no *-meta.xml files under ${dir}`)
      const result = await json('POST', `${orgPath}/metadata`, { files })
      if (flags.json) {
        out(`${JSON.stringify(result, null, 2)}\n`)
      } else {
        const schemas = Array.isArray(result?.schemas) ? result.schemas : []
        const permissionSets = Array.isArray(result?.permissionSets) ? result.permissionSets : []
        out(`Loaded ${files.length} files into ${org}: ${schemas.length} objects, ${permissionSets.length} permission sets\n`)
        if (schemas.length > 0) out(`  objects: ${schemas.join(', ')}\n`)
        if (permissionSets.length > 0) out(`  permission sets: ${permissionSets.join(', ')}\n`)
      }
      return 0
    }
    case 'snapshot': {
      const [action, file] = rest
      if ((action !== 'export' && action !== 'import') || file === undefined) {
        throw new CliError('usage: mockforce snapshot export|import <file|->')
      }
      if (action === 'export') {
        const snapshot = await request('GET', `${orgPath}/snapshot`)
        const text = `${JSON.stringify(snapshot, null, 2)}\n`
        if (file === '-') out(text)
        else {
          await writeFile(file, text)
          out(`Exported ${org} to ${file}\n`)
        }
        return 0
      }
      const text = file === '-' ? await readStdin() : await readFile(file, 'utf8')
      let snapshot
      try {
        snapshot = JSON.parse(text)
      } catch (error) {
        throw new CliError(`${file} is not JSON: ${error.message}`)
      }
      await json('POST', `${orgPath}/snapshot`, snapshot)
      out(`Imported ${file === '-' ? 'stdin' : file} into ${org}\n`)
      return 0
    }
    case 'reset': {
      const result = await json('POST', `${orgPath}/reset`)
      out(flags.json ? `${JSON.stringify(result, null, 2)}\n` : `Reset ${org}\n`)
      return 0
    }
    case 'orgs': {
      const result = await request('GET', `${baseUrl}/admin/orgs`)
      const orgs = Array.isArray(result?.orgs) ? result.orgs : []
      if (flags.json) {
        out(`${JSON.stringify(orgs, null, 2)}\n`)
      } else {
        for (const o of orgs) out(`${o.slug}\t${o.id ?? ''}\t${o.apiVersion ?? ''}\t${o.name ?? ''}\n`)
      }
      return 0
    }
    case 'token': {
      const form = new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: String(flags['client-id'] ?? 'mockforce-cli'),
        client_secret: String(flags['client-secret'] ?? 'mockforce-cli'),
      })
      const result = await request(
        'POST',
        `${baseUrl}/orgs/${encodeURIComponent(org)}/services/oauth2/token`,
        form.toString(),
        { 'content-type': 'application/x-www-form-urlencoded' },
      )
      if (typeof result?.access_token !== 'string') throw new CliError('token response had no access_token')
      out(flags.json ? `${JSON.stringify(result, null, 2)}\n` : `${result.access_token}\n`)
      return 0
    }
    default:
      throw new CliError(`unknown command: ${command}\n\n${USAGE}`)
  }
}

async function readAllStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      process.stderr.write(`mockforce: ${error instanceof CliError ? error.message : (error?.stack ?? error)}\n`)
      process.exitCode = 1
    },
  )
}
