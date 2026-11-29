#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { expandHome, loadConfig, readProtected, runAction, writeProtected } from './lib.mjs'

const configPath = expandHome(
  process.argv[2] ?? process.env.HOST_PROTECTION_CONFIG ?? '~/.config/host-protection-mcp/config.yaml',
)
const config = await loadConfig(configPath)

const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] })
const safely = (fn) => async (input) => {
  try {
    return text(await fn(input))
  } catch (err) {
    return { ...text(err.message), isError: true }
  }
}

const server = new McpServer({ name: 'host-protection-mcp', version: '0.1.0' })

server.registerTool(
  'list_protected',
  { description: 'List the files you may read or change through this server, and the actions you may run.' },
  safely(async () => ({
    files: config.files.map(({ path, validate, after }) => ({ path, validate: validate ?? 'none', after: after ?? [] })),
    actions: Object.fromEntries(Object.entries(config.actions).map(([name, a]) => [name, { description: a.description ?? '', args: a.args ?? {} }])),
  })),
)

server.registerTool(
  'read_file',
  { description: 'Read a protected file.', inputSchema: { path: z.string() } },
  safely(({ path }) => readProtected(config, path)),
)

server.registerTool(
  'write_file',
  {
    description: 'Replace a protected file with new content. The user approves every call, so explain the change in "reason". The result lists actions to run afterwards, like a restart.',
    inputSchema: { path: z.string(), content: z.string(), reason: z.string() },
  },
  safely(({ path, content }) => writeProtected(config, path, content)),
)

server.registerTool(
  'run_action',
  {
    description: 'Run one of the configured actions, like a restart or a plugin install. The user approves every call.',
    inputSchema: { name: z.string(), args: z.record(z.string(), z.string()).optional(), reason: z.string() },
  },
  safely(({ name, args }) => runAction(config, name, args)),
)

await server.connect(new StdioServerTransport())
