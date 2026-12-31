# Changelog

All notable changes to CyberSlots are documented in this file.
Full commit logs and downloadable installers are published on [GitHub Releases](https://github.com/seeyaSisyphus/cyberslots/releases).

## [1.4.0] - 2026-12-31

### New in this release

- **Bring your own agent — Custom ACP engines** — drive **any agent that speaks ACP**, so engines without a shipped adapter are no longer a dead end. Point the app at a local CLI or a Node-based entry point and CyberSlots discovers the executable, resolves its runtime, reads its available models and thinking levels, honors a per-engine isolated worktree, and reports real token usage back into the ledger. Presets ship with official brand glyphs and icon styles, the settings page surfaces discovery and launch errors inline, and a bundled Meta Muse Code preset shows the full flow end to end.
- **A hardened built-in browser you can actually trust with secrets** — the browser tool stack gained a complete sensitive-data taint layer: credentials, tokens, and typed secrets are tracked from the moment they are born across clipboard, permissions, downloads, password fields, and partitions, and cross-site frames are guarded so an embedded page can never quietly scoop up what belongs to another origin. Observation and interaction primitives matured alongside it (selector snapshots, scaled screenshots, overlay dismissal, iframe paths, network-quiet waits, SPA route navigation, repeated clicks, trusted fills, init-script management, pure in-memory file saves, downloads), certificate fingerprints are validated before an approval prompt is shown, approvals can be granted per source site for the current session, and desktop gains a fully unattended mode for power users.
- **Racing grew into a real multi-agent review arena** — racing mode now supports **multiple independent auditing roles**, four distinct race presets, staged requirements with attachments, third-person reference context, and host-side audit independence. Every role can be tuned on the fly, including thinking depth, and switching a role's engine or model stops the run cleanly and re-races it. When an executor rejects every audit comment, a human arbitration card appears at the top instead of silently stalling. Role presets save in real time and incomplete presets are blocked before launch, race settings follow the UI preference center, and role display names come from a single host source, so non-Claude engines finally show their catalog aliases.
- **Race reports worth sharing** — a flagship broadcast poster layout (default on), a collector's-edition cover skeleton, an F1-podium minimal share image, a two-tab detailed report, and side-by-side comparison of referee plans. Reports can be previewed, exported as PNG or Markdown, and are opened from the race rail on desktop and from a drawer on mobile, with thumbnails and a full-screen preview. Model names wrap naturally at hyphens and slashes, and the whole report path is scrubbed and rate-limited against privacy leaks.
- **Built-in MCP gateway with lease-based projection** — CyberSlots runs a **Streamable HTTP MCP gateway** in-process, with per-engine direct-connect leases projected into every engine, so tools no longer need to be re-wired per engine by hand.
- **Session-level Git closure** — a unified Git branch chip, a commit-and-push dialog, and a change footer in the composer, backed by a lightweight session-scoped Git core with a mutex gate. Committing from a conversation no longer means dropping into a terminal.
- **Per-turn file changes, both platforms** — a read-only per-turn change backend feeds a shared change list view, a desktop popover, and a mobile diff sheet. The entry point appears only on turns that actually changed files, and opening a conversation file or change collapses the right rail and syncs the single-turn diff instead of dumping the full working tree.
- **Mobile parity across the board** — racing reports in a drawer with thumbnails and an entry point, single-line aggregation of race artifacts with a quote submenu, lazy turn-change entries, a unified `useSessionCwd`, and a new `race.seedCandidates` RPC that returns every session candidate round before launch.
- **Quieter, more honest UI** — approval buttons are now semantically layered with "allow all for this session" pulled out of the primary action row; a shared `NumberRollerPicker` replaces ad-hoc steppers; shell cards hide redundant `cd` prefixes with a toggle back to the raw command; labels show the resolved value instead of "follow default"; and a restrained, local-first GitHub Star card appears once you have something worth starring.
- **Performance and guardrails** — DSH `0.4.0-rc.1` support, six rounds of hot-path audits (git, storage, usage ledger, mount window, permission hydration, remote and UI), a new Git subprocess boundary guard that forbids bypassing the shared git runner, CI diffing against a baseline range, and an Antigravity account pool that can auto-rotate while skipping chosen slots.

### Bug fixes

- **Long-conversation scrolling and first-paint jitter** — fixed progressive mount dropping frames and the body jittering when switching into a large conversation, gave the stick-to-bottom guard a sub-pixel margin plus timer cleanup, and made streaming start and progressive mounting trigger on demand instead of dumping everything at once.
- **Antigravity account rotation, warm pool and history seeds** — rotation no longer loses the original task or truncates history seeds, consecutive multi-hop rotation keeps the right attempt instead of deleting the second hop, the warm standby pool is no longer silently shut down by automatic wire recording or invalidated by a quota refresh, and sidechat read-only branches stop rejecting legitimate read-only tools.
- **Tool frame and background ledger edges** — oversized Oh My Pi tool progress frames no longer drop their first chunk, coarse `agent_end` signal accounting no longer double-counts against per-task ledger entries, and tool card titles are cleaned in one place while preserving the original command text.
- **Custom ACP on real filesystems** — bare drive letters no longer over-match on Windows (`C:` no longer masquerades as `C:\`), trust keys and package names normalize per platform so macOS aliases and NFD forms are recognized, a lone VS Code shim is no longer counted as an addable CLI, and discovery snapshots can no longer crash on a null comparison.
- **Browser attribution and approval races** — cross-origin OOPIF frames now report their real URL instead of `about:blank`, screenshots carry a surface kind so virtual and physical sizes stop being confused, blank-page detection accounts for pages that contain only visible controls, console and network pagination expose `nextOffset` with consistent truncation, and concurrent approvals merge so a sensitive field is never rejected and allowed in the same wave.
- **Composer and goal sending** — auto-inserted context now appends to the draft instead of wiping it, the Goal send button no longer flashes back, and cancellation sources are recorded.
- **Usage and account settlement** — deleting a session now finalizes its usage ledger before messages are removed, so spend never silently disappears.
- **Dialog and console layout** — the update dialog pins its download area to the bottom with an internally scrolling notes area, the Git commit dialog keeps the message box fixed while the file list scrolls independently, the desktop expanded composer regains its full top rounding, and top rails no longer stack hairline dividers, leave orphan replay cards, or overflow placeholders in narrow columns.
- **Linux launcher PATH fallback** — GUI launchers that never inherited a login shell's PATH now find the toolchain instead of failing to spawn engines.

## [1.3.4] - 2026-12-27

### New in this release

- **Comfortable-reading code editor palettes (Onyx & Parchment / Alabaster & Ink)** — redesign syntax highlighting and interaction overlays across desktop and mobile editors, read-only previews, and diffs with a shared 10-token palette that keeps ordinary variables, imports, and parameters in balanced primary ink (~60% visual calm), renders comments in upright low-saturation moss green (no italics for crisper CJK legibility), and softly separates keywords, functions, types, strings, and punctuation. **Onyx & Parchment** fits dark mode and **Alabaster & Ink** keeps light and pure-white themes crisp (cool blue highlights on pure white instead of yellow tint); base and overlay surfaces target WCAG AA (>= 4.5:1) contrast, diff rows use opaque backgrounds so horizontal scrolling never bleeds text, edit/preview gutter widths align, leftover light-theme widget leaks are sealed, and sandboxed HTML previews refresh live on theme switch.
- **Comfortable-reading terminal colors, live theme switching & WebGL** — unify desktop and mobile built-in terminals on a shared light/dark ANSI 16-color palette with enforced `minimumContrastRatio: 4.5` (resolving unreadable light-mode CLI inputs/status bars and the `brightWhite`/`black` 1:1 clash), pass sanitized `COLORFGBG` env hints and DEC Mode 2031 / DSR 996 theme-change notifications with remount memory so running CLIs update immediately on theme switch, and add lazy-loaded WebGL rendering with safe disposal on desktop.
- **Live thinking-depth switching across all 8 engines** — standardize runtime effort switching so **Oh My Pi, Pi, OpenCode, DSH, and Claude Code** apply hot mid-turn where supported while **Codex, Kimi Code, and Antigravity** apply on the next turn (Antigravity's model switch timing is also updated to next-turn for `1.6.4`), serialize model/effort writes to eliminate cross-axis races, and surface actual engine-returned effect timing on desktop and mobile.
- **Engine certifications: Kimi Code 2.11.0 & Pi 1.12.0** — promote **Kimi Code `2.11.0`** (with `2.11` subagent model candidate-pool config semantics and `PUT /prompts/{id}` steer compatibility) and **Pi `1.12.0`** to officially certified status.
- **Same-family threads pinned in linked conversations** — trace parent/fork ancestry (including through archived or deleted intermediate nodes) and pin same-family conversations in a collapsible group at the top on desktop and mobile.
- **Persistent activity expansion & Worked for handoff** — keep expanded running activity steps/thinking open as answer streaming begins (manual collapse unchanged) and preserve expansion state across **Worked for** summaries, session switches, and modal/drawer transitions via a shared in-memory cache.
- **Mobile image zoom & lightbox** — restore pinch-to-zoom and pan lightbox viewing for inline chat images and workspace image files on mobile with back-button dismissal.
- **Unified Chinese brand name & mobile desktop-build info** — standardize the Chinese desktop UI brand to **CyberSlots** (keeping the Chinese alias on the About page) and show connected desktop version, build channel badge, and local build timestamp in mobile Settings.
- **Performance & concurrency refinements** — batch usage-ledger writes with session indexing, eliminate serial per-path git fallbacks in change lists, tighten catalog/probe cache invalidation, switch browser streams to bounded ring buffers, and deduplicate session topology syncs.

### Bug fixes

- **Editor Find (`Ctrl+F`) jumps immediately & git IPC resilience** — select and highlight the first match immediately when typing or reopening `Ctrl+F`, return focus to the search box on mouse clicks of `Aa`/`ab`/`.` toggles, and degrade cleanly if git status requests fail in file tree/preview panels.
- **Mission Control live card layering & narrow English header** — elevate confirmation and plan-preview dialogs above live cards, prevent plan-review annotations and slash/`@` autocomplete menus from clipping inside narrow scrolling cards, and shorten/wrap English right-column headers (`Completed` / `Read all`) to prevent truncation on 2:1 layouts.
- **Oh My Pi `title-first` resume & delayed persistence** — recognize OMP 19.x `title-first` session files (256-byte title slot before the session header) after idle reclaim and preserve the slot on forks; report only real persisted `.jsonl` files and collapse repeated downgrade notices without crossing engine-switch dividers.
- **Antigravity subagent settlement & OMP MCP titles** — settle Antigravity subagent completion and failure notices inside active ACP turns, switch computer-use screenshot receipts to concise neutral scaling hints, and lock OMP host/MCP tool names against output overwrites (filtering `cs__` noise on desktop and mobile).
- **Mobile stale cards, smooth jumps & Settings parity** — refresh active and newly settled subagent, workflow, approval, plan, and racing cards outside the tail window in place; smooth jump-to-question scrolling when media/Mermaid blocks resize or older pages load; and remove the redundant **Context** tab on mobile (moving code-collapse lines to **Appearance** and HTML preview toggles to **General**).
- **Desktop question capsule & composer drop zone** — measure actual message bubbles for accurate floating question pills (fixing high-DPI drift and session-switch ghosting) and fix drag-and-drop into the composer silently failing before `drop` fired.
- **Worktree fork checks, docked browser & mobile bundle freshness** — ignore root version/license/funding bumps during fork dependency checks and relax shared symlink checks for incremental installs; harden docked browser bounds lifecycle and pop-out/pop-in cleanup; exclude `mobile/` from `relay-server` packaging and enforce `version + channel` freshness checks on LAN deploys.

## [1.3.3] - 2026-12-24

### New in this release

- **Built-in desktop CLI fallback for OpenCode & DSH** — detect and use bundled sidecar CLIs when only the desktop app is installed (OpenCode on macOS, Windows, Linux; DeepSeek Harness on Windows) without launching GUI windows or misreporting the engine as missing; mark bundled CLIs as desktop-managed and release the DSH desktop runtime after 4 seconds idle so it does not block the desktop app's updater.
- **Faster session startup & Antigravity warm standby pool** — serialize engine launch gating and apply per-engine idle suspension policies when opening new or historical chats; add a 1:1 Antigravity warm standby pool (isolated by account slot, credential fingerprint, and CLI version), fresh-cache fast path for Oh My Pi model pre-validation, and skip redundant switches on read-only restores.
- **Performance & concurrency improvements** — reduce main-thread stalls, slow IPC calls, snapshot write amplification, and duplicate worktree prechecks across Linux and Windows via globally serialized CLI upgrades, single-flight worktree prechecks (with non-ASCII path support), startup snapshot sweeps that skip busy repos, bounded stream buffering, usage session indexing, and shared renderer queries.
- **Unified Appearance settings on desktop & mobile** — move **Verbose transcript (CLI style)** and **Composer toolbar settings** (including provider prefix and custom host options) from **General** into **Appearance** on desktop with updated search terms; add the **Appearance** category on mobile (`General -> Appearance -> Permissions`) holding theme, composer toolbar settings, and verbose transcript (placed last on both platforms).
- **Direct Chrome 144+ CDP attach for Everyday Browser** — attach directly via Chrome's active loopback DevTools WebSocket path (skipping `/json/version`, which can return 404 in Chrome 144+/147+ attach mode) with lightweight TCP liveness checks and clean pending-attach cancellation so healthy browsers are not relaunched.
- **Built-in browser MCP action evidence, write barrier & custom perf tracks** — record immutable before/after baselines (including pre-close state) with structured `OUTCOME_UNKNOWN` receipts when dispatched writes do not settle or the page closes, keep `handle_dialog` unblocked during open dialogs, add per-call cancellation on the write barrier, harden snapshot isolation and cross-origin frame waiting, unify click button/double-click options, and parse `console.timeStamp` / `performance.measure` custom tracks in `performance_analyze_insight`.

### Bug fixes

- **Oh My Pi 1 MiB single-frame limit on long forks & Sidechats** — enforce a UTF-8 byte budget (64 KiB envelope reserve) on handover seeds and clamp legacy oversized seeds so CJK text and JSON escaping no longer fail the first turn; trim busy or interrupted forks back to the last closed turn on a copy without rewriting source transcripts or leaving orphan `.jsonl` files.
- **Docked built-in browser hiding & view routing** — clear docked browser bounds reliably when hiding or switching views and hide immediately on `dom-ready`, backed by unified shell view routing and centralized docked-view bounds/freeze handling.
- **Sidechat promotion inherits default permission mode** — use **General -> Default permission mode** (normalized to engine capabilities so modes such as `yolo` carry over where supported while Pi stays `default`) instead of hardcoding `default`.
- **Mobile single-effort thinking depth visibility** — display single-level models (such as Pi or Oh My Pi models offering only `high`) in the mobile bottom bar and picker drawer with a single-depth note instead of hiding them, render range tick rows only for multi-level models, and include the suffix in bottom-bar truncation math.
- **Composer preview brand & mobile send button overflow** — replace the `Trae` sample provider label with `Claude` on desktop and mobile composer previews, and let the shortcut icon pill shrink with a right-edge fade so the model label and send button remain inside the card on narrow screens.
- **Mobile undo sheet long filename overflow** — wrap skipped file rows and truncate long filenames so they do not overlap reason text on narrow screens.
- **Resume target lookup passes session `cwd`** — forward the session working directory through host-bridged missing-session resume checks for Pi and Oh My Pi.

## [1.3.2] - 2026-12-24

### New in this release

- **Promote Sidechat into a regular conversation** — promote any Sidechat branch into a full conversation with one click while keeping the original Sidechat intact across all 8 engines (with independent worktree branching when applicable) on desktop and mobile.
- **Mid-session worktree isolation for multi-root workspaces** — allow multi-root workspaces with no recorded repo edits and clean source checkouts to switch into an isolated worktree mid-conversation while preserving history (including linked child sessions), with preflight checks and rollback reporting on desktop and mobile.
- **Custom chat reading width & Appearance settings** — adjust conversation column width (768–1152 px in 16 px steps with 4 presets and live preview) with aligned cards, composer, top rails, overlays, and gentle wide-column tinting; add an **Appearance** settings category consolidating theme, zoom, default panel width, file-tree collapse width, and code collapse threshold, and widen the Archived manager dialog to match Global Search.
- **Prompt library everywhere** — add `Ctrl/Cmd+;` to open the prompt picker in chat inputs without losing selection/caret, desktop drag-reordering for pinned prompts, mobile Settings management (details, duplicate, reorder, JSON merge/overwrite import & export), and prompt insertion in Scheduled Tasks, SideChat, and Model Racing composers on both desktop and mobile.
- **All-engine model visibility & unified loading states** — extend model show/hide management across all 8 engines (adding Kimi Code, DSH, Codex, and Antigravity) on desktop and mobile, and replace blank startup states and stuck spinners with a unified loading row tied to true catalog readiness.
- **Read-only Terminal MCP for agents** — let agents in root sessions inspect live terminal output via `terminal_list` and `terminal_read` with incremental cursor reads, ANSI cleanup, bounded history, exit/recreation state, and session-scoped access guards.
- **Live mid-turn model switching & Kimi `PUT` steer** — surface actual switching timing (hot vs. next turn) across DSH, OpenCode, and Codex on desktop and mobile; adopt Kimi's newer `PUT /prompts/{id}` steer delivery with automatic fallback and safer retry keys.
- **Engine upgrades & certifications** — certified DSH `0.3.0-rc.5`, Oh My Pi `19.8.11` (including `19.8.8` protocol updates: `cs__` host tools, `todo_updated` sync, native live Goal editing), Antigravity CLI `1.6.3`, Claude Code `2.1.357`, OpenCode `2.6.7`, and Pi `1.11.0`.
- **Read-only indicators for external files** — show read-only badges, a single-line banner, and an open-externally shortcut for files opened outside the workspace on desktop and mobile, with a toast notice when pressing `Ctrl+S`.

### Bug fixes

- **Activity window scrolling & jump-to-question** — keep full scrollable history inside running activity windows (expandable on desktop and mobile), chain wheel scrolling smoothly into the outer conversation at boundaries without breaking auto-scroll state, and stop jump-to-question from snapping back to the bottom when composer rails resize.
- **Built-in browser MCP reliability & evidence** — bind target tabs before approval checks, recover from error pages, tighten `iframe`/dropdown/UID failure handling, mark truncated or frozen screenshot/network/console captures, and add read-only download verification plus temporary session-scoped trust for self-signed certificates.
- **Handover slash commands & blank session forks** — deliver the handover seed together with the first expanded file-based slash command across all 8 engines after switching engines, accounts, or worktrees; stop hidden empty todo snapshots from causing accidental forks on blank sessions.
- **Kimi quota windows & remaining percentages** — parse Kimi quotas from the authoritative `usages` structure, remove obsolete 7-day rows, add **Monthly quota**, and align desktop and mobile cards on remaining percentages ("X% left").
- **Windows official Pi launcher support** — detect and invoke the official managed Pi installer launcher directly without a shell, fixing auto-detection and explicit path startup on Windows (#45).
- **Claude Code, DSH, Codex & OMP fixes** — fix Claude background tasks getting stuck pending forever or emitting untitled notices, register 2.1.354/355 init events, and allow subdirectory `cwd` switching inside the session root; restore DSH workflow subagent task prompts and final structured outputs, persist tool arguments, preserve Max thinking depth across single-level round-trips, and fix Windows launches from paths with spaces; correct built-in Codex profile auth classification, update OMP steer-withdrawal capability notes, and make engine config/version probing asynchronous under `fnm`.
- **Mission Control active chains & card polish** — keep active parent/child engine-switch chains visible in Mission Control, counts, and Stop all until completion, with role/engine/time labels separating same-name cards; unify workflow cards on a single surface, single top divider, and left red error bar on desktop and mobile.
- **Layout, Markdown preview, Storage details & English typography** — subtract the expanded sidebar width from right-hand panels so narrow windows stop clipping resize handles (#48), map Markdown preview selection lines from AST positions with content-aware deduplication, expand shadow snapshot per-repo details inline within their section, and replace curly apostrophes in English UI copy with ASCII `'`.

## [1.3.1] - 2026-12-22

### New in this release

- **Custom prompt library on desktop & mobile** — store reusable prompts locally (`userData/prompts.json`) with safe import validation and `.bak` backups before overwrites; manage them under **Settings → Tools → Prompts** (desktop) or the `+` menu drawer (mobile), defaulting to the desktop `+` menu so the composer bar stays clean.
- **Tri-state provider labels & opt-in endpoint hosts** — upgrade the provider prefix option to a three-state dropdown (multiple providers only, always, or never) and add a default-off **Show custom endpoint host** toggle using origin-only sanitization that excludes official domains.
- **Inline session deletion** — add **Delete chat** below **Archive chat** in desktop sidebar context menus and session header `⋯` menus with red two-step confirmation, worktree safety guards, and clear disabled reasons.
- **Faster startup & "Checking…" engine states** — move engine discovery to async fast/full snapshot tiers with display-name caching and per-engine catalog loading, showing neutral **Checking…** states instead of premature warnings while probes run.
- **Lower memory usage & smoother streaming** — adopt streaming atomic message-store writes, async non-resident cold reads, async remote/attachment loading, cached git status with background diff-history backfill, zero-copy SSE/MCP framing, broader memory-pressure cleanup, and incremental message-list rendering.
- **Shadow git storage cleanup controls** — add per-repo usage breakdown and archived snapshot cleanup in Settings → Storage alongside a tighter 1 GiB default cap and tiered archive retention.

### Bug fixes

- **Windows Antigravity (`agy`) detection & `%VAR%` path expansion** — detect official installs under `%LOCALAPPDATA%\agy\bin` and `%USERPROFILE%\.gemini\bin`, expand literal `%VAR%` entries in `PATH` and explicit CLI paths on Windows (skipping empty or undefined duplicate keys and stripping outer quotes), and update path placeholder hints by [@final00000000](https://github.com/final00000000) in [#38](https://github.com/seeyaSisyphus/cyberslots/pull/38) (closes #37).
- **Shadow git bloat & stalled GC** — fix stalled 7-day GC throttling with free-space prechecks, instant `tmp_pack` cleanup, 24-hour backoff, dead-worktree cleanup, and a 10 MiB snapshot cap that avoids fake deletions on oversized tracked files.
- **Global confirmation layering & `Esc` routing** — unify blocking confirmation dialogs on a top tier above open dialogs, fix `Esc` closing order for nested overlays, and keep safe focus across replacements.
- **Prompt popover focus & form polish** — stop the prompt picker from stealing composer focus on close, simplify the editor form and empty state, and fix discard-confirmation stacking.
- **Mission Control & unread flicker** — align zoomed radii and inline card top rails with chat cards, prevent top-bar counts jumping ahead before cards settle, stop manual stops from triggering unread dots, and remove first-frame arrival flicker.
- **Codex switching & fallback notices** — silence routine fallback metadata notices for third-party provider models (debug logs only) and allow warmed-up empty sessions to switch Codex providers without rebuild prompts.
- **Session prompt acks & sidebar alignment** — fix `session:prompt` dispatch ack edge cases, strip handover seeds from IPC session broadcasts, and align sidebar footer entries with the conversation tree text axis.

### Contributors

- [@final00000000](https://github.com/final00000000) — Windows Antigravity (`agy`) installation detection and `PATH` `%VAR%` expansion ([#38](https://github.com/seeyaSisyphus/cyberslots/pull/38)).

## [1.3.0] - 2026-12-21

### New in this release

- **Desktop voice input & hardened credential boundary** — dictate directly into the desktop composer with a live waveform overlay, cursor-aware insertion around mention pills, and trailing audio flush; long-lived speech keys stay strictly in the main process (only short-lived tokens or presigned URLs are issued, with redacted settings payloads).
- **Session-level MCP for OpenCode & DSH** — both OpenCode and DSH can now use built-in and external MCP tools with per-session scoping, tool-level approvals and disables, and live config syncing.
- **Per-session Codex providers & compact model labels** — pick a Codex provider per session without modifying `~/.codex/config.toml`; desktop and mobile model selectors show overflow-safe provider prefixes (toggleable per device), and Model Racing inherits the host session's provider.
- **Smarter engine-switch handover & native Pi support** — switching engines now compacts file-edit snapshots into unified diffs with transparent reporting, calibrates token estimates to prevent false "history too large" warnings, moves handover seeds out of the main session index to shrink storage, and adds native Pi handover.
- **Native Plan Mode for Oh My Pi & one-click implementation** — Oh My Pi (19.8.3+) gains native Plan Mode with full approval cards; "Implement this plan" now directly approves single-option plan reviews across Oh My Pi, Claude Code, and Kimi Code, with clearer tooltips when blocked.
- **Engine upgrades & certifications** — certified Antigravity 1.6.1, Claude Code 2.1.353, OpenCode 2.6.5, DSH 0.3.0-rc.4 (with thinking-level updates and timed interactive prompts), and Oh My Pi 19.8.6; Kimi Code 2.10.1 enters probation.
- **Unified overlay layering across desktop, pop-outs & mobile** — standardized z-index bands, portal priority inheritance, focus containment, and `Esc` closing order keep dialogs, menus, and toolbars reliably stacked.
- **Mission Control & About page polish** — subagent and workflow details from live cards now open in full window-level modals that preserve expansion state across views; cards adopt concentric rounded corners and equal-height grid rows; the About page consolidates update checks, status, and auto-check toggle into a single top bar.
- **Unread chats stay visible when groups auto-fold** — auto-collapsing session groups on desktop and mobile now keeps unread conversations pinned open alongside active ones.

### Bug fixes

- **DSH reconnect ordering & tail preservation** — fixed thinking and text interleaving after reconnects, stale baseline replays, and lost tail content when subagent streams close.
- **Built-in browser `fill` & `wait_for` fixes** — editable combobox inputs are no longer misclassified as custom dropdowns, and `wait_for` works reliably under strict CSP policies without requiring `unsafe-eval`.
- **Built-in browser memory exhaustion** — bounded network body capture and proactive pressure relief stop large responses from crashing the main process.
- **Mission Control scroll lock & draft loss** — fixed live cards getting stuck at the top without following new output, and kept unsent drafts intact when cards move between sections on completion.
- **Quick Zoom cross-session isolation** — switching sessions in Quick Zoom now resets view state so drafts and expanded sections never bleed into another conversation.
- **Engine-switch overflow dialog isolation** — oversized-context prompts stay scoped to the originating session and no longer appear in new or unrelated chats.
- **IME glitch after `@@` completion** — fixed the first typed character jumping to the end of the line after accepting an `@@` mention pill.
- **Sidebar & Codex switching polish** — aligned branch-tree engine icons with root row text, streamlined the cross-engine subagent picker popover, and switched Codex providers smoothly without blocking rebuild prompts.

## [1.2.1] - 2026-12-17

### New in this release

- **Pop-out debug and download panels** — the pop-out browser now gives Debug and Downloads independent headers, close buttons, and heights. Opening one shows only that panel, switching away from Debug keeps filters, drafts, and captures alive, and `Esc` closes the active panel.
- **Workspace polish** — file tab close buttons get a larger hit area while keeping the same visual slot and no hover jitter, and file tree expand/collapse is now instant without the jelly animation.
- **Mobile approval card layout** — approval actions now use a width-aware grid: long allow-always labels sit on their own top row with deny and allow-once side by side below, using rounded rectangles and a quieter secondary style.

### Bug fixes

- **Mission Control unread state** — opening a zoom view from an unread mission or overview card now marks the session read, and Quick Zoom counts as an active view so unread dots and counts no longer reappear while zoomed; interrupted state is preserved.
- **Cold-start external folder** — opening an external folder when the app is cold-starting now waits for the main window to finish loading, so it opens the new conversation page instead of being silently dropped (Windows right-click, Linux file manager, and macOS open-file).

## [1.2.0] - 2026-12-17

### New in this release

- **Built-in browser pop-out workbench** — popping a tab out now opens a full browser workbench with its own tab strip, address bar, bookmarks bar, password and permission prompts, download and diagnostics panels, and toast/confirm cards. Prompts and actions relay reliably between the main window and the pop-out, and overlays no longer leave the page blank.
- **Chrome-style bookmarks** — bookmarks support nested folders, a bookmarks bar with "Bookmarks bar" and "Other bookmarks" roots, drag reordering, an edit dialog, a two-pane manager (`Ctrl/Cmd+Shift+O`), and Chrome/HTML import and export. The pop-out window also shows the bookmarks bar (`Ctrl/Cmd+Shift+B`).
- **Docked password-save prompt** — the save-password card now docks above the page instead of covering it, with a short misclick guard and focus-aware `Esc` handling. When an overlay hides the web view, a dimmed freeze frame keeps the area from flashing white.
- **Browser navigation polish** — `F5`, `Ctrl+R`, and `Cmd+R` refresh across the main window, pop-out, and error pages; the refresh button plays a spin animation; the tab strip scrolls horizontally with the mouse wheel, the "+" button stays pinned at the end, and new tabs focus the address bar without popping suggestions until clicked.
- **Markdown code blocks upgraded** — syntax-aware highlighting with language aliases, refreshed styling, and improved readability on both desktop and mobile.
- **Subagent changes roll up to the main conversation** — file changes made by race roles, XAgent subagents, and native subagents (Claude, Codex, Antigravity, opencode) now merge into the host conversation's change bar and refresh live on desktop and mobile.
- **Read-only SideChat across all 8 engines** — side chat branches are now uniformly read-only, with write controls hidden on both desktop and mobile.
- **Model race upgrades** — audit issues are grouped with accurate counts (including `100+` overflow), the progress bar shows an "awaiting manual confirmation" state, and manual release gates stop the builder before release.
- **Workspace polish** — zoom state is isolated per session, file previews cache the first frame, HTML pages without scripts open straight in edit mode, and the file editor, tabs, tree, and dialogs received a cleaner divider and alignment pass.
- **Engine updates** — Claude Code 2.1.347, opencode 2.5.1, Antigravity 1.5.31, Oh My Pi 19.6.1, and DSH 0.3.0-rc.2 are certified. npm-based CLI upgrades now serialize per install prefix and can fall back to an offline snapshot.
- **Clearer errors and update notes** — pre-switch errors fold into a neutral expandable row, and the desktop update dialog shows release notes in your interface language.

### Bug fixes

- **Subagent zoom and Mission Control sizing** — the subagent zoom window has its rounded corners back, and Mission Control quick zoom now matches its width and height.
- **Antigravity quota and failover** — quota exhaustion is no longer misclassified, newer rolling-limit notices trigger account failover, and stale process frames no longer interrupt switching.
- **Codex handover restore** — fixed missing model provider metadata that could permanently downgrade restored sessions.
- **Mobile fixes** — the image lightbox no longer closes when the desktop replies to an image question, and jumping to an earlier question from unloaded history now loads the page with feedback instead of failing silently.
- **Sidebar and chat polish** — the hover-peek sidebar now collapses on session switch, blur, or pointer leave; the send button no longer flickers back between dispatch and turn start; the built-in browser rail icon stays highlighted when not focused.
- **Engine stability** — Kimi read-only side chat no longer misjudges delayed mode echoes, DSH no longer restarts from startup key jitter, and Oh My Pi auto-compaction now shows before/after context levels with proper skipped fallback.

## [1.1.3] - 2026-12-15

### New in this release

- **Engine upgrades & certification** — Kimi Code 2.10.0, Oh My Pi 19.6.0, Pi 1.10.0, DSH 0.3.0-rc.1, Codex 0.177.4, and Antigravity 1.5.30 are certified. Antigravity adds in-flight usage and native PDF documents, DSH adds built-in chat and background workflows that survive across turns, and Oh My Pi supports explicit approval flags.
- **Workspace panels remember everything** — right-dock panels are now kept alive in memory, so switching sessions or collapsing the dock no longer loses scroll position, drafts, or selections. The workspace file viewer adds multi-tab editing and `Ctrl+B` collapse, with zero disk writes.
- **Built-in browser pop-out fixed** — popping a tab out or docking it back no longer leaves the page black, tab switches in the same window no longer rebuild the view, and all tabs return to their original positions when re-docked.
- **Subagent browser & computer actions on the host** — XAgent subagent browser and computer-use actions are rolled up into the host session's activity view, with the live view following the active subagent and cleaning up when it exits.
- **Side chat navigation** — branch panels on desktop and mobile now include a pinned question capsule and a jump-to-latest button.
- **macOS packaging** — ad-hoc releases now re-sign inside-out and ship properly bundled platform sidecars.

### Bug fixes

- **Stale context after compaction** — context usage from before a compaction is now cleared on both desktop and mobile.
- **Oh My Pi progress frames** — oversized tool-progress frames no longer stall the stream; envelope diagnostics and wire capture are bounded.

[1.3.4]: https://github.com/seeyaSisyphus/cyberslots/compare/v1.3.3...v1.3.4
[1.3.3]: https://github.com/seeyaSisyphus/cyberslots/compare/v1.3.2...v1.3.3
[1.3.2]: https://github.com/seeyaSisyphus/cyberslots/compare/v1.3.1...v1.3.2
[1.3.1]: https://github.com/seeyaSisyphus/cyberslots/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/seeyaSisyphus/cyberslots/compare/v1.2.1...v1.3.0
[1.2.1]: https://github.com/seeyaSisyphus/cyberslots/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/seeyaSisyphus/cyberslots/compare/v1.1.3...v1.2.0
[1.1.3]: https://github.com/seeyaSisyphus/cyberslots/compare/v1.1.2...v1.1.3
