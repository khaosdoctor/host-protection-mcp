# host-protection-mcp

An MCP server for agents that run their tools inside a sandbox but still need to change a few files on the host, like their own config, or run a restart.

The agent can't touch those files from the sandbox. It asks this server instead, you approve the call in your MCP client, and the server does the write or runs the command on the host. Anything that isn't in your config file is refused.

I built this for [Hermes Agent](https://github.com/NousResearch/hermes-agent) on my homelab, but nothing in the code is Hermes specific.

## How it works

```mermaid
sequenceDiagram
  participant A as Agent (sandbox)
  participant C as MCP client
  participant Y as You
  participant S as host-protection-mcp (host)
  A->>C: edit_file(config.yaml, edits, reason)
  C->>Y: Approve?
  Y->>C: Yes
  C->>S: edit_file
  S->>S: check allow list, validate, back up, write
  S-->>A: done, run "restart" next
```

The agent never sends a whole file. Each edit is an exact snippet and its replacement, like a small diff, so the approval prompt shows you only what changes. The snippet has to match exactly once.

Edits are refused when the path isn't in the allow list, when the result doesn't parse, or when a symlink is anywhere on the way. Every changed file gets a backup first.

Actions run without a shell, and every `{placeholder}` has to match the regex you declare for it.

## Tools

| Tool | Does |
|---|---|
| `list_protected` | Lists the allowed files and actions |
| `read_file` | Reads an allowed file |
| `edit_file` | Applies snippet edits to an allowed file, returns the actions to run after it |
| `run_action` | Runs a configured action |

## Install

You need Node 22.18 or newer. It's written in TypeScript and Node runs the `.ts` files directly, so there's no build step.

```sh
git clone https://github.com/khaosdoctor/host-protection-mcp.git
cd host-protection-mcp
npm ci --omit=dev
mkdir -p ~/.config/host-protection-mcp
cp examples/hermes.yaml ~/.config/host-protection-mcp/config.yaml
```

Install it somewhere the agent can't write to. If the agent can edit this server or its config, the protection is gone.

## Configuration

The server reads the first config it finds in this order.

1. The first command line argument
2. `HOST_PROTECTION_CONFIG`
3. `~/.config/host-protection-mcp/config.yaml`

```yaml
files:
  - path: ~/.hermes/config.yaml       # ~ and globs work, * stays in one folder
    validate: yaml                    # yaml, json or none
    after: [restart]                  # actions the agent is told to run after a write
  - path: ~/.hermes/SOUL.md

actions:
  restart:
    description: Restart the gateway
    command: [systemctl, --user, restart, hermes-gateway]
  install_plugin:
    command: [hermes, plugins, install, "{source}"]
    args:
      source: '[\w.-]+/[\w.-]+'      # full match, no shell
    timeoutSeconds: 300

backupDir: ~/.local/state/host-protection-mcp/backups
maxBytes: 1000000
```

[`examples/hermes.yaml`](examples/hermes.yaml) has a full Hermes setup.

## Connecting a client

The approval comes from your client, so set it to always ask for this server.

In Hermes, mark it as untrusted and you'll get Approve and Deny buttons for every call.

```yaml
mcp_servers:
  host_protection:
    command: node
    args: [/path/to/host-protection-mcp/src/server.ts]
    trust: untrusted
```

In Claude Code, add it and leave its tools out of your allow list so every call prompts.

```sh
claude mcp add host-protection -- node /path/to/host-protection-mcp/src/server.ts
```

## Running with Docker

The container only sees what you mount, so mount every file from your config. Inside the container `~` is `/root`.

```sh
docker build -t host-protection-mcp .
docker run -i --rm \
  -v ~/.config/host-protection-mcp/config.yaml:/config/config.yaml:ro \
  -v ~/.hermes/config.yaml:/root/.hermes/config.yaml \
  host-protection-mcp
```

Actions run inside the container too, so host commands like `systemctl --user` won't work from there. If you need actions, run the server on the host.

## Development

```sh
npm install
npm run typecheck
npm test
```

## License

MIT
