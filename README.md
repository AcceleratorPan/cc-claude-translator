# Session Display

Session display and input refinement for [Claude Code](https://code.claude.com). The default provider is Antigravity ACP, with optional Gemini API failover.

## Input and session behavior

- **Input processing** covers typed and queued prompts, prompt-bearing slash command arguments (including `/compact`), custom answers, annotations, and feedback when an action is declined. File contents and ordinary tool results pass through unchanged.
- **Input checks** cover CJK and fullwidth characters in prose and paths. Fenced code blocks and inline code are exempt. No English words are blocked. The provider can revise a draft twice. The checks apply to edited previews, pass-through mode and both raw prefixes too. An exact path or command containing restricted text may be blocked.
- **Model context** receives the prepared English prompt. The plugin keeps `/tr` controls, progress indicators and display translations out of model messages. It registers no model tools, skills, or subagents. The configured translation provider processes the source text.
- **Provider context** draws from two opening prompts, the latest summary and eight recent text messages. Each Antigravity session starts with up to four recent excerpts and receives only new context after that. Gemini API requests include up to 12,000 characters of confirmed context. Drafts and revision prompts stay within the current request. A live Antigravity session may retain drafts until it rotates.
- **Concurrent input** starts in a second provider session when a reply is still being processed. Each session needs its own initial context. The reply keeps streaming without cancellation or replay.
- **Prewarming** starts the agy process and initializes ACP on session start or `/tr on`. The model session opens with the first translation request.
- **Rewind** keeps Claude Code’s native menu on `/rewind` and double Esc. Restoring the conversation puts the saved original draft back in the prompt box and trims the local display cache. Use `/tr rewind` for bilingual previews. The native menu displays the prompts sent to Claude.
- **Antigravity after rewind** forks at the last retained input with a saved ACP message ID on the next translation (agy 1.5.28+). The original branch remains in agy. If no checkpoint is available or the fork is unsupported, translation starts a new session with the retained context.
- **Resume** restores original drafts and completed views from `CLAUDE_PLUGIN_DATA/sessions`. Automatic display starts off in each new or resumed conversation.

Prompts made entirely of fenced or inline code skip polishing. A provider cannot exempt prose by adding backticks. Set `polishMinWords` to `6` to skip short English prompts and mostly code or command input under `polish`. The default of `0` keeps standard refinement enabled. The `minimal` policy skips English prompts of up to 12 words.

### Content that reaches Claude unchanged

The input checks leave these sources intact, including any CJK text they contain.

- Tool results such as files read by Claude, Bash output and Git commit messages
- Standard output and errors from `!` shell commands
- Attachments other than queued commands, including IDE selections, `@file` references, `CLAUDE.md` and context supplied by other plugins
- Memory written to `CLAUDE.md` through `#` on hosts that support it

The plugin recognizes user feedback by the host's rejection prefixes. Other tool messages, including plan paths, pass through unchanged. Subagent feedback gets no main-session context snapshot. It can still use the live Antigravity session.

## Provider access and limits

- The plugin launches `agy acp --stdio --sandbox` in a separate working directory with no MCP servers, filesystem access through the client, or terminal capability. It declines permission and form requests and cancels a turn on tool-call notifications. A notification can arrive after an operation has started.
- The default local model is `gemini-4-hydrogen-medium`, with the reasoning level included in its ID. The plugin requests a single Gemini model without `--agent` and rejects orchestrator model names. Availability and billing depend on the account and provider.
- The local daemon uses a per-window authenticated Unix socket in an owner-only directory. The display cache stores original prompts and translations as plain text.
- An agy quota error starts a 15-minute cooldown. A new translation request after that interval tests recovery. During cooldown, requests use the configured Gemini API if a key is available.
- Set the API key through `/plugin configure session-display@session-display` or `GEMINI_API_KEY`. The plugin uses the official Gemini Developer API at `generativelanguage.googleapis.com` and defaults to `gemini-3.5-flash-lite`, including for automatic fallback.

## Requirements

- **Claude Code 2.1.326+** (function hooks / mods API)
- **Node.js 18+** on `PATH`
- **Google Antigravity CLI (`agy`) 1.5+** signed in (`agy login`), and/or a **Gemini API Key** (`geminiApiKey` in `/plugin configure` or `GEMINI_API_KEY` env var)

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

Start a new Claude Code session so the hooks load. If Claude Code asks whether you trust the workspace, accept the prompt for a workspace you trust. To change the provider, use `/plugin configure session-display@session-display`.

The **Enabled** switch under Session Display in `/config` defaults to on. Turn it off to disable input processing, session display, and `/tr` immediately and in future sessions. Options set in `/config` persist across sessions independently of `/tr on`, which always starts off in each new or resumed conversation.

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

While the plugin owns `/tr`, it keeps standalone command lines and their display output out of ordinary and queued prompts. This also applies to `::raw /tr seen`. To discuss the command with Claude, mention it in a sentence or quote it as inline code.

| Command | Effect |
| --- | --- |
| `/tr` | In fullscreen, show the first untranslated reply block or progress summary on screen, starting at the top. Repeat for the next one. In classic mode, show the latest block. |
| `/tr seen` | Show all untranslated reply blocks and progress summaries on screen when the command runs. Requires fullscreen. |
| `/tr 1` or `/tr -1` | Show the latest assistant text block, regardless of scroll position. |
| `/tr N` | Show the last `N` assistant text blocks (1–999). Each displayed progress summary counts as one block. |
| `/tr -N` | Show only the `N`th assistant text block from the end (1–999). If fewer than `N` blocks are available, nothing happens. |
| `/tr all` | Show available replies and displayed progress summaries since the last compaction. |
| `/tr rewind` | Press or hold ↑/↓ to scroll through prompts. Each prompt appears once, with a second line when the saved draft differs. Enter restores the conversation only. Press `r` for the native menu, also used for the first row. |
| `/tr on` | Enable automatic display for new replies, progress summaries and questions. |
| `/tr off` | Turn off automatic display and cancel work in progress. Completed views remain visible. |

Automatic display translates replies when Claude Code renders them. When it shows only a progress summary, the plugin translates that summary instead of the hidden text.

Run `/tui` to check the renderer. [Fullscreen rendering](https://code.claude.com/docs/en/fullscreen) works in a small terminal window too. Use `/tui fullscreen` to enable it or `/tui default` to return to classic mode. Classic mode leaves scrolling to the terminal, so `/tr seen` prompts you to switch.

In fullscreen, even one visible line of a reply or summary counts. `/tr` and `/tr seen` prepare the entire block, skip completed or running work, and show a notice when nothing remains on screen. A summary uses only the displayed text. Scrolling or reflow during a batch does not change its selection.

Manual display works with automatic display on or off and retries failed replies. Fullscreen updates the original replies as results arrive. The classic terminal groups requested results in a temporary display row outside the saved conversation. Input processing stays enabled in both modes.

Choose `combined` or `single` in the display settings. Choose `preview` in the prompt confirmation settings to review or edit the English prompt before sending.

The command registers as `/tr` with the description `Display controls`. Claude Code can include the working directory and recent Git commits in model context, so running inside this repository can reveal the plugin name and commands even when the plugin is disabled.

Claude Code 2.1.351 marked rewritten prompts as `other` and unchanged typed prompts as `typed` in request metadata. This field did not identify the plugin. The host can also record a blocked prompt's error in its local transcript.

Plugin managers and installed metadata can expose the plugin ID. Marketplace installation omits the `--plugin-dir` launch argument. The local `agy` subprocess launches as `session-helper` and the daemon uses a temporary working directory. Its arguments, open files and terminal output can still identify the plugin.

For sessions with legacy `/tr` or `/translator` transcript entries, close the session and run `node scripts/mark-legacy-commands-local.mjs /path/to/session.jsonl` before resuming. The script marks those entries as display-only and saves a backup beside the transcript.

Use `::raw ` in the terminal to bypass polishing. The older `!raw ` prefix still works where the host passes it through as a prompt. Interactive terminals can interpret a leading `!` as a shell command. Skipped prompts may still appear in later context. CJK and fullwidth characters are allowed inside code, but still block submission in prose or paths.

## Validation & Tests

Use Node.js 22.18+ for the worker suite, which also loads the TypeScript hash implementation.

```sh
cd cc-claude-translator
claude plugin validate --strict .
claude plugin test .
tsc -p .
node --test worker/lib/*.test.mjs test/*.test.mjs
```
