import { copyFile, lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import path from 'node:path'
import YAML from 'yaml'

export const expandHome = (p) => (p === '~' || p.startsWith('~/') ? path.join(homedir(), p.slice(1)) : p)

export async function loadConfig(file) {
  const raw = YAML.parse(await readFile(file, 'utf8')) ?? {}
  const files = (raw.files ?? []).map((f) => ({ ...f, path: path.resolve(expandHome(f.path)) }))
  if (files.length === 0) throw new Error(`${file}: "files" is empty, nothing to protect`)
  return {
    files,
    actions: raw.actions ?? {},
    backupDir: path.resolve(expandHome(raw.backupDir ?? '~/.local/state/host-protection-mcp/backups')),
    maxBytes: raw.maxBytes ?? 1_000_000,
  }
}

// path.resolve folds "..", so a request can only match a rule by naming a path the rule allows
export function findRule(config, requested) {
  const abs = path.resolve(expandHome(requested))
  const rule = config.files.find((f) => path.matchesGlob(abs, f.path))
  if (!rule) throw new Error(`${abs} is not in the allowed list`)
  return { abs, rule }
}

// A symlink anywhere on the way could point the write outside the allowed list
async function assertNoSymlinks(abs) {
  const dir = path.dirname(abs)
  if ((await realpath(dir)) !== dir) throw new Error(`${dir} goes through a symlink`)
  const st = await lstat(abs).catch(() => null)
  if (st?.isSymbolicLink()) throw new Error(`${abs} is a symlink`)
  return st
}

export function validate(kind, content) {
  if (!kind || kind === 'none') return
  if (kind === 'yaml') return void YAML.parse(content)
  if (kind === 'json') return void JSON.parse(content)
  throw new Error(`unknown validator "${kind}"`)
}

export async function readProtected(config, requested) {
  const { abs } = findRule(config, requested)
  await assertNoSymlinks(abs)
  return readFile(abs, 'utf8')
}

// Each edit replaces one exact, unique snippet, so the approval prompt shows only what changes.
// A missing file is created by a single edit with an empty "old".
export function applyEdits(current, edits) {
  if (current === null) {
    if (edits.length !== 1 || edits[0].old !== '') throw new Error('file does not exist, create it with one edit whose "old" is empty')
    return edits[0].new
  }
  let next = current
  for (const { old, new: replacement } of edits) {
    if (old === '') throw new Error('"old" can only be empty when creating a file')
    const count = next.split(old).length - 1
    if (count !== 1) throw new Error(`"old" must match exactly once, it matched ${count} times: ${old.slice(0, 80)}`)
    next = next.replace(old, () => replacement)
  }
  return next
}

export async function editProtected(config, requested, edits) {
  const { abs } = findRule(config, requested)
  await assertNoSymlinks(abs)
  const current = await readFile(abs, 'utf8').catch((err) => (err.code === 'ENOENT' ? null : Promise.reject(err)))
  return writeProtected(config, abs, applyEdits(current, edits))
}

async function writeProtected(config, requested, content) {
  const { abs, rule } = findRule(config, requested)
  if (Buffer.byteLength(content) > config.maxBytes) throw new Error(`content is over ${config.maxBytes} bytes`)
  validate(rule.validate, content)
  const existing = await assertNoSymlinks(abs)

  let backup = null
  if (existing) {
    await mkdir(config.backupDir, { recursive: true, mode: 0o700 })
    backup = path.join(config.backupDir, `${abs.replaceAll('/', '_')}.${Date.now()}`)
    await copyFile(abs, backup)
  }
  const tmp = `${abs}.host-protection-${process.pid}`
  await writeFile(tmp, content, { mode: existing ? existing.mode & 0o777 : 0o600 })
  await rename(tmp, abs)
  return { path: abs, backup, after: rule.after ?? [] }
}

// Each {name} placeholder becomes one argv element, so values never reach a shell
export function buildCommand(action, args = {}) {
  const patterns = action.args ?? {}
  for (const name of Object.keys(args)) {
    if (!(name in patterns)) throw new Error(`argument "${name}" is not declared for this action`)
  }
  return action.command.map((part) =>
    part.replace(/\{(\w+)\}/g, (_, name) => {
      const value = args[name]
      if (typeof value !== 'string') throw new Error(`missing argument "${name}"`)
      if (!new RegExp(`^(?:${patterns[name]})$`).test(value)) throw new Error(`argument "${name}" does not match ${patterns[name]}`)
      return value
    }),
  )
}

export function runAction(config, name, args) {
  const action = config.actions[name]
  if (!action) throw new Error(`unknown action "${name}"`)
  const [cmd, ...argv] = buildCommand(action, args)
  return new Promise((resolve, reject) => {
    const child = spawn(expandHome(cmd), argv, { timeout: (action.timeoutSeconds ?? 120) * 1000 })
    let output = ''
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, output: output.slice(-8000) }))
  })
}
