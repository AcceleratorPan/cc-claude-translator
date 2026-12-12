# Session Display

Session display and input refinement for [Claude Code](https://code.claude.com). The default provider is Antigravity ACP, with optional Gemini API failover.

## Input and session behavior

- **Input processing** covers typed and queued prompts, prompt-bearing slash command arguments (including `/compact`), custom answers, annotations, and feedback when an action is declined. File contents and ordinary tool results pass through unchanged.
- **Input checks** cover CJK and fullwidth characters in prose and paths. Fenced code blocks and inline code are exempt. No English words are blocked. The provider can revise a draft twice. The checks apply to edited previews, pass-through mode and `!raw` too. An exact path or command containing restricted text may be blocked.
- **Model context** receives the prepared prompt. The configured provider processes the source text. The plugin stores the original draft in its local display cache and registers no model tools, skills, or subagents.
- **Provider context** draws from two opening prompts, the latest summary and eight recent text messages. Each Antigravity session starts with up to four recent excerpts and receives only new context after that. The Gemini API replays up to 12,000 characters of input and question excerpts. It starts a fresh history when the budget is exceeded. Output translations stay out of that history.
- **Concurrent input** starts in a second provider session when a reply is still being processed. Each session needs its own initial context. The reply keeps streaming without cancellation or replay. The provider can prewarm on session start or `/tr on` without sending a model prompt. Set `prewarm` to `off` to disable startup prewarming.
- **Resume** restores original drafts and completed views from `CLAUDE_PLUGIN_DATA/sessions`. Automatic display starts off in each new or resumed conversation.

Set `polishMinWords` to `6` to skip short English prompts and mostly code or command input under `polish`. The default of `0` keeps standard refinement enabled. The `minimal` policy skips English prompts of up to 12 words.

### Content that reaches Claude unchanged

The input checks leave these sources intact, including any CJK text they contain.

- Tool results such as files read by Claude, Bash output and Git commit messages
- Standard output and errors from `!` shell commands
- Attachments other than queued commands, including IDE selections, `@file` references, `CLAUDE.md` and context supplied by other plugins
- Memory written to `CLAUDE.md` through `#` on hosts that support it

## Google Antigravity (`agy`) Compliance & 1x Billing Guardrails

All `agy` invocations strictly follow [Google Antigravity Terms of Service](https://antigravity.google/terms/) and [FAQ / ACP Guidelines](https://antigravity.google/docs/faq/):

- **Unmodified Official ACP Interface**: Launches only the unmodified `agy` binary with officially documented flags `['acp', '--stdio', '--sandbox']` (`assertCompliantAgyArgs` rejects `--agent`/`-agent`, `--override_user_agent_name`, `--cloud_code_endpoint`, `--dangerously-skip-permissions`, and undocumented runtime overrides).
- **1x Standard Single-Model Gemini Tier**: Never passes `--agent` or loads `.agents/agents/*` profiles (avoiding custom-agent billing multipliers), defaults to standalone `gemini-4-hydrogen-medium` (available on all plans), rejects multi-model `orchestrator` slugs and third-party partner models on the `agy` backend (`assertCompliantAgyModel`), and forbids tool/subagent/swarm/workflow execution while processing input.
- **Honest Client Identity & Zero Credential Extraction**: Identifies itself as `session-display` (never spoofing Zed/JetBrains/Xcode), never reads `~/.gemini/antigravity-cli/` or extracts OAuth tokens, never calls ACP `authenticate`, and listens only on a per-window authenticated `0600` Unix socket inside an owner-only directory.
- **Zero-Retry Quota Halt & Official API Failover**: On `429` / `RESOURCE_EXHAUSTED`, stops using `agy` for 15 minutes, tries it again on a new request after that interval, and falls back to the official Gemini Developer API (`generativelanguage.googleapis.com` via your own `GEMINI_API_KEY`) if configured. Tip: keep `useG1Credits: false` ("AI Credit Overages = Never") in `agy /config` if you want automatic failover to `gemini-api` rather than consuming paid Google One AI Credits after baseline quota runs out. For high-volume automated or enterprise confidential workloads, switch to direct `gemini-api` in the plugin settings or configure `agy` with Google Cloud Pay-As-You-Go / Enterprise.

## Requirements

- **Claude Code 2.1.326+** (function hooks / mods API)
- **Node.js 18+** on `PATH`
- **Google Antigravity CLI (`agy`) 1.5+** signed in (`agy login`), and/or a **Gemini API Key** (`geminiApiKey` in `/config` or `GEMINI_API_KEY` env var)

## Installation

The GitHub repository name `AcceleratorPan/cc-claude-translator` is independent of the plugin ID `session-display`.

In Claude Code:

```
/plugin marketplace add AcceleratorPan/cc-claude-translator
/plugin install session-display@session-display
```

Or from a shell, in one step:

```sh
claude plugin install session-display --marketplace AcceleratorPan/cc-claude-translator
```

Start a new Claude Code session so the hooks load. To change the provider, use `/plugin configure session-display@session-display`.

To update or remove it:

```sh
claude plugin update session-display@session-display
claude plugin uninstall session-display@session-display
```

### Upgrading from 0.2.x

The new plugin ID changes `CLAUDE_PLUGIN_DATA`. Claude Code will not automatically carry over your bilingual session cache. From this checkout, update the marketplace and install the new ID, then copy the cache.

```sh
claude plugin uninstall --keep-data cc-gemini-translator@cc-gemini-translator
claude plugin marketplace add AcceleratorPan/cc-claude-translator
claude plugin install session-display@session-display
node scripts/migrate-plugin-data.mjs --dry-run
node scripts/migrate-plugin-data.mjs
```

The script prints the source and destination directories. It copies only `sessions/*.json`, preserving the originals and skipping existing files in the destination. It uses `CLAUDE_CONFIG_DIR` or `~/.claude` and keeps inline and marketplace caches separate.

### Local checkout

Install from a local checkout by passing its absolute path:

```sh
claude plugin install session-display --marketplace /path/to/cc-claude-translator
```

To load the checkout for a single session, run the launcher from the project where you want to use Claude Code:

```sh
/path/to/cc-claude-translator/scripts/session-display
```

## Quick Start

Type `/tr` directly in the local interactive terminal. The command is hidden from typeahead and `/help`, and accepts only terminal input identified by Claude Code as a composer action.

| Command | Effect |
| --- | --- |
| `/tr` | Show the alternate view for the last user turn’s replies. |
| `/tr N` | Show the alternate view for replies in the last `N` turns, from 1 to 999. |
| `/tr all` | Show the alternate view for all replies in the current conversation. |
| `/tr on` | Enable automatic display for new replies and questions. |
| `/tr off` | Turn off automatic display and cancel work in progress. Completed views remain visible. |

Manual display is available while automatic display is off and reuses saved views. Fullscreen updates the original replies as results arrive. The classic terminal prints the requested results together. Input processing stays enabled in both modes.

Choose `bilingual` or `zh-only` in the plugin's display settings. Choose `preview` in the prompt confirmation settings to review or edit the English prompt before sending.

The command registers as `/tr` with the description `Display controls`. Plugin managers and installed metadata can still expose the plugin ID. Marketplace installation omits the `--plugin-dir` launch argument. The `agy` process remains visible in `ps`, and access to the installed files or the terminal can still reveal the plugin.

For sessions with legacy `/tr` or `/translator` transcript entries, close the session and run `node scripts/mark-legacy-commands-local.mjs /path/to/session.jsonl` before resuming. The script marks those entries as display-only and saves a backup beside the transcript.

Prefix a prompt with `!raw ` to bypass polishing. CJK and fullwidth characters are allowed inside code, but still block submission in prose or paths.

## Validation & Tests

Use Node.js 22.18+ for the worker suite, which also loads the TypeScript hash implementation.

```sh
cd cc-claude-translator
claude plugin validate --strict .
claude plugin test .
tsc -p .
node --test worker/lib/*.test.mjs test/*.test.mjs
```
