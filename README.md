<div align="center">
  <img src="resources/icon.png" alt="CyberSlots" width="80" height="80" />
  <h1>CyberSlots</h1>
  <p><strong>One desktop &amp; mobile workbench for all your AI coding agents — race models, dispatch cross-engine subagents, and ship from anywhere.</strong></p>

  <p>
    <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4a5568?style=flat-square" alt="Platform" />
    <img src="https://img.shields.io/badge/Mobile-PWA%20Full%20Client-d97706?style=flat-square" alt="Mobile PWA" />
    <img src="https://img.shields.io/badge/Engines-8%20Local%20CLIs-2563eb?style=flat-square" alt="8 Local CLIs" />
    <img src="https://img.shields.io/badge/License-MIT-16a34a?style=flat-square" alt="MIT License" />
    <a href="https://linux.do" alt="LINUX DO"><img src="https://img.shields.io/badge/Community-LINUX%20DO-FFB003?style=flat-square" alt="LINUX DO" /></a>
  </p>

  </div>
  <video src="https://github.com/user-attachments/assets/7b336168-f53a-43ef-ae71-034a83e7e4e8" controls></video>
  <div align="center">
    <img src="docs/images/desktop-en-new-session.png" alt="CyberSlots 8-engine launcher and worktree isolation" width="100%" />
</div>

---

## Why CyberSlots

A single AI Agent has blind spots, hits rate limits, and gets trapped defending its first draft — leaving you to catch bugs and babysit rework.

**CyberSlots orchestrates the 8 local AI Agents you already use into one engineering team.** Make rivals challenge each other's plans through blind cross-rebuttal, delegate specialized subtasks in parallel via MCP, switch Agents mid-chat with full context, and enforce one iron rule: **the Agent that writes code never audits its own work** — all controllable from desktop or your phone.

<p align="center">
  <img src="docs/images/explainer-01-why-en.png" alt="Why Multi-Agent: Single-Agent Rework Loop vs 8-Agent Orchestration" width="100%" />
</p>
<p align="center">
  <img src="docs/images/explainer-02-race-en.png" alt="Adversarial Racing: 3-Way Blind Drafts, Cross-Rebuttal, Judge Synthesis, Worktree Build &amp; Blind Audit" width="100%" />
</p>
<p align="center">
  <img src="docs/images/explainer-03-collab-en.png" alt="Cross-Agent Delegation via MCP and Lossless Mid-Chat Switching" width="100%" />
</p>
<p align="center">
  <img src="docs/images/explainer-04-loop-en.png" alt="One-Man-Army Dev Loop: Console, Dev Browser with Shadow Git, and Full Mobile PWA" width="100%" />
</p>

---

## Highlights

- **8 Engines, Direct Local CLI** — Supports **Claude Code, Codex, Kimi Code, opencode, Oh My Pi (omp), Pi, DeepSeek Harness (DSH), and Antigravity (agy)**. Zero proxies — reuses your local CLI configs and auth, switches engines mid-chat with automatic context handover, and unifies MCP / Skill projection and CLI updates.
- **Cross-Engine Subagents (XAgent) & Native Orchestration** — Any engine can spawn any other engine as a subagent via built-in MCP (live task cards, permission forwarding, worktree isolation, auto-return). Deep native UI for **Claude Workflows & Agent Teams**, **Kimi Tower + Inbox**, and **Antigravity Swarm Live Board** & **multi-account auto-failover**.
- **Multi-Model Race** — Pit 2–3 models (even across different engines) against each other: read-only blind planning → cross-rebuttal → judge synthesis with design traceability → build → independent audit with automatic fix loops and stage-by-stage cost breakdown.
- **Full Mobile PWA Client** — Scan a QR code to run the entire desktop workbench from your phone (auto-switching LAN direct + self-hostable relay): launch sessions & Races, **live Steer mid-run**, approve tools with AI risk explanation, review diffs, edit code, merge worktrees, monitor PC load, and remotely view/control your desktop or browser.
- **Dev Browser & Cross-Platform Computer Use** — Built-in frontend browser with action recording, inline region annotation, Console/Network capture straight to chat, and DevTools / Playwright MCP tools (CWV trace, WCAG/SEO audit, visual diff, route mocking). Computer Use on **Windows, macOS & Linux** uses accessibility-tree targeting + pixel-diff verification for faster, lower-token automation.
- **Shadow Git & Worktree Isolation** — Out-of-repo Shadow Git snapshots every turn with zero `.git` pollution for one-click turn rollback (code, chat & prompt draft). Session-level Git Worktrees isolate parallel edits and merge cleanly back to your branch.
- **IDE Workspace & Power Tools** — Built-in CodeMirror 6 editor, 3-mode Diff viewer, live HTML & auto-repaired Mermaid preview, **Mission Control** (with 1-click resume for interrupted tasks), Sidechat branching, queued prompts, visual Cron automations, **SlotBot** desktop companion, and exact token / cache / `tok/s` / cost analytics (`$` / `¥`).

## Screenshots

### Desktop

<p align="center">
  <img src="docs/images/desktop-switch-engine.png" alt="Switch Engines Mid-Chat" width="720" /><br />
  <sub><strong>Mid-Chat Engine Switching</strong> — Switch or fork across all 8 engines (with DeepSeek Harness presets) while keeping full context</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-xagent.png" alt="Cross-Engine Subagents (XAgent)" width="780" /><br />
  <sub><strong>Cross-Engine Subagents (XAgent)</strong> — Dispatch other engines in parallel via MCP (e.g. Oh My Pi running DSH &amp; Antigravity background XAgents)</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-en-race-plans.png" alt="Multi-Model Race Parallel Planning" /><br />
  <sub><strong>Multi-Model Race — Parallel Planning</strong> — Antigravity, opencode &amp; DeepSeek Harness architect plans independently before cross-rebuttal</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-en-race-complete.png" alt="Race Independent Audit and Cost Stats" /><br />
  <sub><strong>Multi-Model Race — Audit &amp; Cost Breakdown</strong> — Independent verification, delivered build &amp; per-stage token ledger</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-browser-annotate.png" alt="Dev Browser and Inline Annotation" /><br />
  <sub><strong>Dev Browser — Direct to Agent</strong> — Region page annotation &amp; Network request capture piped straight into chat</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-en-changes.png" alt="Shadow Git and Diff Viewer" /><br />
  <sub><strong>Shadow Git &amp; Diff Viewer</strong> — Side-by-side diff, multi-session change attribution &amp; one-click revert</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-en-editor.png" alt="Built-in Code Editor" /><br />
  <sub><strong>Built-in Code Editor</strong> — Brand-icon file tree &amp; CodeMirror 6 with Git gutter</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-en-sidechat.png" alt="Workspace and Sidechat" /><br />
  <sub><strong>Workspace &amp; Sidechat</strong> — Main session with isolated branch chat</sub>
</p>

### Mobile PWA

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/mobile-en-chat.png" alt="Mobile Live Session" width="360" /><br />
      <sub><strong>Live Session</strong></sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/mobile-xagent.png" alt="Cross-Engine Subagents (XAgent)" width="360" /><br />
      <sub><strong>Cross-Engine Subagents (XAgent)</strong></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/mobile-xagent-picker.png" alt="Cross-Engine Subagent Picker" width="360" /><br />
      <sub><strong>XAgent Engine &amp; Model Picker</strong></sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/mobile-en-new-chat.png" alt="8-Engine and Worktree Launcher" width="360" /><br />
      <sub><strong>8-Engine &amp; Worktree Launcher</strong></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/mobile-en-race-launch.png" alt="Launch Multi-Model Race on Mobile" width="360" /><br />
      <sub><strong>Launch Race</strong></sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/mobile-en-race-rebuttal.png" alt="Race Cross-Rebuttal on Mobile" width="360" /><br />
      <sub><strong>Race Cross-Rebuttal</strong></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/mobile-en-race-complete.png" alt="Race Audit Passed on Mobile" width="360" /><br />
      <sub><strong>Audit &amp; Artifacts</strong></sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/mobile-en-worktree.png" alt="Worktree Merge on Mobile" width="360" /><br />
      <sub><strong>Worktree Merge</strong></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/mobile-en-pc-monitor.png" alt="Remote PC Load Monitor" width="360" /><br />
      <sub><strong>PC Load Monitor</strong></sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/mobile-en-usage.png" alt="Usage and Cost on Mobile" width="360" /><br />
      <sub><strong>Usage &amp; Cost</strong></sub>
    </td>
  </tr>
</table>

<details>
  <summary><strong>More screenshots</strong> (Cross-Rebuttal, Browser Network &amp; Recording, Engine Manager, Subagent Routing, SlotBot, Automations &amp; Mobile)</summary>
  <br />
  <p align="center">
    <img src="docs/images/desktop-en-race-rebuttal.png" alt="Multi-Model Race Cross-Rebuttal" /><br />
    <sub><strong>Multi-Model Race — Cross-Rebuttal</strong> — Racers critique and adopt peers' strongest ideas</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-en-browser-network.png" alt="Browser Network Request Inspector" width="720" /><br />
    <sub><strong>Browser Network Capture</strong> — Inspect headers/payloads and send selected requests straight to the agent</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-browser-recording.png" alt="Browser Action Recording" /><br />
    <sub><strong>Browser Action Recording</strong> — Multi-step capture with screenshots sent to agent</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-en-engines.png" alt="Engine Manager and Compatibility Diagnostics" /><br />
    <sub><strong>Engine Manager</strong> — Version updates, ordering &amp; protocol compatibility diagnostics</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-en-subagent-models.png" alt="Per-Role Subagent Model Configuration" width="780" /><br />
    <sub><strong>Subagent Model Routing</strong> — Configure default models &amp; effort per subagent role</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-en-automations.png" alt="Visual Automations" /><br />
    <sub><strong>Visual Automations</strong> — Multi-chat scheduled &amp; manual workflows</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-slotbot.png" alt="SlotBot Desktop Companion" width="420" /><br />
    <sub><strong>SlotBot Companion</strong> — Floating pet &amp; task-done notifications</sub>
  </p>
  <p align="center">
    <img src="docs/images/mobile-switch-engine.png" alt="Switch Engine Sheet on Mobile" width="480" /><br />
    <sub><strong>Mobile Engine Fork Sheet</strong> — Switch across 8 engines mid-chat without losing context</sub>
  </p>
  <table>
    <tr>
      <td align="center" width="50%">
        <img src="docs/images/mobile-en-race-stats.png" alt="Post-Race Stats on Mobile" width="360" /><br />
        <sub><strong>Mobile Race Breakdown</strong></sub>
      </td>
      <td align="center" width="50%">
        <img src="docs/images/mobile-en-settings.png" alt="Engine and Subagent Settings" width="360" /><br />
        <sub><strong>Engine &amp; Subagent Config</strong></sub>
      </td>
    </tr>
    <tr>
      <td align="center" width="50%">
        <img src="docs/images/mobile-en-automations.png" alt="Mobile Automations" width="360" /><br />
        <sub><strong>Mobile Automations</strong></sub>
      </td>
      <td align="center" width="50%">
        <img src="docs/images/mobile-diff.png" alt="Mobile File Diff" width="360" /><br />
        <sub><strong>Mobile File Diff</strong></sub>
      </td>
    </tr>
  </table>
</details>

## Quick Start

**Prerequisites**: Node.js `>= 22.19` (or `>= 24`) and at least one supported CLI installed locally (`claude` / `codex` / `kimi` / `opencode` / `omp` / `pi` / `dsh` / `agy`, auto-detected on launch).

```bash
# Install dependencies and start in dev mode (HMR)
npm install
npm run dev

# Start in frozen mode (HMR disabled)
npm run dev:frozen

# Build distributable packages
npm run dist                    # Windows (NSIS installer + Portable zip)
npm run dist:mac                # macOS (dmg + zip, arm64 & x64)
node scripts/dist.mjs --linux   # Linux (AppImage + deb + tar.gz)
```

> **Mobile Remote**: Open **Settings → Remote** on desktop and scan the QR code from your phone. Connects directly over LAN; for cross-network access, self-host the lightweight relay in [`resources/relay-server/`](resources/relay-server/).

## Development Docs

```bash
npm run build               # Build (runs typecheck first)
npm run typecheck           # Full typecheck
npx vitest run <file...>    # Targeted unit tests
npm run test:full           # Full test suite (CI/release; avoid routine local runs)
npm run scope:check         # Change-scope boundary check
```

- Changelog: [CHANGELOG.md](CHANGELOG.md)
- Contributing guide: [CONTRIBUTING.md](CONTRIBUTING.md)
- Architecture & modules: [docs/agents/architecture.md](docs/agents/architecture.md)
- Agent subsystem guides: [docs/agents/INDEX.md](docs/agents/INDEX.md)
- Logging spec: [docs/logging.md](docs/logging.md)
- Repo conventions: [AGENTS.md](AGENTS.md)

## Project Structure

- `src/main/` — Electron main process: sessions and messages, engine adapters, remote relay, browser and computer control, storage
- `src/preload/` — Preload scripts and IPC bridge
- `src/renderer/src/` — Desktop UI (React + Tailwind CSS + zustand)
- `src/shared/` — Types and pure logic shared by desktop and mobile
- `mobile/` — Mobile PWA client
- `resources/` — App icons, desktop sidecars, and self-hosted relay server
- `scripts/` — Development, build, packaging, and quality-gate scripts
- `test/` — Automated tests
- `docs/` — Architecture, conventions, and feature documentation

## Troubleshooting

- **No engine detected** — Confirm at least one supported CLI is installed, authenticated, and on your `PATH` (`claude`, `codex`, `kimi`, `opencode`, `omp`, `pi`, `dsh`, or `agy`).
- **Build or startup fails** — Use Node.js `>= 22.19` (or `>= 24`), reinstall dependencies with `npm ci` and `npm ci --prefix mobile`, then run `npm run typecheck` to surface the error.
- **Need diagnostics** — App logs are written to `userData/logs/` (`main-*.jsonl`, `renderer-*.jsonl`). Redact secrets and private paths before sharing; see [docs/logging.md](docs/logging.md).
- **Mobile remote cannot connect** — In desktop **Settings → Remote**, confirm remote is enabled and the phone and desktop share a LAN; for cross-network access, self-host the relay in [`resources/relay-server/`](resources/relay-server/).

## Configuration

Runtime configuration is managed in the in-app **Settings** and persisted to Electron `userData/settings.json`; logs are written to `userData/logs/`. CyberSlots reuses each local engine CLI's configuration and authentication and does not store secrets in the repository.

## License

[MIT](LICENSE)
