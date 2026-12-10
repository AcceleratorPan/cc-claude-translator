# cc-gemini-translator

A bilingual prompt refiner and output translator mod for [Claude Code](https://code.claude.com), powered by Gemini (`agy acp --stdio` by default, with automatic failover to the direct Gemini REST API when `agy` quota is exhausted).

## Hard Red Lines

- **Strict 100% English for Claude**: Every user prompt, `/compact` instruction, prompt-bearing slash command argument, `AskUserQuestion` custom answer, `ExitPlanMode` feedback, and permission-denial reason is translated and verified to contain **zero Chinese characters, zero CJK Unicode symbols, and zero fullwidth punctuation** (`\p{Script=Han}`, CJK punctuation/radicals/small forms, fullwidth ASCII/punctuation, enclosed ideographic symbols) before entering Claude Code.
- **Two-Stage Forbidden-Char Gate (Direct Symbol Fix → Up to 2 Gemini Revisions)**: Every translated English prompt is first scanned for forbidden characters; simple fullwidth/halfwidth/CJK punctuation, brackets, whitespace, and fullwidth ASCII (`，。！？（）：；【】《》「」｡｢｣､Ａ-Ｚ０-９`, small/vertical forms) are deterministically replaced with natural ASCII equivalents on the spot (zero extra model latency). Only if non-replaceable forbidden characters (e.g. Han ideographs, currency symbols like `￥`, Katakana/Bopomofo) remain after replacement does the daemon send a dedicated `INPUT_REFINE_REVISION` rejection prompt listing the exact remaining characters, Unicode code points (`U+XXXX`), context snippets (`>>>...<<<`), and the symbol-cleaned draft—retrying **at most 2 times** (max 3 total attempts). If forbidden characters still remain after 2 retries, it fails closed (`422 RED_LINE_CJK_REMAINING`) and drops the Chinese prompt so zero Chinese ever reaches Claude.
- **Fail-Closed Protection**: If translation fails, times out, or hits quota without a configured Gemini API fallback, any input containing forbidden Chinese/fullwidth characters is dropped (`{ drop }`) and restored to your prompt box—never leaked to Claude.
- **Model context**: Claude receives the refined English user prompt. Chinese display translations, original drafts, and translation status stay out of model requests. The plugin adds no tools, skills, or subagents. The model-facing sandbox summary omits the plugin and Antigravity directories while the launcher still protects them.
- **Translation context**: Prompt refinement uses up to two opening user messages, the latest compaction summary when available, and up to six recent text messages. Output and question translation use the text being translated. The daemon does not build a second full transcript.
- **Resume**: Original prompts and completed display translations are cached by session under the plugin's private data directory (`CLAUDE_PLUGIN_DATA/sessions`). `/resume` restores this cache without calling Gemini again for saved translations, and `/tr off` still shows the native transcript.


## Google Antigravity (`agy`) Compliance & 1x Billing Guardrails

All `agy` invocations strictly follow [Google Antigravity Terms of Service](https://antigravity.google/terms/) and [FAQ / ACP Guidelines](https://antigravity.google/docs/faq/):

- **Unmodified Official ACP Interface**: Launches only the unmodified `agy` binary with officially documented flags `['acp', '--stdio', '--sandbox']` (`assertCompliantAgyArgs` rejects `--agent`/`-agent`, `--override_user_agent_name`, `--cloud_code_endpoint`, `--dangerously-skip-permissions`, and undocumented runtime overrides).
- **1x Standard Single-Model Gemini Tier**: Never passes `--agent` or loads `.agents/agents/*` profiles (avoiding custom-agent billing multipliers), defaults to standalone `gemini-4-hydrogen-medium` (available on all plans), rejects multi-model `orchestrator` slugs and third-party partner models on the `agy` backend (`assertCompliantAgyModel`), and forbids tool/subagent/swarm/workflow execution inside the translator prompt.
- **Honest Client Identity & Zero Credential Extraction**: Identifies itself as `cc-gemini-translator` (never spoofing Zed/JetBrains/Xcode), never reads `~/.gemini/antigravity-cli/` or extracts OAuth tokens, never calls ACP `authenticate`, and listens only on a per-window authenticated `0600` Unix socket inside an owner-only directory.
- **Zero-Retry Quota Halt & Official API Failover**: On `429` / `RESOURCE_EXHAUSTED`, immediately halts `agy` with zero retries and fails over to the official Gemini Developer API (`generativelanguage.googleapis.com` via your own `GEMINI_API_KEY`) if configured. Tip: keep `useG1Credits: false` ("AI Credit Overages = Never") in `agy /config` if you want automatic failover to `gemini-api` rather than consuming paid Google One AI Credits after baseline quota runs out. For high-volume automated or enterprise confidential workloads, switch to direct `gemini-api` (`/tr api`) or configure `agy` with Google Cloud Pay-As-You-Go / Enterprise.

## Requirements

- **Claude Code 2.1.326+** (function hooks / mods API)
- **Node.js 18+** on `PATH`
- **Google Antigravity CLI (`agy`) 1.5+** signed in (`agy login`), and/or a **Gemini API Key** (`geminiApiKey` in `/config` or `GEMINI_API_KEY` env var)

## Quick Start

From the project where you want to use Claude Code, run the launcher by its absolute path:

```sh
/path/to/cc-claude-translator/scripts/claude-translator
```

The launcher keeps native session persistence enabled for `/resume`. It blocks model file tools and sandboxed Bash from reading the plugin directory, the Claude Code configuration directory (including prompt history, session files and backups), the default Antigravity CLI data directory, and common shell history files. It also removes `GEMINI_API_KEY` from sandboxed Bash. These rules apply to sessions started through the launcher and require Claude Code's sandbox.

Claude Code still manages its own prompt history and may save typed text there. Google receives the text it translates, and the Antigravity CLI may keep its own records. Other mods, MCP servers, desktop or terminal recording, and backups stored elsewhere have their own access rules. Full isolation from privileged local processes requires a separate OS account or container. See [Claude Code sandbox scope](https://code.claude.com/docs/en/sandboxing#scope).

Use `/tr` (or `/translator`) inside Claude Code:

- `/tr` — open or focus the side translation pane
- `/tr bilingual` — Chinese + dimmed refined English preview in main stream (default)
- `/tr zh` — pure Chinese display in main stream (underlying transcript stays 100% English)
- `/tr pane` — keep main stream pure English, view Chinese in the docked side pane
- `/tr off` — show original English (red-line guard still blocks raw Chinese from reaching Claude)
- `/tr preview` / `/tr auto` — toggle English prompt preview confirmation before sending
- `/tr agy` / `/tr api` — switch between `agy` ACP and direct Gemini REST API backends
- `/tr status` — inspect backend, model, failover state, and cache metrics in a local notification
- `/tr reset` — rebuild the translation context from Claude Code on the next prompt

Translation commands show their feedback as panes or notifications. For a session that already contains a legacy `/tr` or `/translator` transcript entry, close the session and run `node scripts/mark-legacy-commands-local.mjs /path/to/session.jsonl` before resuming it. The script keeps the command rows on disk, marks this plugin's entries as display-only, and saves a backup beside the transcript.

Prefix any pure ASCII English prompt with `!raw ` to bypass polishing and send directly to Claude.

## Validation & Tests

```sh
cd cc-claude-translator
claude plugin validate --strict .
claude plugin test .
node --test worker/lib/*.test.mjs test/*.test.mjs
```
