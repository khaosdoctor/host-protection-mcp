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
  { description: 'List the files you may read or change through this server, and the actions you may run.' },
  safely(() => ({
    files: config.files.map(({ path, validate, after }) => ({ path, validate: validate ?? 'none', after: after ?? [] })),
    actions: Object.fromEntries(
      Object.entries(config.actions).map(([name, a]) => [
        name,
        { description: a.description ?? '', args: a.args ?? {}, readOnly: a.readOnly ?? false },
      ]),
    ),
  })),
)

server.registerTool(
  'read_file',
  { description: 'Read a protected file.', inputSchema: { path: z.string() } },
  safely(({ path }: { path: string }) => readProtected(config, path)),
)

server.registerTool(
  'edit_file',
  {
    description:
      'Change a protected file. Each edit replaces one exact snippet ("old", which must appear exactly once) with "new". Keep snippets small: the user reads them to approve the call. To create a missing file, send one edit with an empty "old". The result lists actions to run afterwards, like a restart.',
    inputSchema: {
      path: z.string(),
      edits: z.array(z.object({ old: z.string(), new: z.string() })).min(1),
      reason: z.string(),
    },
  },
  safely(({ path, edits }: { path: string; edits: { old: string; new: string }[] }) => editProtected(config, path, edits)),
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
  'run_check',
  {
    description: 'Run a read-only action, like a status or log check. Only actions marked readOnly are allowed, so this runs without asking the user.',
    inputSchema: { name: z.string(), args: z.record(z.string(), z.string()).optional() },
  },
  safely(({ name, args }: { name: string; args?: Record<string, string> }) => runAction(config, name, args, { readOnlyOnly: true })),
)

if (config.shell.enabled) {
  server.registerTool(
    'run_command',
    {
      description: `Run any shell command on the host with ${config.shell.shell} in ${config.shell.cwd}. The user sees the exact command and approves or denies it, so keep it to one clear command and explain it in "reason". Prefer run_check or run_action when a configured action fits.`,
      inputSchema: { command: z.string(), reason: z.string() },
    },
    safely(({ command }: { command: string }) => runCommand(config, command)),
  )
}

await server.connect(new StdioServerTransport())
