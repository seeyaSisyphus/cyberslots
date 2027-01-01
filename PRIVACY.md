# Privacy Policy

_Last updated: 2027-01-01_

CyberSlots is an open-source (MIT) desktop and mobile workbench for locally installed AI coding agents. It is built to be local-first: **CyberSlots does not operate a hosted cloud backend, does not collect telemetry or analytics, and does not proxy your API keys or model traffic.**

This policy describes how CyberSlots handles data on your device and when you connect it to third-party tools or your own mobile device.

## 1. Data Stored Locally

All CyberSlots application state is stored locally on your machine under the OS application data directory (`userData`):

- **Configuration and workspace state**: application settings, engine/model preferences, paired mobile device metadata, and session indexes.
- **Session history and usage ledger**: conversation history, diffs, race artifacts, and local token/cost accounting records.
- **Out-of-repo Shadow Git snapshots**: lightweight rollback snapshots stored outside your repository's `.git` directory.
- **Application logs**: diagnostic JSONL logs under `userData/logs/` (rotated daily and retained for 14 days). Logs contain operational summaries only (lifecycle events, IDs, counts, timings, exit codes, and error summaries) with sensitive field names redacted. Prompts, message streams, screenshots, page DOM, page content, and typed browser input are **not** written to CyberSlots logs.

## 2. Third-Party Local CLI Agents

CyberSlots connects directly to locally installed coding agent CLIs (such as Claude Code, Codex, Kimi Code, opencode, Oh My Pi, Pi, DeepSeek Harness, and Antigravity) using the credentials and configuration you already have on your machine.

- CyberSlots does not upload or store your provider API keys on any CyberSlots server.
- Prompts, code snippets, files, and tool outputs you send to an agent CLI are transmitted directly by that CLI to its configured provider and are governed by that provider's own privacy policy and terms.

## 3. Built-in Browser and Computer Use

CyberSlots includes an optional built-in browser and desktop automation tools.

- When you use these features, CyberSlots accesses only the pages, network requests, console logs, or desktop actions needed for the task and subject to your approval settings.
- Selected content (for example, network requests, console entries, or annotated regions you choose to send to an agent) is forwarded **only** to the active local agent session you selected.
- Browser/computer service logs record action summaries (action type, target selector/coordinates, duration, and success/failure) — never screenshots, DOM contents, page text, or typed input values.

## 4. Mobile Remote Control and Relay

If you pair the mobile PWA client with your desktop app:

- **LAN mode**: data (session views, diffs, approvals, and messages) moves directly between your desktop and mobile device on your local network.
- **Relay mode**: if you choose to configure a remote relay (including a self-hosted relay), data is forwarded through that relay solely to synchronize your paired desktop and mobile sessions. CyberSlots does not operate a mandatory central relay for storing your conversations.

## 5. Data Control and Deletion

Because CyberSlots stores data locally, you control it directly:

- You can delete individual sessions, clear logs, or remove Shadow Git snapshots from the app or directly from the `userData` directory.
- You can revoke paired mobile devices at any time from desktop settings.
- Uninstalling CyberSlots stops all local processing; removing the `userData` directory permanently deletes remaining local data.

## 6. Changes to This Policy

Updates to this policy will be published at this URL in the [seeyaSisyphus/cyberslots](https://github.com/seeyaSisyphus/cyberslots) repository:

`https://github.com/seeyaSisyphus/cyberslots/blob/main/PRIVACY.md`

## 7. Contact

- General questions: [GitHub Issues](https://github.com/seeyaSisyphus/cyberslots/issues)
- Security vulnerabilities: see [SECURITY.md](https://github.com/seeyaSisyphus/cyberslots/blob/main/SECURITY.md)
