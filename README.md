# cc-gemini-translator

A zero-leak, zero-awareness bilingual prompt refiner and output translator mod for [Claude Code](https://code.claude.com), powered by Gemini (`agy acp --stdio` by default, with automatic failover to the direct Gemini REST API when `agy` quota is exhausted).

## Hard Red Lines

- **Strict 100% English for Claude**: Every user prompt, `/compact` instruction, prompt-bearing slash command argument, `AskUserQuestion` custom answer, `ExitPlanMode` feedback, and permission-denial reason is translated and verified to contain **zero Chinese characters, zero CJK Unicode symbols, and zero fullwidth punctuation** (`\p{Script=Han}`, CJK punctuation/radicals/small forms, fullwidth ASCII/punctuation, enclosed ideographic symbols) before entering Claude Code.
- **Two-Stage Forbidden-Char Gate (Direct Symbol Fix → Up to 2 Gemini Revisions)**: Every translated English prompt is first scanned for forbidden characters; simple fullwidth/halfwidth/CJK punctuation, brackets, whitespace, and fullwidth ASCII (`，。！？（）：；【】《》「」｡｢｣､Ａ-Ｚ０-９`, small/vertical forms) are deterministically replaced with natural ASCII equivalents on the spot (zero extra model latency). Only if non-replaceable forbidden characters (e.g. Han ideographs, currency symbols like `￥`, Katakana/Bopomofo) remain after replacement does the daemon send a dedicated `INPUT_REFINE_REVISION` rejection prompt listing the exact remaining characters, Unicode code points (`U+XXXX`), context snippets (`>>>...<<<`), and the symbol-cleaned draft—retrying **at most 2 times** (max 3 total attempts). If forbidden characters still remain after 2 retries, it fails closed (`422 RED_LINE_CJK_REMAINING`) and drops the Chinese prompt so zero Chinese ever reaches Claude.
- **Fail-Closed Protection**: If translation fails, times out, or hits quota without a configured Gemini API fallback, any input containing forbidden Chinese/fullwidth characters is dropped (`{ drop }`) and restored to your prompt box—never leaked to Claude.
- **Invisible to Claude**: Registers no model-facing tools or subagents, injects nothing into the system prompt or `CLAUDE.md`, never writes translations into Claude's `.jsonl` transcript (`$.session.append` is never used for storage), and keeps `/tr` command responses strictly display-only (`isTextDisplayOnly: true`).
- **Full Session Context Sync**: Tracks Claude Code's authoritative `$.session.messages()` as the Single Source of Truth—streaming incremental deltas on linear turns for maximum cache hit rate, and cleanly resetting/re-seeding the translator context on `/compact`, `/rewind`, `/clear`, `/branch`, and `/resume`.

## Google Antigravity (`agy`) Compliance & 1x Billing Guardrails

All `agy` invocations strictly follow [Google Antigravity Terms of Service](https://antigravity.google/terms/) and [FAQ / ACP Guidelines](https://antigravity.google/docs/faq/):

- **Unmodified Official ACP Interface**: Launches only the unmodified `agy` binary with officially documented flags `['acp', '--stdio', '--sandbox']` (`assertCompliantAgyArgs` rejects `--agent`/`-agent`, `--override_user_agent_name`, `--cloud_code_endpoint`, `--dangerously-skip-permissions`, and undocumented runtime overrides).
- **1x Standard Single-Model Gemini Tier**: Never passes `--agent` or loads `.agents/agents/*` profiles (avoiding custom-agent billing multipliers), defaults to standalone `gemini-4-hydrogen-medium` (available on all plans), rejects multi-model `orchestrator` slugs and third-party partner models on the `agy` backend (`assertCompliantAgyModel`), and forbids tool/subagent/swarm/workflow execution inside the translator prompt.
- **Honest Client Identity & Zero Credential Extraction**: Identifies itself as `cc-gemini-translator` (never spoofing Zed/JetBrains/Xcode), never reads `~/.gemini/antigravity-cli/` or extracts OAuth tokens, never calls ACP `authenticate`, and listens only on a single-user `0600` local Unix socket tied to the active Claude Code session PID.
- **Zero-Retry Quota Halt & Official API Failover**: On `429` / `RESOURCE_EXHAUSTED`, immediately halts `agy` with zero retries and fails over to the official Gemini Developer API (`generativelanguage.googleapis.com` via your own `GEMINI_API_KEY`) if configured. Tip: keep `useG1Credits: false` ("AI Credit Overages = Never") in `agy /config` if you want automatic failover to `gemini-api` rather than consuming paid Google One AI Credits after baseline quota runs out. For high-volume automated or enterprise confidential workloads, switch to direct `gemini-api` (`/tr api`) or configure `agy` with Google Cloud Pay-As-You-Go / Enterprise.

## Requirements

- **Claude Code 2.1.326+** (function hooks / mods API)
- **Node.js 18+** on `PATH`
- **Google Antigravity CLI (`agy`) 1.5+** signed in (`agy login`), and/or a **Gemini API Key** (`geminiApiKey` in `/config` or `GEMINI_API_KEY` env var)

## Quick Start

Load locally:

```sh
claude --plugin-dir ./cc-claude-translator
```

Use `/tr` (or `/translator`) inside Claude Code:

- `/tr` — open or focus the side translation pane
- `/tr bilingual` — Chinese + dimmed refined English preview in main stream (default)
- `/tr zh` — pure Chinese display in main stream (underlying transcript stays 100% English)
- `/tr pane` — keep main stream pure English, view Chinese in the docked side pane
- `/tr off` — show original English (red-line guard still blocks raw Chinese from reaching Claude)
- `/tr preview` / `/tr auto` — toggle English prompt preview confirmation before sending
- `/tr agy` / `/tr api` — switch between `agy` ACP and direct Gemini REST API backends
- `/tr status` — inspect backend, model, failover state, sync turns, and cache metrics
- `/tr reset` — force resync the translator session from Claude Code's current transcript

Prefix any pure ASCII English prompt with `!raw ` to bypass polishing and send directly to Claude.

## Validation & Tests

```sh
cd cc-claude-translator
claude plugin validate --strict .
claude plugin test .
node --test worker/lib/*.test.mjs test/*.test.mjs
```
