import { spawn } from 'node:child_process'
import type { Stats } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import YAML from 'yaml'

export type Validator = 'yaml' | 'json' | 'none'

export interface FileRule {
  path: string
  validate?: Validator
  after?: string[]
  write?: boolean
}

// "allowed" is the no-prompt tools (read_file, edit_file), "any" is the tools behind an approval
export type Mode = 'allowed' | 'any'

export interface Action {
  command: string[]
  description?: string
  args?: Record<string, string>
  timeoutSeconds?: number
  readOnly?: boolean
}

export interface ShellConfig {
  enabled: boolean
  shell: string
  cwd: string
  timeoutSeconds: number
}

export interface Config {
  files: FileRule[]
  actions: Record<string, Action>
  shell: ShellConfig
  backupDir: string
  maxBytes: number
}

export interface Edit {
  old: string
  new: string
}

export interface EditResult {
  path: string
  backup: string | null
  after: string[]
}

export const expandHome = (p: string): string => (p === '~' || p.startsWith('~/') ? path.join(homedir(), p.slice(1)) : p)

export async function loadConfig(file: string): Promise<Config> {
  const raw = (YAML.parse(await readFile(file, 'utf8')) ?? {}) as Omit<Partial<Config>, 'shell'> & { shell?: Partial<ShellConfig> }
  const files = (raw.files ?? []).map((f) => ({ ...f, path: path.resolve(expandHome(f.path)) }))
  if (files.length === 0) throw new Error(`${file}: "files" is empty, nothing to protect`)
  return {
    files,
    actions: raw.actions ?? {},
    shell: {
      enabled: raw.shell?.enabled ?? true,
      shell: raw.shell?.shell ?? '/bin/sh',
      cwd: path.resolve(expandHome(raw.shell?.cwd ?? '~')),
      timeoutSeconds: raw.shell?.timeoutSeconds ?? 120,
    },
    backupDir: path.resolve(expandHome(raw.backupDir ?? '~/.local/state/host-protection-mcp/backups')),
    maxBytes: raw.maxBytes ?? 1_000_000,
  }
}

// path.resolve folds "..", so a request can only match a rule by naming a path the rule allows
export function matchRule(config: Config, requested: string): { abs: string; rule: FileRule | undefined } {
  const abs = path.resolve(expandHome(requested))
  return { abs, rule: config.files.find((f) => path.matchesGlob(abs, f.path)) }
}

export function findRule(config: Config, requested: string): { abs: string; rule: FileRule } {
  const { abs, rule } = matchRule(config, requested)
  if (!rule) throw new Error(`${abs} is not in the allowed list, use the *_any_file tool to ask the user`)
  return { abs, rule }
}

// A symlink anywhere on the way could point the write outside the allowed list
async function assertNoSymlinks(abs: string): Promise<Stats | null> {
  const dir = path.dirname(abs)
  if ((await realpath(dir)) !== dir) throw new Error(`${dir} goes through a symlink`)
  const st = await lstat(abs).catch(() => null)
  if (st?.isSymbolicLink()) throw new Error(`${abs} is a symlink`)
  return st
}

export function validate(kind: Validator | undefined, content: string): void {
  switch (kind) {
    case undefined:
    case 'none':
      return
    case 'yaml':
      YAML.parse(content)
      return
    case 'json':
      JSON.parse(content)
      return
    default:
      throw new Error(`unknown validator "${kind satisfies never}"`)
  }
}

// In "any" mode the user approves the exact path, so symlinks are their call
export async function readProtected(config: Config, requested: string, mode: Mode = 'allowed'): Promise<string> {
  const abs = mode === 'any' ? matchRule(config, requested).abs : findRule(config, requested).abs
  if (mode === 'allowed') await assertNoSymlinks(abs)
  return readFile(abs, 'utf8')
}

// Each edit replaces one exact, unique snippet, so the approval prompt shows only what changes.
// A missing file is created by a single edit with an empty "old".
export function applyEdits(current: string | null, edits: Edit[]): string {
  if (current === null) {
    if (edits.length !== 1 || edits[0]?.old !== '') throw new Error('file does not exist, create it with one edit whose "old" is empty')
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

export async function editProtected(config: Config, requested: string, edits: Edit[], mode: Mode = 'allowed'): Promise<EditResult> {
  let { abs, rule } = matchRule(config, requested)
  let existing: Stats | null
  if (mode === 'allowed') {
    if (!rule) throw new Error(`${abs} is not in the allowed list, use edit_any_file to ask the user`)
    if (!rule.write) throw new Error(`${abs} needs approval to change, use edit_any_file`)
    existing = await assertNoSymlinks(abs)
  } else {
    // Write through a symlink to its target instead of replacing the link with a file
    abs = await realpath(abs).catch(() => abs)
    rule = matchRule(config, abs).rule ?? rule
    existing = await lstat(abs).catch(() => null)
  }
  const current = existing ? await readFile(abs, 'utf8') : null
  const content = applyEdits(current, edits)
  if (Buffer.byteLength(content) > config.maxBytes) throw new Error(`content is over ${config.maxBytes} bytes`)
  validate(rule?.validate, content)

  let backup: string | null = null
  if (existing) {
    await mkdir(config.backupDir, { recursive: true, mode: 0o700 })
    backup = path.join(config.backupDir, `${abs.replaceAll('/', '_')}.${Date.now()}`)
    await copyFile(abs, backup)
  }
  const tmp = `${abs}.host-protection-${process.pid}`
  await writeFile(tmp, content, { mode: existing ? existing.mode & 0o777 : 0o600 })
  await rename(tmp, abs)
  return { path: abs, backup, after: rule?.after ?? [] }
}

// Each {name} placeholder becomes one argv element, so values never reach a shell
export function buildCommand(action: Action, args: Record<string, string> = {}): string[] {
  const patterns = action.args ?? {}
  for (const name of Object.keys(args)) {
    if (!(name in patterns)) throw new Error(`argument "${name}" is not declared for this action`)
  }
  return action.command.map((part) =>
    part.replace(/\{(\w+)\}/g, (_, name: string) => {
      const value = args[name]
      if (value === undefined) throw new Error(`missing argument "${name}"`)
      if (!new RegExp(`^(?:${patterns[name]})$`).test(value)) throw new Error(`argument "${name}" does not match ${patterns[name]}`)
      return value
    }),
  )
}

// readOnlyOnly backs run_check, the tool a client can trust without asking
export function runAction(
  config: Config, name: string, args?: Record<string, string>, { readOnlyOnly = false } = {},
): Promise<{ code: number | null; output: string }> {
  const action = config.actions[name]
  if (!action) throw new Error(`unknown action "${name}"`)
  if (readOnlyOnly && !action.readOnly) throw new Error(`action "${name}" is not read-only, use run_action`)
  const [cmd, ...argv] = buildCommand(action, args)
  if (!cmd) throw new Error(`action "${name}" has an empty command`)
  return spawnCollect(expandHome(cmd), argv, { timeoutSeconds: action.timeoutSeconds ?? 120 })
}

// Any command line, through the configured shell. Only safe behind a client that asks for every call.
export function runCommand(config: Config, command: string): Promise<{ code: number | null; output: string }> {
  if (!config.shell.enabled) throw new Error('run_command is off, set shell.enabled: true in the config')
  if (command.trim() === '') throw new Error('empty command')
  return spawnCollect(config.shell.shell, ['-c', command], { timeoutSeconds: config.shell.timeoutSeconds, cwd: config.shell.cwd })
}

function spawnCollect(
  cmd: string, argv: string[], { timeoutSeconds, cwd }: { timeoutSeconds: number; cwd?: string },
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { timeout: timeoutSeconds * 1000, cwd })
    let output = ''
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, output: output.slice(-8000) }))
  })
}
