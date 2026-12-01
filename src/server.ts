#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { editProtected, expandHome, loadConfig, readProtected, runAction, runCommand } from './lib.ts'

const configPath = expandHome(
  process.argv[2] ?? process.env.HOST_PROTECTION_CONFIG ?? '~/.config/host-protection-mcp/config.yaml',
)
const config = await loadConfig(configPath)

const text = (value: unknown) => ({
  content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
})
const safely =
  <T>(fn: (input: T) => unknown) =>
  async (input: T) => {
    try {
      return text(await fn(input))
    } catch (err) {
      return { ...text(err instanceof Error ? err.message : String(err)), isError: true }
    }
  }

const server = new McpServer({ name: 'host-protection-mcp', version: '0.1.0' })

server.registerTool(
  'list_protected',
  {
    description:
      'List the places you can read (and write, where write is true) without asking, and the actions you may run. Anything else goes through read_any_file or edit_any_file, which ask the user.',
  },
  safely(() => ({
    files: config.files.map(({ path, validate, after, write }) => ({
      path, write: write ?? false, validate: validate ?? 'none', after: after ?? [],
    })),
    actions: Object.fromEntries(
      Object.entries(config.actions).map(([name, a]) => [
        name,
        { description: a.description ?? '', args: a.args ?? {}, trusted: a.trusted ?? false },
      ]),
    ),
  })),
)

const editHelp =
  'Each edit replaces one exact snippet ("old", which must appear exactly once) with "new". Keep snippets small. To create a missing file, send one edit with an empty "old". The result lists actions to run afterwards, like a restart.'
const editSchema = {
  path: z.string(),
  edits: z.array(z.object({ old: z.string(), new: z.string() })).min(1),
  reason: z.string(),
}
type EditInput = { path: string; edits: { old: string; new: string }[] }

server.registerTool(
  'read_file',
  { description: 'Read a file from the allowed list without asking. Other paths: read_any_file.', inputSchema: { path: z.string() } },
  safely(({ path }: { path: string }) => readProtected(config, path)),
)

server.registerTool(
  'read_any_file',
  { description: 'Read any file on the host. The user approves every call.', inputSchema: { path: z.string(), reason: z.string() } },
  safely(({ path }: { path: string }) => readProtected(config, path, 'any')),
)

server.registerTool(
  'edit_file',
  { description: `Change a file in the allowed list marked write: true, without asking. Other paths: edit_any_file. ${editHelp}`, inputSchema: editSchema },
  safely(({ path, edits }: EditInput) => editProtected(config, path, edits)),
)

server.registerTool(
  'edit_any_file',
  { description: `Change any file on the host. The user reads the snippets to approve every call. ${editHelp}`, inputSchema: editSchema },
  safely(({ path, edits }: EditInput) => editProtected(config, path, edits, 'any')),
)

server.registerTool(
  'run_action',
  {
    description: 'Run one of the configured actions, like a restart or a plugin install. The user approves every call.',
    inputSchema: { name: z.string(), args: z.record(z.string(), z.string()).optional(), reason: z.string() },
  },
  safely(({ name, args }: { name: string; args?: Record<string, string> }) => runAction(config, name, args)),
)

server.registerTool(
  'run_trusted',
  {
    description: 'Run an action marked trusted in the config, like a status check or a message to one chat. Its command and argument patterns were reviewed ahead of time, so it runs without asking the user.',
    inputSchema: { name: z.string(), args: z.record(z.string(), z.string()).optional() },
  },
  safely(({ name, args }: { name: string; args?: Record<string, string> }) => runAction(config, name, args, { trustedOnly: true })),
)

if (config.shell.enabled) {
  server.registerTool(
    'run_command',
    {
      description: `Run any shell command on the host with ${config.shell.shell} in ${config.shell.cwd}. The user sees the exact command and approves or denies it, so keep it to one clear command and explain it in "reason". Prefer run_trusted or run_action when a configured action fits.`,
      inputSchema: { command: z.string(), reason: z.string() },
    },
    safely(({ command }: { command: string }) => runCommand(config, command)),
  )
}

await server.connect(new StdioServerTransport())
