# Contributing to CyberSlots

Thanks for your interest in CyberSlots. This project is a multi-engine desktop client for local AI coding CLIs, so contributions are most useful when they are focused, reproducible, and tested against a real engine or a clear fake.

## Before you start

- Search existing [issues](https://github.com/seeyaSisyphus/cyberslots/issues) and [discussions](https://github.com/seeyaSisyphus/cyberslots/discussions) first.
- For a large change, open an issue or discussion before writing code. Small fixes can go straight to a PR.
- Never paste API keys, tokens, private paths, or customer data into issues, PRs, or logs. Redact before posting.

## Development setup

Requirements: Node.js 24+, npm, and at least one supported local CLI if you want to exercise a real engine.

```bash
npm ci
npm ci --prefix mobile
npm run dev
```

Useful commands:

```bash
npm run typecheck        # node + web + mobile + tests + static guards
npm run scope:check      # changed-files boundary check (see AGENTS.md)
npx vitest run <file>    # targeted tests
npm run test:full        # full suite; normally CI/release only (see contract 417)
```

Please run `npm run typecheck` and the tests that cover your change before opening a PR. The full suite runs in CI; you do not need to run `test:full` locally for every change.

## Scope

Keep a PR to one logical change. Do not include unrelated formatting, renames, or refactors. If you spot an unrelated bug, report it separately instead of fixing it in the same PR.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/):

```text
feat(engine): ...
fix(ui): ...
docs(process): ...
test(conformance): ...
chore(release): ...
```

Bug fixes and behavior changes also use repository trailers. The commit-msg hook validates them:

```text
Defect-Class: wire-shape | semantic-misread | stateful-turn | stateful-usage |
              stateful-bg | stateful-compaction | stateful-question |
              stateful-steer | capability-catalog | platform-install |
              refactor-collateral | perf | ui | other
Found-By: user | ci | replay | model-test | flight-recorder | perf-log | review | manual
Behavior-Change: <one line, only when user-visible behavior changes>
```

If the hook rejects a message, read the error and adjust the trailers; do not bypass the hook.

## Code expectations

- TypeScript is strict. Avoid `as any`, `as never`, `@ts-ignore`, and unnecessary `as unknown as`; the repository has a private-bypass guard for these patterns.
- React hooks must be called unconditionally at the top level of components and custom hooks.
- Main-process code logs through `src/main/log/logger.ts`; renderer code uses `rlog`. Do not add raw `console.*` for product behavior.
- Do not commit generated artifacts, local settings, logs, or credentials.

## Pull requests

- Fork the repository and create a branch from `main`.
- Fill in the PR template, including the linked issue (if any), tests run, and screenshots for UI changes.
- CI must pass (`all checks passed`). The `main` branch is protected against force pushes and deletions and requires linear history.
- A maintainer will review. Please keep discussions on the PR focused.

## Security

Do not report security vulnerabilities in public issues. See [SECURITY.md](SECURITY.md).

## License

By contributing, you agree that your contributions are licensed under the repository's [MIT License](LICENSE).
