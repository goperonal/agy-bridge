# Antigravity CLI (`agy`) Chat Bridge

Lightweight, production-ready **Telegram & Discord bridge** for the official **Google Antigravity CLI (`agy`)** using native `stream-json` mode.

> **ToS-Safe Thin Client:** Talks directly to your local official `agy` binary (`--input-format stream-json --output-format stream-json`) without reverse-proxying or extracting OAuth tokens.

## Features
- **Telegram (grammY) & Discord (discord.js)** with strict user allowlists.
- **Persistent Sessions (SQLite `node:sqlite`)** with automatic `--conversation <id>` resume and idle process auto-sleep.
- **Live Quota & Token Tracking:** `/usage` queries `agy -p "/usage" --output-format json` (0 tokens) alongside local SQLite session/daily/all-time token stats; `/tokens` for instant local stats.
- **Live Model Picker (`/model`):** Lists available models dynamically with Telegram inline keyboard buttons and slug validation.
- **Multi-Account Switcher (`/account`):** Switch between multiple Google/AGY accounts (`~/.gemini/antigravity-cli-<name>`) atomically via symlink directly from Telegram inline buttons — auto-resets the active session without restarting PM2, with built-in OAuth login detection and non-symlink safety guard.
- **Media & Voice Support:** Accepts photos, documents (`.pdf`, `.txt`, `.md`, `.json`, `.csv`, `.log`, `.yaml`), and Telegram **voice notes / audio** (`.ogg`, `.mp3`, `.m4a`, `.wav`), with automatic 24h inbox cleanup.
- **Rich Markdown Rendering:** Code-fence-aware chunking, GFM tables, safe Telegram HTML escaping, and automatic `.md` file attachment for long responses or newly created `.md` files.
- **Proactive Scheduler (`/cron`):** Supports 5-field cron, `every <n><m|h|d>`, and `in <n><m|h|d>`, plus **0-token `script:` mode** (`no-agent`) and `[SILENT]` suppression.
- **Multi-Bot / Multi-Persona Ready:** Run multiple isolated Telegram bots from one codebase via `BRIDGE_ENV_FILE`, each with its own `AGY_WORKDIR` (`GEMINI.md`), SQLite DB, and inbox.

## Slash Commands
- `/usage` — Live `agy` CLI account quota + local bridge token stats
- `/tokens` — Instant local token usage summary
- `/status` — Process state, active AGY account, queue length, model, effort, workdir
- `/model [slug|default]` — Interactive model picker (Telegram inline keyboard) or direct model switch
- `/account [name]` (alias `/akun`) — Interactive AGY account switcher (Telegram inline keyboard) or switch to `~/.gemini/antigravity-cli-<name>`
- `/effort <low|medium|high|xhigh|max>` — Switch reasoning effort
- `/cwd <path>` — View or change working directory (enforces `AGY_ALLOWED_CWDS`)
- `/cron` — Manage scheduled jobs (`/cron add <expr> | <prompt or script: cmd>`, `/cron del <id>`, `/cron toggle <id>`)
- `/raw` — Re-send the last response as `response.md`
- `/stop` — Interrupt active turn (`SIGINT`) and clear queue
- `/new` — Reset conversation and start a fresh `agy` session
- `/help` — Show command list

## Deployment Guide
See **[SETUP.md](./SETUP.md)** for full step-by-step installation, PM2 configuration, multi-bot setup, **multi-account AGY switcher setup**, and security hardening on a new server.
