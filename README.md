<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/cover-dark.svg">
  <img src="assets/cover-light.svg" alt="antevoro">
</picture>

<div align="center">
  <p>
    <a href="./README.md">English</a> |
    <a href="./README_zh.md">简体中文</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/platform-macOS-000000?logo=apple&logoColor=white" alt="macOS">
    <img src="https://img.shields.io/badge/node-24%2B-339933?logo=nodedotjs&logoColor=white" alt="Node.js">
    <img src="https://img.shields.io/badge/package%20manager-pnpm-F69220?logo=pnpm&logoColor=white" alt="pnpm">
    <img src="https://img.shields.io/badge/brain-Codex%20CLI-10A37F" alt="Codex CLI">
    <img src="https://img.shields.io/badge/desktop-Electron-47848F?logo=electron&logoColor=white" alt="Electron">
    <img src="https://img.shields.io/badge/tests-node%3Atest-0A9EDC?logo=nodedotjs&logoColor=white" alt="node:test">
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="License"></a>
    <a href="https://github.com/Caldalis/antevoro/graphs/commit-activity"><img src="https://img.shields.io/github/commit-activity/m/Caldalis/antevoro" alt="Commits last month"></a>
    <a href="https://github.com/Caldalis/antevoro/issues"><img src="https://img.shields.io/github/issues/Caldalis/antevoro" alt="Issues"></a>
  </p>
</div>

# Antevoro

A resident proactive assistant for macOS. It watches your projects, prepares useful work ahead of time, and places it in an inbox waiting for your nod—nothing lands until you approve, and what lands can be undone.

You don't write prompts for it, and you don't babysit it. It stays quietly in the background and only surfaces when there is a decision worth your attention.

## What it does

- **Proactive preparation**: When a repository changes, a scheduled time arrives, or you tell it something, it wakes up to think and dispatches sandboxed "hands" in isolated copies to edit code, run tests, or research. For script-only work like image processing or file generation, hands work in a system temporary directory without copying your folder, and generated files only move into your target directory after you approve. Your working tree is never touched. It can also set "eyes" for itself to watch a signal and wait until activity settles instead of waking on every save.
- **Approval before landing**: Prepared changes, findings, and questions go into your inbox. Anything that affects the real world—merging, pushing, running commands, sending messages—waits for your approval. Irreversible actions require separate confirmation and go through an adversarial review by another model first.
- **Asks before guessing**: When multiple approaches are viable, it won't guess. It lays out 2 to 4 options labeled A, B, C, D with clear trade-offs and flags any recommendation. Pick one, add an optional note, defer it, or write your own answer; your choice and exact note come back into its next wake so it adjusts accordingly.
- **Pluggable perception**: Bundled plugins cover Lark/Feishu (calendar, meetings, @mentions) and Gmail (reading mail, saving drafts, sending mail). Additional chat or signal sources plug in the same way under `~/.antevoro/plugins/<name>/`. Each plugin's toggle, credentials, polling interval, exclusions, and hourly cap are configured in Settings → Plugins (one tab per plugin, no core changes required). When a signal only mentions a new message, it can look up conversation context read-only before deciding; after a meeting, it can search Lark Minutes by title or time to read summaries, action items, and chapters (transcripts are not read yet). Lark also supports an optional "DM command" mode (off by default): direct messages you send to the bot act like telling Antevoro directly and reply in the same DM—only your own text messages are accepted, while other senders and group chats are ignored. Plugin actions follow the same landing gate: saving an email draft is minor, whereas irreversible email sending always requires your inbox approval—even with "Bypass" mode turned on. First-time Gmail setup: create a Desktop OAuth client in Google Cloud Console, enable the Gmail API, download the JSON, run `antevoro gmail auth <file>`, and authorize in your browser.
- **Reversible by design**: Reversible changes stage a rollback snapshot before landing for one-click undo; irreversible actions say so explicitly and require separate confirmation.
- **Earns trust over time**: It remembers which action classes you approve and becomes more cautious if a class ever causes trouble. You can also define a scope where small actions land without asking.
- **Cruises on its own**: It doesn't wait for you to speak or for an event to fire. When you're away, it checks in every 20 minutes and prepares work; while you're at your Mac, it still checks without stealing focus, keyboard, or mouse; it also wakes after a short idle pause, when someone @mentions you directly, or before an upcoming meeting. Every interval can be tuned in Settings → Pace (set to `0` to disable), and restarts shortly after a recent wake won't trigger another one.
- **Non-intrusive**: It tracks whether you're focused, at a natural break, or away, choosing the right moment and the lightest notification channel. While you're focused, findings wait instead of being downgraded to a badge; the next break or departure sends one summary of everything unseen.
- **Opt-in screen context**: Beyond knowing which app is active, it can read on-screen text when needed across four window categories: browser pages, recent terminal errors, editor files, and chat windows. It can also ask what is on the machine right now—running apps, window titles, every browser tab (titles and sites only), and a recent app/site timeline—and reads window text only when asked. Each category is toggled individually and off by default.
- **Sees what you're doing**: It samples the frontmost app and browser page every five seconds; staying put for 30 seconds becomes a signal (`app.front`, `browser.tab`, plus `app.launched`/`app.quit` for apps opening and closing). Those signals never wake it by default but can back a trigger. The digest carries an app/site timeline, and proactive wakes include an excerpt of the page you're on (once per page per 30 minutes).
- **Web lookup**: Tools and frameworks move faster than model cutoffs. Both thinking and hands can search the web and read pages (including PDFs), verifying current versions and practices before advising, with sources attached.
- **Reads your documents**: It inspects spreadsheets, documents, slide decks, and PDFs inside your workspaces—formulas and errors in sheets, comments and tracked changes in docs, speaker notes on slides—and highlights issues or better options. It watches changes in those directories and files you're editing. If you regularly edit documents outside a workspace, it proposes adding that directory and only adds it after you approve, with no restart needed.
- **Persistent memory**: Remembers facts about you and your projects along with lessons learned, each tied to its source and inspectable anytime. The world model is organized into linked topic pages behind a small index; consolidation checks notes against the original records, and facts that drift are re-verified separately. Each wake prefetches the few memories related to why it woke, topic pages have a hard size cap, consolidation audits "the user said it" claims that lack a nearby user message, and `antevoro memory eval` measures paraphrase retrieval and whether the mind consults memory before acting. Every wake also keeps a capped, redacted transcript (messages, tool results, sandbox commands, kept for 60 days) so consolidation can quote the original words when checking a memory.
- **Flexible execution scope**: Execution scope can be opened up to "any public website, any app" with a denylist fallback. Password managers are always excluded, local and private networks stay off-limits, and widening scope still requires your approval every time.
- **You set the guardrails**: Configure wake frequency, daily budget, allowed directories and apps, and maximum authority ceiling—plus an emergency stop.
- **Three permission modes**: Default **Auto** adjusts trust from track record (approvals promote, incidents demote); **Open** pauses the authority ceiling while still asking before every landing; **Bypass** is the highest-risk mode (not recommended)—actions land without waiting for approval and notify you every time, with a risk confirmation dialog before enabling. All three modes remain bounded by execution scope, adversarial review, and emergency stop, and proposals to change permissions, guards, or workspaces always require your approval. Switch under Settings → Permission Mode or via `antevoro guard mode`. A separate **Unrestricted User Tasks** toggle (off by default, `antevoro guard task open`) lets Antevoro decide when to dispatch an unsandboxed hand for tasks you explicitly request—equivalent to running `codex` yourself in the terminal—while autonomous wakes stay under default permissions. When off, if a hand for your task is blocked by the sandbox, Antevoro surfaces a one-time grant item specifying exactly what to open; approving grants only that single hand once (touching credential paths still requires separate confirmation and adversarial review).

## Installation

**Install the app (recommended).** Download `Antevoro-0.0.1-arm64.dmg`, open it, and drag Antevoro into Applications. On first launch, right-click the app and choose Open — builds are ad-hoc signed until they are notarized. The app bundles its own runtime, the Codex CLI, and a precompiled perception helper, so no Node.js, pnpm, or Xcode Command Line Tools are needed.

**From source.** Requires macOS, Node.js 24 or newer, pnpm, and [Codex CLI](https://github.com/openai/codex) (used to drive the model).

```bash
pnpm install
```

To use the `antevoro` command from any directory, symlink `bin/antevoro` into your PATH:

```bash
ln -s "$PWD/bin/antevoro" ~/.local/bin/antevoro
```

## Getting Started

Open Antevoro from Applications, or run `antevoro desktop` from source (the first source launch downloads the desktop runtime, ~100 MB). Then follow the three-step setup in the UI:

1. Enter your model API key. It stays strictly on this machine.
2. Choose workspaces: it only observes and works on repositories inside these directories.
3. Install the background service: starts automatically at login and recovers if it exits unexpectedly.

Then add a goal—such as "Keep this repository's dependencies up to date and tests passing"—or just tell it something directly.

## Desktop App

| View | Purpose |
| --- | --- |
| Inbox | Review prepared changes, findings, and questions; approve, reject, take over, or defer; inspect full diffs; undo landed changes |
| Overview | What it is doing right now, next scheduled wake, today's budget usage, and the past week at a glance |
| Goals | Create and archive goals; inspect and adjust earned trust per action class for each goal |
| Activity | Why each wake happened and what it did, hand reports and verification results, and scheduled wakes |
| Memory | Search stored facts and lessons with sources and edit history |
| Metrics | Wakes per approval, notification delivery, and where budget is spent |
| Settings | Appearance, models, workspaces, API keys, authority ceiling, pace & budget, notifications, allowed hosts & apps, perception, web access, plugins |

From any view you can speak to it (`⌘K`) or trigger the emergency stop.

Theme (light, dark, system), accent color, font size, and font family live in Settings → Appearance and apply immediately.

Common shortcuts: `⌘1–6` switch views, `⌘,` opens Settings; in Inbox, `↑` / `↓` step through items and `⌘↵` runs the primary action and advances to the next item.

## CLI

Everything the desktop app does is also available from the terminal:

```bash
antevoro tell "check for outdated dependencies"   # tell it something and wait for the result
antevoro inbox                                    # view the inbox
antevoro react "1Y 2N"                            # approve item 1, reject item 2
antevoro undo                                     # undo the most recent landing
antevoro status                                   # check current status
antevoro web                                      # inspect web searches and fetched pages
antevoro stop                                     # emergency stop
antevoro resume                                   # lift emergency stop
antevoro doctor                                   # diagnose setup and see how to fix gaps
```

Run `antevoro` without arguments to list all commands.

If you use [SwiftBar](https://swiftbar.app), point its plugin folder to `menubar/` in this repository to see pending inbox counts in the macOS menu bar, react directly, or jump straight into the corresponding desktop view (without opening a terminal).

## Data & Security

- All data lives locally in `~/.antevoro/`: database, memory, configuration, and logs.
- Model API keys are stored in a user-readable-only file and passed solely to the model engine; dispatched worker processes cannot access them.
- Worker processes run inside a sandbox: they cannot read your SSH keys or credentials, can only modify their own isolated copy or a system temp directory, and cannot write to your home directory (except when you enable "Unrestricted User Tasks" for tasks you explicitly request).
- Every decision and tool call is logged and inspectable under Activity.
- Screen reading is limited to the window categories you explicitly enable in Settings → Perception; excluded apps such as password managers are never read, and captured text is scrubbed for secret-like strings first.
- Document reading stays strictly inside your workspaces: paths outside workspaces as well as credential and key files are never read, and extracted text is likewise scrubbed. Overly broad paths such as your entire home directory cannot be added as a workspace.
- When web access is enabled, search queries and URLs leave this machine: search uses the model provider's built-in search, and web pages are fetched directly from your Mac—read-only, without any of your browser sessions, and never connecting to localhost or private networks. Every request is logged (Settings → Web, or `antevoro web`), and web access can be disabled entirely or restricted with a domain blocklist.

## License

[MIT](./LICENSE)
