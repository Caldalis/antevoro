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
    <a href="https://github.com/Caldalis/antevoro/releases/latest"><img src="https://img.shields.io/github/v/release/Caldalis/antevoro?style=flat&logo=github&label=release&color=2563EB" alt="Release"></a>
    <img src="https://img.shields.io/badge/macOS-Apple%20Silicon-000000?logo=apple&logoColor=white" alt="macOS Apple Silicon">
    <a href="https://github.com/Caldalis/antevoro/stargazers"><img src="https://img.shields.io/github/stars/Caldalis/antevoro?style=flat&logo=github&color=D97706" alt="Stars"></a>
    <a href="https://github.com/Caldalis/antevoro/issues"><img src="https://img.shields.io/github/issues/Caldalis/antevoro?style=flat&logo=github&color=6366F1" alt="Issues"></a>
    <a href="https://github.com/Caldalis/antevoro/pulls"><img src="https://img.shields.io/badge/PRs-welcome-0D9488" alt="PRs Welcome"></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-16A34A" alt="License"></a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/node-24%2B-339933?logo=nodedotjs&logoColor=white" alt="Node.js 24+">
    <img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white" alt="TypeScript">
    <img src="https://img.shields.io/badge/Electron-47848F?logo=electron&logoColor=white" alt="Electron">
    <img src="https://img.shields.io/badge/SQLite-local--first-003B57?logo=sqlite&logoColor=white" alt="SQLite">
    <a href="https://github.com/openai/codex"><img src="https://img.shields.io/badge/brain-Codex%20CLI-10A37F" alt="Codex CLI"></a>
    <img src="https://img.shields.io/badge/i18n-EN%20%C2%B7%20%E4%B8%AD%E6%96%87-64748B" alt="EN / 中文">
  </p>
</div>

# Antevoro

A resident proactive assistant for macOS. It observes your projects and local context, prepares actionable work in the background, and queues results in an inbox—nothing takes effect without your approval, and applied changes remain reversible.

No prompt engineering, no constant supervision. It runs quietly in the background and surfaces only when a decision genuinely warrants your attention.

## Capabilities

- **Proactive background preparation**: triggered by repository changes, scheduled wakes, or direct instructions, it dispatches sandboxed workers into isolated copies to edit code, run tests, or conduct research. Script-only tasks execute in a temporary directory, and generated artifacts move into place only upon approval—leaving your working tree untouched.
- **Approval & adversarial review**: prepared diffs, findings, and open questions are routed to the inbox. Operations with external side effects—such as merging, pushing, or sending messages—require your sign-off; irreversible actions undergo an independent adversarial model review followed by explicit confirmation.
- **Structured decision options**: when multiple approaches are viable, it presents 2–4 labeled options with clear trade-offs and a highlighted recommendation instead of guessing. Your selection and notes feed directly into its next wake.
- **Local context perception**: periodically samples the frontmost application and active browser page to emit app/site signals and maintain an activity timeline. During proactive wakes, it reads context from your current page; on demand, it can list running apps, windows, and open browser tabs, and extract on-screen text strictly from window categories you enable. Excluded apps (such as password managers) are never read, and all screen-reading categories are disabled by default.
- **Extensible perception plugins**: ships with built-in plugins for Lark/Feishu (calendar, meetings, mentions) and Gmail (read, draft, send). Additional messaging or signal sources plug in under `~/.antevoro/plugins/<name>/`, each automatically surfacing its own configuration tab in Settings.
- **Evidence-backed memory**: retains facts and proven practices about you and your projects, each linked to its source evidence and inspectable at any time. Periodic consolidation reconciles notes against original records and re-verifies entries prone to drift.
- **Web research & document inspection**: supports cited web search and page fetching during both reasoning and execution for information beyond model knowledge cutoffs; inspects spreadsheets, documents, slide decks, and PDFs inside your workspaces to flag issues.
- **Unobtrusive autonomous pacing**: runs periodic checks and background preparation while you are away, and wakes after idle intervals, on direct @mentions, or ahead of upcoming meetings—never stealing focus or input. Unseen findings wait for a natural break and arrive as a single digest.
- **Configurable guardrails**: fine-grained controls over wake cadence, daily token budget, workspaces, execution scope, and authority ceilings—paired with a three-mode trust system (Auto / Open / Bypass) and an instant emergency stop.
- **English & Simplified Chinese**: defaults to English across the desktop app, CLI, menubar, notifications, and assistant charters, with instant language switching in Settings.
- **Native macOS menu bar, Dock badge & notifications**: built-in status bar icon shows unread count, inbox quick actions, and emergency stop with no third-party menu bar plugins required; background alerts deliver silent or sounded native macOS notification cards (clicking opens the matching item without stealing focus) and keep the Dock badge synced with unread items; press `⌘Q` or use the menu bar / Settings to choose between quitting the interface or completely stopping the background service.
- **Approval-first app updates**: quietly checks GitHub Releases for newer versions and notifies you without downloading automatically; downloads only after you confirm, verifies the DMG against its SHA-256 checksum, and alerts you if the background service needs a restart after upgrading.

## Installation

Download `Antevoro-0.0.10-arm64.dmg` from [Releases](https://github.com/Caldalis/antevoro/releases/latest), mount the disk image, and drag Antevoro into Applications. Builds use a persistent code-signing certificate so macOS Accessibility and Automation permissions survive updates; until Apple notarization is enabled, approve the first launch in **System Settings → Privacy & Security**. The bundle includes its own runtime, the Codex CLI, and a precompiled perception helper, with no additional dependencies required.

To run from source (requires macOS, Node.js 24+, pnpm, and [Codex CLI](https://github.com/openai/codex)):

```bash
pnpm install
```

To invoke `antevoro` from any directory, symlink `bin/antevoro` into a directory on your `PATH`.

## Quick Start

Launch Antevoro and complete the three-step setup: enter your model API key (stored strictly locally), select the workspace directories it may observe and operate within, and install the background service. From there, define a goal or issue a direct instruction.

## Desktop & CLI

The desktop app provides six core views—Inbox, Overview, Goals, Activity, Memory, and Metrics—alongside Settings. Press `⌘K` from any view to issue an instruction, and `⌘1–6` to switch views. Every capability is scriptable via the CLI:

```bash
antevoro tell "check for outdated dependencies"   # issue an instruction and await the result
antevoro inbox                                    # review prepared items awaiting approval
antevoro react "1Y 2N"                            # approve item 1, reject item 2
antevoro status                                   # inspect current daemon status
```

Run `antevoro` with no arguments to display all available commands.

## Data & Security

- **Local-first storage**: all state—including the database, memory, configuration, and logs—resides locally under `~/.antevoro/`.
- **Credential isolation**: model API keys are readable exclusively by your user account and are never exposed to dispatched workers.
- **Sandboxed execution**: workers run in an isolated sandbox with no access to SSH keys or local credentials, and writes are strictly confined to their isolated copy or a temporary directory. "Unrestricted user tasks" is an explicit opt-in exception solely for tasks you initiate directly.
- **Scoped ingestion & redaction**: screen and document reading is strictly bounded to enabled window categories and configured workspaces; excluded apps are never read, and extracted text is scrubbed for secret-like strings.
- **Auditable web access**: all web searches and page fetches are logged, can be disabled globally, and support a domain blocklist.

## License

[MIT](./LICENSE)
