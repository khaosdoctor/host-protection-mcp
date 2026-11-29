import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { buildCommand, type Config, editProtected, findRule, readProtected, runAction, runCommand } from '../src/lib.ts'

// macOS tmpdir is behind a symlink (/var -> /private/var), which the server refuses
const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'hpm-')))
const config: Config = {
  files: [
    { path: path.join(dir, 'config.yaml'), validate: 'yaml', after: ['restart'], write: true },
    { path: path.join(dir, 'profiles/*/config.yaml'), validate: 'yaml', write: true },
    { path: path.join(dir, 'readonly.yaml'), validate: 'yaml' },
  ],
  actions: {},
  shell: { enabled: false, shell: '/bin/sh', cwd: dir, timeoutSeconds: 10 },
  backupDir: path.join(dir, 'backups'),
  maxBytes: 1000,
}

test('only allowed paths match', () => {
  assert.ok(findRule(config, path.join(dir, 'profiles/local/config.yaml')))
  assert.throws(() => findRule(config, path.join(dir, '.env')))
  assert.throws(() => findRule(config, path.join(dir, 'profiles/../.env')))
  assert.throws(() => findRule(config, path.join(dir, 'profiles/a/b/config.yaml')))
})

test('edit validates, backs up and reports follow-up actions', async () => {
  const file = path.join(dir, 'config.yaml')
  await writeFile(file, 'a: 1\nb: 1\n')
  await assert.rejects(editProtected(config, file, [{ old: 'a: 1', new: 'a: [unclosed' }]))
  await assert.rejects(editProtected(config, file, [{ old: ': 1', new: ': 2' }]))
  const result = await editProtected(config, file, [{ old: 'a: 1', new: 'a: 2' }])
  assert.equal(await readFile(file, 'utf8'), 'a: 2\nb: 1\n')
  assert.ok(result.backup)
  assert.equal(await readFile(result.backup, 'utf8'), 'a: 1\nb: 1\n')
  assert.deepEqual(result.after, ['restart'])
})

test('a missing file is created only by one empty-old edit', async () => {
  const file = path.join(dir, 'profiles/new/config.yaml')
  await mkdir(path.dirname(file), { recursive: true })
  await assert.rejects(editProtected(config, file, [{ old: 'x', new: 'y' }]))
  await editProtected(config, file, [{ old: '', new: 'c: 1\n' }])
  assert.equal(await readFile(file, 'utf8'), 'c: 1\n')
})

test('allowed tools refuse unlisted or read-only paths, any-file tools take them', async () => {
  const listedReadOnly = path.join(dir, 'readonly.yaml')
  const unlisted = path.join(dir, 'other.txt')
  await writeFile(listedReadOnly, 'x: 1\n')
  await writeFile(unlisted, 'hello\n')
  assert.equal(await readProtected(config, listedReadOnly), 'x: 1\n')
  await assert.rejects(readProtected(config, unlisted))
  assert.equal(await readProtected(config, unlisted, 'any'), 'hello\n')
  await assert.rejects(editProtected(config, listedReadOnly, [{ old: '1', new: '2' }]))
  await assert.rejects(editProtected(config, unlisted, [{ old: 'hello', new: 'bye' }]))
  await editProtected(config, listedReadOnly, [{ old: 'x: 1', new: 'x: [broken' }], 'any').then(
    () => assert.fail('validation should still apply in any mode'),
    () => {},
  )
  await editProtected(config, unlisted, [{ old: 'hello', new: 'bye' }], 'any')
  assert.equal(await readFile(unlisted, 'utf8'), 'bye\n')
})

test('symlinks are refused', async () => {
  const secret = path.join(dir, 'secret')
  await writeFile(secret, 'key')
  await symlink(secret, path.join(dir, 'profiles-link'))
  const linked = { ...config, files: [{ path: path.join(dir, 'profiles-link') }] }
  await assert.rejects(readProtected(linked, path.join(dir, 'profiles-link')))
})

test('run_check refuses actions that are not read-only', async () => {
  const withActions: Config = {
    ...config,
    actions: { status: { command: ['true'], readOnly: true }, restart: { command: ['true'] } },
  }
  assert.equal((await runAction(withActions, 'status', {}, { readOnlyOnly: true })).code, 0)
  assert.throws(() => runAction(withActions, 'restart', {}, { readOnlyOnly: true }))
})

test('run_command only works when the shell is enabled', async () => {
  assert.throws(() => runCommand(config, 'echo hi'))
  const on = { ...config, shell: { ...config.shell, enabled: true } }
  const result = await runCommand(on, 'echo hi && pwd')
  assert.equal(result.code, 0)
  assert.equal(result.output, `hi\n${dir}\n`)
})

test('action arguments stay single argv elements and must match', () => {
  const action = { command: ['hermes', 'plugins', 'install', '{source}'], args: { source: '[\\w.-]+/[\\w.-]+' } }
  assert.deepEqual(buildCommand(action, { source: 'me/plugin' }), ['hermes', 'plugins', 'install', 'me/plugin'])
  assert.throws(() => buildCommand(action, { source: 'me/plugin; rm -rf ~' }))
  assert.throws(() => buildCommand(action, {}))
  assert.throws(() => buildCommand(action, { source: 'me/p', extra: 'x' }))
})
