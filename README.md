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
    <img src="https://img.shields.io/badge/brain-Codex%20CLI-10A37F" alt="Codex CLI">
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="License"></a>
  </p>
</div>

# Antevoro

A resident proactive assistant for macOS. It watches your projects and your machine, prepares useful work ahead of time, and puts it in an inbox—nothing lands until you approve, and what lands can be undone.

You don't write prompts for it, and you don't babysit it. It stays quietly in the background and surfaces when there is a decision worth your attention.

## What it does

- **Prepares work ahead**: repository changes, scheduled times, or a word from you wake it up to think. It sends sandboxed "hands" into isolated copies to edit code, run tests, or research; script-only jobs run in a temp directory, and generated files move into place only after you approve. Your working tree is never touched.
- **Waits for your nod**: prepared changes, findings, and questions go into the inbox. Merging, pushing, sending, and other real-world effects wait for your approval; irreversible actions need separate confirmation, after a review by an adversary model.
- **Asks instead of guessing**: when several approaches are viable it lays out 2–4 labeled options with trade-offs and flags a recommendation; your pick and note come back into its next wake.
- **Sees your machine**: it samples the frontmost app and browser page, emits app/browser signals, and keeps an app/site timeline. On proactive wakes it reads the page you are on; on demand it can list running apps, windows, and every browser tab, and read on-screen text from the window categories you enable. Excluded apps such as password managers are never read, and reading categories are off by default.
- **Pluggable perception**: Lark/Feishu (calendar, meetings, mentions) and Gmail (read, draft, send) ship as plugins; more sources plug in under `~/.antevoro/plugins/<name>/`, each with its own settings tab.
- **Memory with sources**: facts about you and your projects, each tied to its evidence and inspectable anytime. Consolidation checks notes against the original records, and pages that drift are re-verified.
- **Looks things up and reads your documents**: web search and fetch (with sources) for anything newer than the model's knowledge; reads spreadsheets, documents, slides, and PDFs inside your workspaces and points out issues.
- **Cruises on its own**: it checks in while you are away, wakes after idle stretches, on direct @mentions, or before a meeting—without stealing focus. Findings wait for a natural break and arrive as one summary of everything unseen.
- **You set the guardrails**: wake pace, daily budget, workspaces, execution scope, a three-mode permission system (Auto / Open / Bypass), and an emergency stop.
- **English & Simplified Chinese**: defaults to English across the desktop app, CLI, menubar, notifications, and assistant charters, with instant language switching in Settings.

## Install

Download `Antevoro-0.0.1-arm64.dmg` from [Releases](https://github.com/Caldalis/antevoro/releases/latest), open it, and drag Antevoro into Applications. On first launch, right-click the app and choose Open — builds are ad-hoc signed until they are notarized. The app bundles its own runtime, the Codex CLI, and a precompiled perception helper, so nothing else needs to be installed.

From source (macOS, Node.js 24+, pnpm, and [Codex CLI](https://github.com/openai/codex)):

```bash
pnpm install
```

To use `antevoro` from any directory, symlink `bin/antevoro` into your PATH.

## Getting started

Open Antevoro and follow the three setup steps: enter your model API key (it stays on this machine), choose the workspaces it may observe and work in, and install the background service. Then add a goal—or just tell it something.

## Desktop & CLI

The desktop app has six views—Inbox, Overview, Goals, Activity, Memory, and Metrics—plus Settings; `⌘K` talks to it from any view, `⌘1–6` switches views. Everything is scriptable:

```bash
antevoro tell "check for outdated dependencies"   # tell it something and wait for the result
antevoro inbox                                    # review what it prepared
antevoro react "1Y 2N"                            # approve item 1, reject item 2
antevoro status                                   # current status
```

Run `antevoro` with no arguments to list all commands.

## Data & security

- Everything lives in `~/.antevoro/` on this machine: database, memory, configuration, logs.
- Model API keys are readable only by you and never reach dispatched workers.
- Workers run sandboxed: no SSH keys or credentials, no writes outside their isolated copy or a temp directory. Unrestricted user tasks are the deliberate exception, and only for tasks you explicitly request.
- Screen and document reading is limited to what you enable and stays inside your workspaces; excluded apps are never read, and extracted text is scrubbed for secret-like strings.
- Web searches and fetches are logged, can be disabled entirely, and support a domain blocklist.

## License

[MIT](./LICENSE)
