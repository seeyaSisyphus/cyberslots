# Security Policy

## Supported versions

Security fixes are applied to the latest published release. At the time of writing that is the `1.1.x` line. Older releases may not receive backports.

## Reporting a vulnerability

**Do not open a public issue for a security problem.**

Use GitHub's private vulnerability reporting:

1. Go to <https://github.com/seeyaSisyphus/cyberslots/security/advisories/new>.
2. Include:
   - affected version (e.g. `1.1.2`)
   - operating system and install type
   - engine(s) involved, if relevant
   - reproduction steps or a minimal proof of concept
   - impact assessment
   - logs or screenshots, with secrets and private paths redacted

If the private advisory flow is unavailable, contact the maintainer through GitHub (`@seeyaSisyphus`) and ask for a private channel. Please do not include exploit details in a public message.

## What to expect

- Acknowledgement: best effort within 72 hours.
- Triage and severity assessment: best effort within 7 days.
- Fix and disclosure: coordinated with the reporter; a GitHub Security Advisory will be published when a fix is available.
- This is a volunteer project; there is no bug bounty program.

## Scope

In scope:

- CyberSlots application code (`src/main`, `src/renderer`, `mobile`, `src/shared`)
- the remote relay and cross-device RPC surface
- release workflows and build/release configuration in this repository

Out of scope:

- vulnerabilities in third-party engine CLIs (Claude Code, Codex, Kimi Code, opencode, Oh My Pi, Pi, DeepSeek Harness, Antigravity) — report those upstream
- issues that require an already-compromised machine or a malicious local administrator
- social engineering, spam, or physical attacks

## Safe harbor

We will not pursue legal action against researchers who:

- act in good faith and avoid privacy violations, data destruction, or service disruption
- report through the private channel above
- give us reasonable time to fix the issue before public disclosure
