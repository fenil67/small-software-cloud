# ssc-mcp — Utir MCP Server

A local MCP server that lets AI agents deploy and manage apps on [Utir](https://app.utir.dev).

It runs on your computer over stdio. You need Node.js 20 or newer and a Utir API key (create one in the dashboard, under API keys).

## Tools

| Tool | What it does | Key scope |
|---|---|---|
| `list_apps` | List apps: name, id, URL and status | any |
| `deploy_app` | Deploy a local directory or public GitHub URL and wait for the result | `deploy` |
| `get_deployment_status` | Show the status of a deployment, and why it failed | any |
| `get_runtime_logs` | Show recent log lines from a running app | any |
| `share_app` | Give one person access by email (the agent must confirm the email with you first) | `manage` |
| `unshare_app` | Remove one person's access by email | `manage` |
| `list_access` | List who an app is shared with | `manage` |
| `env_list` | List environment variable names, never secret values | any |
| `env_unset` | Remove an environment variable | `manage` |
| `env_apply` | Restart the app so variable changes take effect | `manage` |
| `delete_app` | Delete an app (needs its exact name). Its data is kept for 7 days; contact support to restore it | `manage` |

`env_list` shows a value only for variables with a public prefix (`VITE_`, `REACT_APP_`, `NEXT_PUBLIC_`, `PUBLIC_`), and only if your key may see it. Those values are built into your app, so anyone who opens the app can read them.

## Setting environment variables

There is no tool for setting a value, on purpose: anything you type into an AI chat is sent to the AI provider. Never paste a secret into the chat. Set it in your own terminal instead, where `APP` is the app id from `list_apps`:

```sh
npx @utir/ssc login              # once, to save your API key
npx @utir/ssc env set APP NAME   # asks for the value in a hidden prompt
npx @utir/ssc env apply APP      # restarts the app with the new value
```

Or use the app's page in the [dashboard](https://app.utir.dev).

## Storage

Every app that runs a server gets 1 GB of storage at `/data`, and the `DATA_DIR` environment variable points to it. Files saved there are kept when you deploy again. Your app's `data/` folder is kept on that storage too, even if the app creates it while running. If your project already has a `data/` folder, its new files are copied in, but files already there are never overwritten. (A `data/` folder that contains code is left as it is.)

Static sites have no storage.

## Setup

Replace `YOUR_UTIR_API_KEY` with your key. Keep the config file private and never commit it.

### Claude Desktop

Open Settings → Developer → Edit Config, add this to `claude_desktop_config.json`, then restart Claude Desktop:

```json
{
  "mcpServers": {
    "utir": {
      "command": "npx",
      "args": ["-y", "@utir/ssc-mcp"],
      "env": {
        "SSC_API_KEY": "YOUR_UTIR_API_KEY",
        "SSC_API_URL": "https://api.utir.dev"
      }
    }
  }
}
```

### Cursor

Add the same JSON to `~/.cursor/mcp.json`.

### Gemini CLI

Add the same `mcpServers.utir` entry to `~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "utir": {
      "command": "npx",
      "args": ["-y", "@utir/ssc-mcp"],
      "env": {
        "SSC_API_KEY": "YOUR_UTIR_API_KEY",
        "SSC_API_URL": "https://api.utir.dev"
      }
    }
  }
}
```

### ChatGPT

Not supported. ChatGPT needs a remote MCP server over HTTPS, and this one is local (stdio).

## License

UNLICENSED — proprietary software.
