<p align="center">
  <img src="assets/icon.svg" alt="" width="32" height="40">
</p>

<h1 align="center">Bryti</h1>

<p align="center">
  <strong>Your AI colleague, in the apps you already use.</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg" alt="License: AGPL-3.0"></a>
  <a href="https://github.com/earendil-works/pi"><img src="https://img.shields.io/badge/built%20on-pi%20SDK-purple.svg" alt="Built on pi"></a>
</p>

<p align="center">
  <img src="assets/chat-example.svg" alt="Bryti conversation showing research, memory recall, and proactive follow-up" width="540">
</p>

Bryti is a self-hosted personal AI agent for Telegram, WhatsApp, Threema, and its own encrypted web client. It remembers conversations, tracks commitments, runs background research, and can write extensions for new integrations. Built on the [pi SDK](https://github.com/earendil-works/pi).

Sessions, memory, and configuration stay on your host. Messages and tool data are sent to the model providers and integrations you configure; self-hosting does not make cloud inference local.

## Features

- Persistent conversations with core memory, searchable archival facts, and conversation history. Embeddings run locally by default.
- Projections: reminders and recurring tasks with time windows, fact triggers, and dependencies. Background reflection captures commitments missed during chat.
- Research workers with separate sessions and scoped file access. You can steer or interrupt them while they run.
- Model selection and fallback across providers, including local Ollama and OpenAI-compatible endpoints.
- TypeScript extensions, per-user MCP servers, and codemode for composing tool calls.
- Guardrail evaluation and scoped approvals for elevated tools, using per-user operational guidelines.

## Getting started

Use a Node.js version supported by [`package.json`](package.json#L39-L41); [`.node-version`](.node-version) pins the development and CI runtime. Keep Node.js and system CA certificates updated.

```bash
git clone https://github.com/larsderidder/bryti.git
cd bryti
npm ci
mkdir -p data
cp .env.example .env
cp config.example.yml data/config.yml
```

Before starting:

1. Create a Telegram bot through [@BotFather](https://t.me/BotFather) and set `TELEGRAM_BOT_TOKEN` in `.env`.
2. Add your numeric Telegram user ID to `telegram.allowed_users` in `data/config.yml`.
3. Choose `agent.model`, fallback models, and provider credentials using the examples in [`config.example.yml`](config.example.yml).

For subscription providers, run `npm exec -- pi login PROVIDER` as the user running Bryti. Model logins are read from `~/.pi/agent/auth.json`, or `$PI_CODING_AGENT_DIR/auth.json` when set. For API billing, set the provider's `api_key` to an environment reference such as `${OPENAI_API_KEY}` and supply the value in `.env`.

```bash
npm run build
npm start
```

For development, use `npm run dev`. The default local embedding model downloads on first use; optional embedding failures fall back to keyword search. Alternative channels and embedding providers are configured in the example file.

### Docker

Prepare `.env` and `data/config.yml` as above. Build with a supported Node.js image, overriding the Dockerfile's older default:

```bash
docker compose build --build-arg NODE_IMAGE=node:24.22.1-bookworm-slim
docker compose up -d
docker compose logs -f bryti
```

The container runs as `node` (UID 1000); the mounted `data/` directory must be writable by that user. For API keys, use provider `api_key` entries referencing variables in `.env`. For subscription logins, mount the pi credential directory and set `PI_CODING_AGENT_DIR` inside the container; host logins are not mounted automatically.

## Channels

| Channel | Maturity | Setup |
| --- | --- | --- |
| Telegram | Stable | Bot token and user allowlist; DM or opt-in group mode |
| WhatsApp | Beta | Dedicated phone number and QR authentication through Baileys |
| Threema | Alpha | [Gateway E2E setup](docs/threema-gateway-setup.md) |
| Web E2EE | Alpha | `web_e2ee` configuration and `npm run cli -- web-e2ee invite` |

Telegram supports PDF uploads with local text extraction and optional page images for image-capable models. Voice support is configurable. WhatsApp's Web integration may require re-authentication; the alpha channels need more operational and security review.

## Configuration and integrations

[`config.example.yml`](config.example.yml) documents the available settings and provider options. Values support `${VARIABLE}` substitution, and the CLI loads `.env` automatically. An optional `data/agent.yml` selects tool groups and agent behavior; [`src/config.ts`](src/config.ts) defines its supported fields.

Web research uses workers by default. Direct main-session web tools require the `web` tool group in `agent.yml`. Worker search queries anonymous Parallel and the configured SearXNG instance by default; page extraction can fall back to hosted Parallel. Review `tools.web_search` and `tools.fetch_url`, including the example's SearXNG endpoint, before first run.

### Google accounts and email previews

Enable the user's account alias under `google.users` and configure the OAuth client credentials. The client needs access to the Google Calendar API, Gmail API and Search Console API. Connect from the operator terminal:

```bash
npm run cli -- google login --user-id USER_ID --account personal --email owner@example.com
npm run cli -- google accounts --user-id USER_ID
```

The OAuth client must accept the loopback redirect printed by the CLI. On a headless host, forward that callback port before opening the authorization URL. Account credentials are stored privately per user; reconnection requires a new alias.

Optional Gmail and IMAP triggers send plain-text email previews without invoking the model or tools. The commented configuration examples include sender authentication and destination requirements.

### Extensions and MCP

Extensions live in `data/files/extensions/` and load on restart. See the [extension guide](defaults/extensions/EXTENSIONS.md) for the tool format.

Configure MCP servers in `data/users/<userId>/mcp.json` using pi's `mcpServers` format. Bryti uses only this per-user configuration. Use the bundled pi CLI (`@earendil-works/pi-coding-agent`) to match Bryti's SDK version:

```bash
PI_CODING_AGENT_DIR=/path/to/data/users/USER_ID npm exec -- pi mcp login SERVER_NAME
```

Reload the session after changing MCP configuration. Extension and MCP tools use Bryti's approval policy; workers load neither. Codemode can compose tool calls while retaining their approvals, but a failed script does not undo completed operations.

## Safety and recovery

Elevated tools receive an ALLOW, ASK, or BLOCK verdict against the request and approved operational guidelines. ASK requires scoped confirmation, BLOCK prevents execution, and unavailable guardrail models require approval. Unattended tasks defer calls that need confirmation. Use `/trust` to inspect saved grants or `/trust revoke <id>` to revoke one.

The guardrail is not an operating-system sandbox: extensions run with Bryti's permissions. Worker results and fetched content remain untrusted even when file access is restricted.

Durable receipts track execution and delivery outcomes, including recorded tool effects. On restart, queued work can resume, but interrupted execution is not automatically repeated. Uncertain effects or delivery can pause recurring tasks for review. Inspect them without invoking a model:

```bash
npm run cli -- work list --user-id USER_ID
npm run cli -- work inspect --user-id USER_ID --work-id RECEIPT_ID
```

After verifying the whole task, `work reconcile` records the outcome and releases future scheduling without replaying the old run. See `npm run cli -- help` for its arguments and checks.

## Data and operations

When running from this checkout, persistent state lives in `data/`, including credentials and conversation history. Set `BRYTI_DATA_DIR` to use another location. Stop Bryti before copying the directory for a consistent backup, and protect it as sensitive data. Keep `.env` and any external credential files in your secure backup too.

Use `npm run cli -- help` for the operator commands. Private, rotating lifecycle diagnostics live in `data/logs/diagnostics.jsonl`; provider metadata capture is opt-in.

## Development

```bash
npm run check
```

This runs tests, builds the application, and checks the compiled PDF worker and bounded session loading. After installing with `--ignore-scripts`, run `npm run prepare:dependencies` before tests, builds, or startup; normal installs run it automatically.

Start with [`src/index.ts`](src/index.ts) for application lifecycle, [`src/agent.ts`](src/agent.ts) for sessions, and [`src/cli.ts`](src/cli.ts) for operator commands. Memory, projections, trust, workers, channels, and work receipts each have their own source directory.

[Issues and pull requests](https://github.com/larsderidder/bryti/issues) are welcome.

## License

[AGPL-3.0-only](LICENSE)
