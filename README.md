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
  </p>

  <img src="docs/images/desktop-new-session.png" alt="CyberSlots 8-engine launcher and worktree isolation" width="100%" />
</div>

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

### Desktop (Light & Dark)

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/desktop-race-plans.png" alt="Multi-Model Race in Dark Mode" /><br />
      <sub><strong>Multi-Model Race (Dark)</strong> — 3 engines side-by-side planning &amp; cross-rebuttal</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/desktop-browser-annotate.png" alt="Dev Browser and Inline Annotation" /><br />
      <sub><strong>Dev Browser (Dark)</strong> — Region page annotation &amp; Network capture to chat</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/desktop-mission-control.png" alt="Mission Control" /><br />
      <sub><strong>Mission Control</strong> — Parallel tasks across engines</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/desktop-workspace.png" alt="Chat and Sidechat Workspace" /><br />
      <sub><strong>Workspace &amp; Sidechat</strong> — Live steps, questions &amp; branch chat</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/desktop-editor.png" alt="Built-in Code Editor" /><br />
      <sub><strong>Code Editor</strong> — File tree &amp; CodeMirror 6 with Git gutter</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/desktop-changes.png" alt="Session Changes" /><br />
      <sub><strong>Shadow Git Changes</strong> — Uncommitted, committed &amp; rollback</sub>
    </td>
  </tr>
</table>

### Mobile PWA

<table>
  <tr>
    <td align="center" width="25%">
      <img src="docs/images/mobile-home.png" alt="Mobile Home" /><br />
      <sub><strong>Live Sessions</strong></sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/images/mobile-xagent.png" alt="Cross-Engine Subagents" /><br />
      <sub><strong>Cross-Engine Subagents</strong></sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/images/mobile-race-launch.png" alt="Launch Multi-Model Race on Mobile" /><br />
      <sub><strong>Launch Race</strong></sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/images/mobile-race-rebuttal.png" alt="Live Race Cross-Rebuttal on Mobile" /><br />
      <sub><strong>Race Cross-Rebuttal</strong></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="25%">
      <img src="docs/images/mobile-live-steer.png" alt="Live Steer Mid-Run on Mobile" /><br />
      <sub><strong>Live Steer Mid-Run</strong></sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/images/mobile-diff.png" alt="Mobile Diff Viewer" /><br />
      <sub><strong>Mobile Diff Viewer</strong></sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/images/mobile-worktree.png" alt="Worktree Merge" /><br />
      <sub><strong>Worktree Merge</strong></sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/images/mobile-usage.png" alt="Usage and Cost" /><br />
      <sub><strong>Usage &amp; Cost</strong></sub>
    </td>
  </tr>
</table>

<details>
  <summary><strong>More screenshots</strong> (Race Audit &amp; Stats, Interrupted Resume, Browser Recording, Automations, Swarm, Mobile Editor &amp; PC Monitor)</summary>
  <br />
  <table>
    <tr>
      <td align="center" width="50%">
        <img src="docs/images/desktop-race-audit.png" alt="Race Audit and Post-Race Cost Stats" /><br />
        <sub><strong>Race Audit &amp; Cost Stats (Dark)</strong> — Independent audit &amp; stage breakdown</sub>
      </td>
      <td align="center" width="50%">
        <img src="docs/images/desktop-dark-resume.png" alt="1-Click Resume for Interrupted Tasks" /><br />
        <sub><strong>1-Click Resume (Dark)</strong> — Recover interrupted tasks &amp; races</sub>
      </td>
    </tr>
    <tr>
      <td align="center" width="50%">
        <img src="docs/images/desktop-browser-recording.png" alt="Browser Action Recording" /><br />
        <sub><strong>Browser Action Recording</strong> — Multi-step capture sent to agent</sub>
      </td>
      <td align="center" width="50%">
        <img src="docs/images/desktop-automations.png" alt="Visual Automations" /><br />
        <sub><strong>Visual Automations</strong> — Multi-chat scheduled &amp; manual workflows</sub>
      </td>
    </tr>
  </table>
  <table>
    <tr>
      <td align="center" width="25%">
        <img src="docs/images/mobile-swarm.png" alt="Swarm Live Board" /><br />
        <sub><strong>Swarm Live Board</strong></sub>
      </td>
      <td align="center" width="25%">
        <img src="docs/images/mobile-race-audit.png" alt="Race Audit and Artifacts" /><br />
        <sub><strong>Race Audit &amp; Artifacts</strong></sub>
      </td>
      <td align="center" width="25%">
        <img src="docs/images/mobile-race-roles.png" alt="Hot-Swap Race Roles" /><br />
        <sub><strong>Hot-Swap Race Roles</strong></sub>
      </td>
      <td align="center" width="25%">
        <img src="docs/images/mobile-thinking.png" alt="Model and Thinking Effort" /><br />
        <sub><strong>Model &amp; Thinking Effort</strong></sub>
      </td>
    </tr>
    <tr>
      <td align="center" width="25%">
        <img src="docs/images/mobile-editor.png" alt="Mobile Code Editor" /><br />
        <sub><strong>Mobile Code Editor</strong></sub>
      </td>
      <td align="center" width="25%">
        <img src="docs/images/mobile-changes.png" alt="Session Changes on Mobile" /><br />
        <sub><strong>Session Changes</strong></sub>
      </td>
      <td align="center" width="25%">
        <img src="docs/images/mobile-pc-monitor.png" alt="Remote PC Load Monitor" /><br />
        <sub><strong>PC Load Monitor</strong></sub>
      </td>
      <td align="center" width="25%">
        <img src="docs/images/mobile-race.png" alt="Race Defaults Config" /><br />
        <sub><strong>Race Defaults</strong></sub>
      </td>
    </tr>
  </table>
</details>

## Quick Start

**Prerequisites**: Node.js `>= 22.19` (or `>= 24`) and at least one supported CLI installed locally (`claude` / `codex` / `kimi` / `opencode` / `omp` / `pi` / `dsh` / `agy`, auto-detected on launch).

```bash
# Install dependencies and start in dev mode
npm install
npm run dev

# Build distributable packages
npm run dist                    # Windows (NSIS installer + Portable zip)
npm run dist:mac                # macOS (dmg + zip, arm64 & x64)
node scripts/dist.mjs --linux   # Linux (AppImage + deb + tar.gz)
```

> **Mobile Remote**: Open **Settings → Remote** on desktop and scan the QR code from your phone. Connects directly over LAN; for cross-network access, self-host the lightweight relay in [`resources/relay-server/`](resources/relay-server/).

## License

[MIT](LICENSE)
