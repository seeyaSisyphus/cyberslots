#!/usr/bin/env node
/**
 * scope-guard — 改动面边界守门（防「改 A 顺手改坏 B」）。
 *
 * 开工时把本次任务的允许改动面写进**本会话专属**的声明文件
 * `.dev/scope-session-<session-id>.json`（`--init` 生成模板并同时快照当前脏工作区
 * 基线）；收尾执行 `npm run scope:check`：
 *
 *   1. 枚举当前脏工作区（含未跟踪文件与重命名两侧）；
 *   2. 用基线指纹过滤掉「进入本任务之前就已存在的改动」，只保留声明之后新增/变化的文件；
 *   3. 逐一匹配 allowed 模式（支持 `dir/`、`dir/**`、`*`、`?`，大小写不敏感）；
 *   4. 出现允许面之外的改动即非零退出，并逐条列出（含 git 状态码）。
 *
 * 并发隔离（本仓常有多个会话在同一工作树并行开发）：
 *   · 默认声明文件按会话标识派生（CODEX_SESSION_ID → CODEX_THREAD_ID → DSH_SESSION_ID
 *     → CYBERSLOTS_SESSION_ID），会话之间不共用文件，`--init` / `--refresh-baseline`
 *     因此不会互相覆盖；
 *   · 隔离的只是**声明**、不是**改动集**：共享同一工作树时，别会话在基线之后新改的文件
 *     仍会出现在本会话的越界清单里 —— 那是他人改动，只许点名归属，严禁回退或改写；
 *   · 四个环境变量都取不到（非会话式 shell）时回落历史共享路径 `.dev/scope.json` 并打印
 *     警告，此时必须用 `--scope <file>` 指定专属声明文件，或改用独立 worktree；
 *   · 同一会话派生的子代理必须共用父任务的声明文件，不得各自 `--init`（契约 368）。
 *     DSH 的 `DSH_SESSION_ID` 是 **agent 粒度**（子代理拿到自己的会话 id），而 harness
 *     只注入这一个键、没有父会话标识 —— 工具无法机械判定「本进程是子代理」，因此
 *     缺失提示同时给出两条路径（顶层 `--init` / 子代理 `--scope <父声明>`），由 agent
 *     按自身角色选择；父任务用了 `--scope` 自定义文件名时，子代理必须显式 `--scope`。
 *
 * 用法：
 *   node scripts/scope-guard.mjs                     # 检查本会话声明（收尾必跑）
 *   node scripts/scope-guard.mjs --init              # 生成本会话声明模板 + 基线快照（已有则拒绝覆盖）
 *   node scripts/scope-guard.mjs --refresh-baseline  # 只刷新基线（提交里程碑/确认既有脏改动后）
 *   node scripts/scope-guard.mjs --base <ref>        # 改按「相对某提交的全部改动」检查（忽略基线）
 *   node scripts/scope-guard.mjs --scope <file>      # 指定声明文件（覆盖会话默认路径）
 *   node scripts/scope-guard.mjs --warn              # 只告警不失败（exit 0），用于软检查
 *   node scripts/scope-guard.mjs --json              # 机器可读输出
 *   node scripts/scope-guard.mjs --selftest          # 匹配器、评估、基线与会话路径自检
 *   node scripts/scope-guard.mjs --help
 *
 * 退出码：0 = 通过（或 --warn）；1 = 存在越界改动；2 = 声明缺失/非法。
 * 约定：.dev/ 已被 .gitignore 忽略，声明文件与基线不进入版本库。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** 历史共享路径：仅作为「无会话标识」时的回落，不再默认写入（并发会话会互相覆盖）。 */
const LEGACY_SCOPE_FILE = ".dev/scope.json";
const MISSING_FINGERPRINT = "<missing>";
/**
 * 会话标识环境变量（按优先级）。
 * CODEX_SESSION_ID / CODEX_THREAD_ID 由 Codex 注入工具子进程；DSH_SESSION_ID 由
 * DeepSeek Harness（DSH，本仓当前实际运行环境）注入工具子进程；CYBERSLOTS_SESSION_ID
 * 是 CyberSlots 主进程给 MCP sidecar 注入的运行时会话 id。
 * 优先级：Codex 两键 > DSH > CyberSlots —— DSH 是 agent 自己的 harness 会话，声明应跟
 * agent 会话走；CYBERSLOTS 是父应用会话。共存时取 DSH，并由 `--json` 的 `sessionKey`
 * 暴露「实际用了哪个键」，可用 `--scope` 覆盖。
 * 注意：契约 368 文本仍只列 3 键（不含 DSH_SESSION_ID），属用户文档债，待文档同步。
 */
const SESSION_ENV_KEYS = ["CODEX_SESSION_ID", "CODEX_THREAD_ID", "DSH_SESSION_ID", "CYBERSLOTS_SESSION_ID"];

const argv = process.argv.slice(2);

/** 会话标识 → 文件系统安全片段；非法字符退化为短哈希（仍可区分会话）。 */
function safeSessionId(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  return /^[A-Za-z0-9._-]{1,64}$/u.test(trimmed)
    ? trimmed
    : createHash("sha1").update(trimmed).digest("hex").slice(0, 12);
}

/** 从环境变量取会话标识；取不到返回 null。 */
function sessionIdFrom(env = process.env) {
  for (const key of SESSION_ENV_KEYS) {
    const id = safeSessionId(env?.[key]);
    if (id) return { key, id };
  }
  return null;
}

/**
 * 解析默认声明文件与来源（显式 `--scope` 在 main 里覆盖，不在此函数）。
 * 优先级：本会话 > 历史共享路径。父会话标识只存在于 DSH 的会话头（`header.parentSession`），
 * 不在工具子进程 env 中（terminal-bash 只注入 `DSH_SESSION_ID` / `DSH_PTY_SESSION_ID`），
 * 故不做「未登记环境变量」的推测回落；契约 368 的父子共用靠缺失提示里的 `--scope` 逃生口
 * 与 agent 自述角色。
 */
function resolveScopeTarget(env = process.env) {
  const session = sessionIdFrom(env);
  if (session) return { path: `.dev/scope-session-${session.id}.json`, source: "session", session };
  return { path: LEGACY_SCOPE_FILE, source: "legacy", session: null };
}

/** 本会话默认声明文件：按会话隔离；无会话标识时回落历史共享路径（调用方负责告警）。 */
function defaultScopeFile(env = process.env) {
  return resolveScopeTarget(env).path;
}

/** 报告共用的会话字段：`--json` 暴露「实际用了哪个键 / 是否显式指定」。 */
function targetFields(target, source = target.source) {
  return {
    sessionKey: target.session?.key ?? null,
    sessionId: target.session?.id ?? null,
    scopeSource: source,
  };
}

/**
 * `.dev/` 下可用的声明文件候选（按修改时间倒序）。**只在显式 `--scope` 指错文件时**
 * 作为核对提示，默认派生路径缺失时不列 —— 并发会话多，把别的会话的 allowed 面端到
 * 顶层 agent 面前就是跨会话污染（契约 359/368）；且不自动采用。
 */
function listScopeCandidates(devDir = resolve(ROOT, ".dev"), limit = 5, root = ROOT) {
  let names;
  try {
    names = readdirSync(devDir);
  } catch {
    return [];
  }
  const candidates = [];
  for (const name of names) {
    if (name !== "scope.json" && !/^scope-session-.+\.json$/u.test(name)) continue;
    const abs = resolve(devDir, name);
    let mtime = 0;
    try {
      mtime = statSync(abs).mtimeMs;
    } catch {
      continue;
    }
    candidates.push({ name, path: scopeFileLabel(abs, root), mtime });
  }
  return candidates
    .sort((left, right) => right.mtime - left.mtime)
    .slice(0, limit)
    .map((entry) => entry.path);
}

/**
 * 候选清单的出口闸门：只有显式 `--scope` 指错文件时才给候选（此时用户已在主动找
 * 父任务/本会话的声明文件，候选是核对线索）；默认派生路径缺失时一律为空，避免顶层
 * DSH 会话被引向别的会话的 allowed 面（契约 368）。
 */
function scopeCandidatesFor(source, root = ROOT) {
  return source === "explicit" ? listScopeCandidates(resolve(root, ".dev"), 5, root) : [];
}

/**
 * 声明缺失提示。DSH 的 `DSH_SESSION_ID` 是 agent 粒度，但 harness 不注入父会话标识，
 * 工具无法区分「顶层任务」与「子代理」：因此两条路径都给（顶层 `--init` 是 AGENTS.md
 * 与 spec §3.2 W2.4 的首跑流程；子代理按契约 368 不得自行创建，只能 `--scope` 复用父
 * 声明）。默认路径不列其他会话的声明文件，只有显式 `--scope` 指错时才作为核对线索列出。
 */
function missingScopeLines(result) {
  const lines = [`[scope-guard] 未找到声明文件 ${result.scopeFile}：先声明本次任务的允许改动面`];
  lines.push("  node scripts/scope-guard.mjs --init   # 顶层任务：生成模板并快照当前脏工作区基线");
  if (result.sessionKey === "DSH_SESSION_ID") {
    lines.push(
      "[scope-guard] 若本进程是父任务派生的子代理：不得各自创建声明（契约 368），请向父任务索取声明路径后复用。",
    );
    lines.push("  node scripts/scope-guard.mjs --scope <父任务的声明文件>");
  }
  // 双保险：调用方已用 scopeCandidatesFor 过滤，这里再按来源收口 —— 默认派生路径缺失时
  // 任何候选都不得出现在顶层 agent 面前（契约 368）。
  if (result.scopeSource === "explicit" && result.candidates?.length) {
    lines.push("[scope-guard] .dev/ 下现有的声明文件（其他会话，仅供核对路径，勿直接采用）：");
    for (const candidate of result.candidates) lines.push(`  ${candidate}`);
  }
  lines.push("  规则见 AGENTS.md「改动边界（强制）」；软检查可加 --warn。");
  return lines;
}

/** 报告用相对路径（posix 分隔），避免把绝对路径写进输出。 */
function scopeFileLabel(scopePath, root = ROOT) {
  return relative(root, scopePath).split("\\").join("/");
}

const HELP = `scope-guard — 改动面边界守门（见 AGENTS.md「改动边界（强制）」）

用法：
  node scripts/scope-guard.mjs                     # 检查本会话声明（收尾必跑）
  node scripts/scope-guard.mjs --init              # 生成本会话声明模板 + 基线快照（主工作树拒绝代码型会话）
  node scripts/scope-guard.mjs --init --doc-only   # 主工作树仅限纯文档收口声明（只允许 docs/ .agents/ *.md）
  node scripts/scope-guard.mjs --refresh-baseline  # 只刷新基线（不重置 allowed）
  node scripts/scope-guard.mjs --base <ref>        # 相对某提交检查全部改动（忽略基线）
  node scripts/scope-guard.mjs --scope <file>      # 指定声明文件（覆盖会话默认路径）
  node scripts/scope-guard.mjs --warn              # 只告警不失败
  node scripts/scope-guard.mjs --json              # 机器可读输出
  node scripts/scope-guard.mjs --selftest          # 自检

声明文件格式（默认 .dev/scope-session-<session-id>.json）：
  {
    "task": "一句话任务标题",
    "allowed": ["src/renderer/src/components/Foo.tsx", "scripts/**"],
    "baseline": { "src/main/A.ts": "<git blob sha1>" },
    "note": "允许面按最小必要声明；越界必须回退或经用户确认后扩展"
  }

匹配规则：「dir/」与「dir」（无通配符）按目录前缀；「*」只跨单层目录，「**」跨多层；
「?」匹配单字符；比较不区分大小写；「allowed」之外的改动即越界。

会话隔离：默认声明文件按会话标识（CODEX_SESSION_ID → CODEX_THREAD_ID → DSH_SESSION_ID
→ CYBERSLOTS_SESSION_ID）派生为 .dev/scope-session-<session-id>.json，不同会话不共用，故
--init / --refresh-baseline 不会互相覆盖；四者都取不到时回落历史共享路径 .dev/scope.json
（并打印警告，请改用 --scope）。--json 输出含 sessionKey / sessionId / scopeSource，
可观测实际用了哪个键。
子代理：DSH 的 DSH_SESSION_ID 是 agent 粒度；子代理必须复用父任务的声明文件，不得自行
--init（契约 368）。harness 只注入 DSH_SESSION_ID、不注入父会话标识，工具无法自动判定
子代理身份，因此声明缺失提示同时给出「顶层 --init / 子代理 --scope <父声明>」两条路径；
父任务用 --scope 自定义文件名时，子代理必须显式 --scope <父声明>。
注意：隔离的只是声明、不是改动集 —— 共享工作树里别会话在基线之后新改的文件仍会出现在
越界清单里，那是他人改动，不得回退或改写。`;

// ---------- 工具 ----------
function gitIn(root, args, { allowFailure = false } = {}) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  if (!allowFailure && result.status !== 0) {
    const detail = String(result.stderr || "").trim() || `exit=${result.status}`;
    throw new Error(`git ${args.join(" ")} 失败: ${detail}`);
  }
  return result.status === 0 ? String(result.stdout || "") : "";
}

/** 判定给定目录是否为 git 主工作树（linked worktree 的 git-dir 与 git-common-dir 不同）。 */
export function isMainWorktreeDir(root = ROOT) {
  try {
    const gitDirRaw = gitIn(root, ["rev-parse", "--git-dir"], { allowFailure: true }).trim();
    const commonRaw = gitIn(root, ["rev-parse", "--git-common-dir"], { allowFailure: true }).trim();
    if (!gitDirRaw || !commonRaw) return false;
    const gitDir = resolve(root, gitDirRaw);
    const commonDir = resolve(root, commonRaw);
    const realGit = existsSync(gitDir) ? realpathSync(gitDir) : gitDir;
    const realCommon = existsSync(commonDir) ? realpathSync(commonDir) : commonDir;
    if (realGit !== realCommon) return false;
    const dotGit = resolve(root, ".git");
    return existsSync(dotGit) && statSync(dotGit).isDirectory();
  } catch {
    return false;
  }
}

const DOC_ONLY_PATTERN_RE = /^(?:docs\/.*|\.agents\/.*|[^/]+\.md)$/iu;

export function isDocOnlyPath(relPath) {
  const norm = String(relPath ?? "").replace(/\\/gu, "/").replace(/^\.\//u, "").trim();
  if (!norm || norm.includes("..")) return false;
  if (/^(?:src|mobile|scripts|test|resources)\//iu.test(norm)) return false;
  return DOC_ONLY_PATTERN_RE.test(norm);
}

function normalizePath(value) {
  return String(value ?? "")
    .replace(/\\/gu, "/")
    .replace(/^\.\//u, "")
    .replace(/\/+$/u, "")
    .toLowerCase();
}

// ---------- 模式匹配（导出给自检使用） ----------
function globToRegExp(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
    .replace(/\*\*/gu, "\u0000")
    .replace(/\*/gu, "[^/]*")
    .replace(/\?/gu, "[^/]")
    .replace(/\u0000/gu, ".*");
  return new RegExp(`^${escaped}$`, "u");
}

function matchesPattern(pathValue, pattern) {
  const normalizedPattern = normalizePath(pattern);
  if (!normalizedPattern) return false;
  const path = normalizePath(pathValue);
  if (/\/$/u.test(String(pattern ?? ""))) {
    const prefix = `${normalizedPattern}/`;
    return path === normalizedPattern || path.startsWith(prefix);
  }
  if (/[*?]/u.test(normalizedPattern)) return globToRegExp(normalizedPattern).test(path);
  return path === normalizedPattern || path.startsWith(`${normalizedPattern}/`);
}

function evaluateChanges(changes, allowed) {
  const covered = [];
  const violations = [];
  for (const change of changes) {
    if (allowed.some((pattern) => matchesPattern(change.path, pattern))) covered.push(change);
    else violations.push(change);
  }
  return { covered, violations };
}

// ---------- 工作区枚举与基线 ----------
function collectChanges(base = null, root = ROOT) {
  const changes = new Map();
  const add = (rawPath, status) => {
    const cleaned = String(rawPath ?? "").trim().replace(/^"|"$/gu, "");
    if (!cleaned) return;
    const key = normalizePath(cleaned);
    if (!changes.has(key)) changes.set(key, { path: cleaned.replace(/\\/gu, "/"), status: status || "M" });
  };

  if (base) {
    for (const line of gitIn(root, ["diff", "--name-status", base]).split(/\r?\n/u)) {
      if (!line.trim()) continue;
      const [code = "M", first, second] = line.split("\t");
      if (code.startsWith("R") || code.startsWith("C")) {
        add(first, code);
        add(second, code);
      } else {
        add(first, code);
      }
    }
  } else {
    for (const line of gitIn(root, ["status", "--porcelain"]).split(/\r?\n/u)) {
      if (!line.trim()) continue;
      const code = line.slice(0, 2).trim() || "M";
      const pathText = line.slice(3).trim();
      if (pathText.includes(" -> ")) {
        for (const part of pathText.split(" -> ")) add(part, code);
      } else {
        add(pathText, code);
      }
    }
  }

  for (const line of gitIn(root, ["ls-files", "--others", "--exclude-standard"]).split(/\r?\n/u)) {
    if (line.trim()) add(line, "??");
  }

  return [...changes.values()].sort((left, right) => left.path.localeCompare(right.path));
}

/** 进程内 sha1 指纹：快照与核对都不依赖逐文件 spawn git，几十毫秒即可完成全量基线。 */
function fingerprint(relativePath, root = ROOT) {
  try {
    const buffer = readFileSync(resolve(root, relativePath));
    return createHash("sha1").update(buffer).digest("hex");
  } catch {
    return MISSING_FINGERPRINT;
  }
}

function captureBaseline(root = ROOT) {
  const baseline = {};
  for (const change of collectChanges(null, root)) baseline[change.path] = fingerprint(change.path, root);
  return baseline;
}

function applyBaseline(changes, baseline, root = ROOT) {
  const baselineEntries = baseline && typeof baseline === "object" ? baseline : {};
  const tracked = [];
  for (const change of changes) {
    const recorded = Object.hasOwn(baselineEntries, change.path)
      ? baselineEntries[change.path]
      : (Object.hasOwn(baselineEntries, normalizePath(change.path)) ? baselineEntries[normalizePath(change.path)] : undefined);
    if (recorded === undefined) {
      tracked.push(change);
      continue;
    }
    if (recorded !== fingerprint(change.path, root)) tracked.push(change);
  }
  return tracked;
}

// ---------- 声明文件 ----------
function readScope(scopePath) {
  if (!existsSync(scopePath)) return { status: "missing" };
  try {
    const parsed = JSON.parse(readFileSync(scopePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { status: "invalid", reason: "必须是 JSON 对象" };
    const allowed = Array.isArray(parsed.allowed)
      ? parsed.allowed.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim())
      : [];
    if (allowed.length === 0) return { status: "invalid", reason: "allowed 必须是非空字符串数组" };
    if (parsed.mode === "doc-only") {
      const bad = allowed.filter((pat) => !isDocOnlyPath(pat));
      if (bad.length > 0) {
        return {
          status: "invalid",
          reason: `doc-only 模式只允许 docs/、.agents/ 或根目录 *.md，禁止声明：${bad.join(", ")}`,
        };
      }
    }
    return { status: "ok", scope: parsed, allowed };
  } catch (error) {
    return { status: "invalid", reason: `不是合法 JSON：${error instanceof Error ? error.message : String(error)}` };
  }
}

const TEMPLATE_NOTE = "允许面按「最小必要」声明；目录用 dir/ 或 dir/**；越界改动必须回退，或经用户确认后扩展并说明理由";

function writeScopeTemplate(scopePath, { root = ROOT, docOnly = false } = {}) {
  const template = {
    task: "（一句话任务标题）",
    ...(docOnly ? { mode: "doc-only" } : {}),
    allowed: [docOnly ? "docs/…本任务仅允许改动的文档路径（如 docs/features/**）" : "src/…本任务允许改动的文件或目录"],
    baseline: captureBaseline(root),
    note: TEMPLATE_NOTE,
  };
  mkdirSync(dirname(scopePath), { recursive: true });
  writeFileSync(scopePath, `${JSON.stringify(template, null, 2)}\n`, "utf8");
  return template;
}

// ---------- 自检 ----------
function selftest() {
  const failures = [];
  const expectMatch = (path, pattern, expected) => {
    const actual = matchesPattern(path, pattern);
    if (actual !== expected) {
      failures.push(`matchesPattern(${JSON.stringify(path)}, ${JSON.stringify(pattern)}) = ${actual}，期望 ${expected}`);
    }
  };

  expectMatch("src/main/engine/SessionManager.ts", "src/main/engine/**", true);
  expectMatch("src/main/engine/deep/nested/x.ts", "src/main/engine/**", true);
  expectMatch("src/main/engine/SessionManager.ts", "src/main/engine/", true);
  expectMatch("src/main/engine/SessionManager.ts", "src/main/engine", true);
  expectMatch("src/main/engine/SessionManager.ts", "src/main/engine/*.ts", true);
  expectMatch("src/main/engine/deep/x.ts", "src/main/engine/*.ts", false);
  expectMatch("src/renderer/src/App.tsx", "src/main/**", false);
  // 非 ASCII 路径/通配符按字面匹配（曾把示例里的「文档目录」当真值断言成英文路径 → 自检恒红）
  expectMatch("docs/features/index.md", "docs/*/*.md", true);
  expectMatch("文档目录/功能.md", "文档目录*/*.md", true);
  expectMatch("docs/features/index.md", "文档目录*/*.md", false);
  expectMatch("a.ts", "?.ts", true);
  expectMatch("abc.ts", "?.ts", false);
  expectMatch("Package.JSON", "package.json", true);
  expectMatch("scripts/dist.mjs.bak", "scripts/dist.mjs", false);
  expectMatch("a+b.ts", "a+b.ts", true);
  expectMatch("axb.ts", "a+b.ts", false);
  expectMatch("src/main/engine/SessionManager.ts", "src/main/engine/**/x.ts", false);

  const evaluation = evaluateChanges(
    [
      { path: "src/main/engine/A.ts", status: "M" },
      { path: "mobile/src/App.tsx", status: "??" },
    ],
    ["src/main/engine/**"],
  );
  if (evaluation.covered.length !== 1 || evaluation.violations.length !== 1) {
    failures.push(`evaluateChanges 结果异常：covered=${evaluation.covered.length} violations=${evaluation.violations.length}`);
  }
  if (evaluation.violations[0]?.path !== "mobile/src/App.tsx") {
    failures.push(`evaluateChanges 越界名单异常：${JSON.stringify(evaluation.violations)}`);
  }

  const unchangedBaseline = applyBaseline(
    [
      { path: "package.json", status: "M" },
      { path: "brand-new.ts", status: "??" },
    ],
    { "package.json": fingerprint("package.json") },
  );
  if (unchangedBaseline.length !== 1 || unchangedBaseline[0]?.path !== "brand-new.ts") {
    failures.push(`applyBaseline 应忽略基线中未变化的既有改动：${JSON.stringify(unchangedBaseline)}`);
  }
  const driftedBaseline = applyBaseline([{ path: "package.json", status: "M" }], { "package.json": "<stale>" });
  if (driftedBaseline.length !== 1 || driftedBaseline[0]?.path !== "package.json") {
    failures.push(`applyBaseline 应保留基线后被再次修改的文件：${JSON.stringify(driftedBaseline)}`);
  }

  // 会话隔离：不同会话必须派生不同声明文件，且无标识时回落历史路径
  const scopeA = defaultScopeFile({ CODEX_SESSION_ID: "session-aaa" });
  const scopeB = defaultScopeFile({ CODEX_SESSION_ID: "session-bbb" });
  if (scopeA === scopeB) failures.push(`defaultScopeFile 未按会话隔离：${scopeA}`);
  if (scopeA !== ".dev/scope-session-session-aaa.json") failures.push(`defaultScopeFile 命名异常：${scopeA}`);
  // 回落路径钉字面量：若只与常量自身比较，改常量时断言会一起漂移（同义反复）。
  if (defaultScopeFile({}) !== ".dev/scope.json") failures.push(`无会话标识应回落 .dev/scope.json：${defaultScopeFile({})}`);
  if (LEGACY_SCOPE_FILE !== ".dev/scope.json") failures.push(`历史共享路径常量被改动：${LEGACY_SCOPE_FILE}`);
  if (sessionIdFrom({}) !== null) failures.push("sessionIdFrom 在无会话标识时应返回 null");
  if (sessionIdFrom({ CODEX_THREAD_ID: "thread-1" })?.key !== "CODEX_THREAD_ID") failures.push("sessionIdFrom 未回落到 CODEX_THREAD_ID");
  if (sessionIdFrom({ CYBERSLOTS_SESSION_ID: "cs-1" })?.id !== "cs-1") failures.push("sessionIdFrom 未回落到 CYBERSLOTS_SESSION_ID");
  // DSH（DeepSeek Harness）：本仓当前实际运行环境；契约 368 文本仍列 3 键属文档债。
  const dshSession = sessionIdFrom({ DSH_SESSION_ID: "dsh-aaa" });
  if (dshSession?.key !== "DSH_SESSION_ID" || dshSession?.id !== "dsh-aaa") {
    failures.push(`sessionIdFrom 未识别 DSH_SESSION_ID：${JSON.stringify(dshSession)}`);
  }
  if (defaultScopeFile({ DSH_SESSION_ID: "dsh-aaa" }) !== ".dev/scope-session-dsh-aaa.json") {
    failures.push(`DSH 会话未派生专属声明：${defaultScopeFile({ DSH_SESSION_ID: "dsh-aaa" })}`);
  }
  // 优先级：Codex 两键 > DSH；DSH 若被插到 Codex 两键之间，这两条同时钉住。
  if (sessionIdFrom({ CODEX_SESSION_ID: "cx", DSH_SESSION_ID: "dsh" })?.key !== "CODEX_SESSION_ID") {
    failures.push("同时存在 CODEX_SESSION_ID 与 DSH_SESSION_ID 时应取 CODEX_SESSION_ID");
  }
  if (sessionIdFrom({ CODEX_THREAD_ID: "th", DSH_SESSION_ID: "dsh" })?.key !== "CODEX_THREAD_ID") {
    failures.push("同时存在 CODEX_THREAD_ID 与 DSH_SESSION_ID 时应取 CODEX_THREAD_ID");
  }
  // 共存：DSH 是 agent 自己的 harness 会话，声明跟 agent 会话走，优先于父应用会话。
  if (sessionIdFrom({ DSH_SESSION_ID: "dsh", CYBERSLOTS_SESSION_ID: "cs" })?.key !== "DSH_SESSION_ID") {
    failures.push("同时存在 DSH_SESSION_ID 与 CYBERSLOTS_SESSION_ID 时应取 DSH_SESSION_ID");
  }
  const unsafeA = sessionIdFrom({ CODEX_SESSION_ID: "a/b:c" });
  const unsafeB = sessionIdFrom({ CODEX_SESSION_ID: "a/b:d" });
  if (!unsafeA || !/^[0-9a-f]{12}$/u.test(unsafeA.id)) failures.push(`非法字符会话标识未退化为短哈希：${JSON.stringify(unsafeA)}`);
  if (!unsafeA || !unsafeB || unsafeA.id === unsafeB.id) failures.push("短哈希退化后不同会话仍无法区分");

  // 契约 368：DSH 的 DSH_SESSION_ID 是 agent 粒度，但 harness 只注入这一个键
  // （deepseek-harness/packages/terminal/terminal-bash/src/index.ts:73），没有父会话标识；
  // 因此不得采用未登记/无注入方的推测键（曾误加 DSH_PARENT_SESSION_ID 自动回落）。
  const dshWithUnknownParent = { DSH_SESSION_ID: "dsh-child", DSH_PARENT_SESSION_ID: "dsh-parent" };
  if (defaultScopeFile(dshWithUnknownParent) !== ".dev/scope-session-dsh-child.json") {
    failures.push(`未登记的父会话键不得参与声明派生：${defaultScopeFile(dshWithUnknownParent)}`);
  }
  const dshTarget = resolveScopeTarget({ DSH_SESSION_ID: "dsh-child" });
  if (dshTarget.source !== "session" || dshTarget.path !== ".dev/scope-session-dsh-child.json") {
    failures.push(`DSH 会话来源/路径异常：${JSON.stringify(dshTarget)}`);
  }
  const dshFields = targetFields(dshTarget);
  if (dshFields.sessionKey !== "DSH_SESSION_ID" || dshFields.sessionId !== "dsh-child" || dshFields.scopeSource !== "session") {
    failures.push(`targetFields 未暴露 DSH 会话/来源：${JSON.stringify(dshFields)}`);
  }

  // missing-scope 文案（AGENTS.md「开工先 --init」/ spec §3.2 W2.4）：顶层 DSH 必须给
  // --init；默认路径缺失时不得把其他会话的声明列为候选（契约 368 跨会话污染）；子代理
  // 路径只能靠 --scope 逃生口表达（工具无法机械判定子代理身份）。
  const dshTopMissing = missingScopeLines({
    scopeFile: ".dev/scope-session-dsh-top.json",
    sessionKey: "DSH_SESSION_ID",
    sessionId: "dsh-top",
    scopeSource: "session",
    candidates: [".dev/scope-session-other-session.json"],
  });
  if (!dshTopMissing.some((line) => line.includes("--init"))) {
    failures.push("顶层 DSH 的声明缺失提示必须保留 --init（AGENTS.md 开工先 --init / spec W2.4）");
  }
  if (dshTopMissing.some((line) => line.includes("scope-session-other-session.json"))) {
    failures.push("顶层 DSH 不得把其他会话的声明文件列为候选（契约 368 跨会话污染）");
  }
  if (!dshTopMissing.some((line) => line.includes("--scope"))) {
    failures.push("DSH 声明缺失提示缺少子代理复用父声明的 --scope 逃生口");
  }
  const plainMissing = missingScopeLines({ scopeFile: ".dev/scope.json", sessionKey: null, scopeSource: "legacy", candidates: [] });
  if (!plainMissing.some((line) => line.includes("--init"))) failures.push("非 DSH 会话的声明缺失提示应保留 --init");
  if (plainMissing.some((line) => line.includes("--scope"))) failures.push("非 DSH 会话的缺失提示不应混入 DSH 子代理说明");

  // 显式 --scope 指错文件：此时才给候选（其他会话的声明），且必须标注「勿直接采用」。
  const explicitMissing = missingScopeLines({
    scopeFile: ".dev/scope-session-parent.json",
    sessionKey: "DSH_SESSION_ID",
    scopeSource: "explicit",
    candidates: [".dev/scope-session-parent.json"],
  });
  if (!explicitMissing.some((line) => line.includes("--init"))) failures.push("显式 --scope 缺失提示也应给出 --init");
  if (!explicitMissing.some((line) => line.includes("scope-session-parent.json"))) {
    failures.push("显式 --scope 指错文件时应列出候选声明文件");
  }
  if (!explicitMissing.some((line) => line.includes("勿直接采用"))) {
    failures.push("候选声明文件必须标注「勿直接采用」（契约 368）");
  }
  // 出口闸门：默认派生路径缺失时 candidates 必须为空（顶层不列他人声明）。
  if (scopeCandidatesFor("session").length !== 0) failures.push("默认会话路径缺失时不得生成候选声明清单");
  if (scopeCandidatesFor("legacy").length !== 0) failures.push("无会话标识回落时不得生成候选声明清单");

  // 候选清单：只认声明文件、按修改时间倒序、limit 生效。
  const candidatesDir = mkdtempSync(resolve(os.tmpdir(), "scope-candidates-"));
  try {
    writeFileSync(resolve(candidatesDir, "scope-session-old.json"), "{}");
    writeFileSync(resolve(candidatesDir, "scope-session-new.json"), "{}");
    writeFileSync(resolve(candidatesDir, "notes.txt"), "");
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(resolve(candidatesDir, "scope-session-old.json"), oldTime, oldTime);
    const candidates = listScopeCandidates(candidatesDir, 1);
    if (candidates.length !== 1 || !candidates[0].endsWith("scope-session-new.json")) {
      failures.push(`候选声明文件排序/过滤异常：${JSON.stringify(candidates)}`);
    }
  } finally {
    rmSync(candidatesDir, { recursive: true, force: true });
  }

  // P0 主工作树拒绝代码型会话 --init（只放行显式 --doc-only；worktree 正常放行）
  const mainRepo = mkdtempSync(resolve(os.tmpdir(), "scope-main-"));
  const linkedWt = resolve(mainRepo, "..", `scope-wt-${Date.now()}`);
  try {
    gitIn(mainRepo, ["init", "-b", "main"]);
    gitIn(mainRepo, ["config", "user.email", "selftest@example.com"]);
    gitIn(mainRepo, ["config", "user.name", "Selftest"]);
    writeFileSync(resolve(mainRepo, "README.md"), "init\n");
    gitIn(mainRepo, ["add", "-A"]);
    gitIn(mainRepo, ["commit", "-m", "chore: seed"]);
    gitIn(mainRepo, ["worktree", "add", linkedWt, "-b", "feat/wt"]);

    if (!isMainWorktreeDir(mainRepo)) failures.push("isMainWorktreeDir 未识别临时主工作树");
    if (isMainWorktreeDir(linkedWt)) failures.push("isMainWorktreeDir 误把 linked worktree 判为主工作树");

    const initMainCode = runScopeGuard({ root: mainRepo, argv: ["--init"], env: { CODEX_SESSION_ID: "s1" }, quiet: true });
    if (initMainCode !== 2) failures.push(`主工作树代码型 --init 必须被拒绝（exit 2），实际 ${initMainCode}`);

    const initMainDoc = runScopeGuard({ root: mainRepo, argv: ["--init", "--doc-only"], env: { CODEX_SESSION_ID: "s1" }, quiet: true });
    if (initMainDoc !== 0) failures.push(`主工作树 --init --doc-only 应成功，实际 ${initMainDoc}`);

    const docScopePath = resolve(mainRepo, ".dev/scope-session-s1.json");
    const docScope = JSON.parse(readFileSync(docScopePath, "utf8"));
    docScope.allowed = ["src/**"];
    writeFileSync(docScopePath, JSON.stringify(docScope));
    const checkNonDocAllowed = runScopeGuard({ root: mainRepo, argv: [], env: { CODEX_SESSION_ID: "s1" }, quiet: true });
    if (checkNonDocAllowed !== 2) failures.push(`doc-only 声明允许源码路径必须被拒（exit 2），实际 ${checkNonDocAllowed}`);

    const initWt = runScopeGuard({ root: linkedWt, argv: ["--init"], env: { CODEX_SESSION_ID: "s2" }, quiet: true });
    if (initWt !== 0) failures.push(`linked worktree 内 --init 应成功，实际 ${initWt}`);
  } finally {
    rmSync(linkedWt, { recursive: true, force: true });
    rmSync(mainRepo, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error("[scope-guard] 自检失败：");
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log("[scope-guard] 自检通过：模式匹配、改动评估、基线过滤、主工作树拒代码 --init 与会话路径隔离全部符合预期");
}

// ---------- 主流程 ----------
function report(result, { json, quiet = false }) {
  if (quiet) return;
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const lines = [];
  if (result.sessionKey) lines.push(`[scope-guard] 会话标识：${result.sessionKey}（${result.sessionId}）`);
  if (result.status === "pass" || result.status === "violations") lines.push(`[scope-guard] 声明文件：${result.scopeFile}`);
  if (result.status === "pass") {
    lines.push(`[scope-guard] 改动面检查通过：${result.changed.length} 个本任务改动全部在允许面内`);
    if (result.ignoredByBaseline > 0) lines.push(`  （另忽略 ${result.ignoredByBaseline} 个声明前就已存在的既有改动）`);
    for (const change of result.changed) lines.push(`  ${change.status.padEnd(2)} ${change.path}`);
  } else if (result.status === "violations") {
    lines.push(`[scope-guard] 发现 ${result.violations.length} 个越界改动（不在 allowed 内）：`);
    for (const change of result.violations) lines.push(`  ${change.status.padEnd(2)} ${change.path}`);
    lines.push(`处理：回退这些改动，或经用户确认后把对应路径补进 ${result.scopeFile} 的 allowed 并说明理由，然后重跑。`);
    lines.push("若某项实为他会话的在途改动，只许点名归属，严禁回退或改写。");
  } else if (result.status === "missing-scope") {
    for (const line of missingScopeLines(result)) lines.push(line);
  } else {
    lines.push(`[scope-guard] 声明文件 ${result.scopeFile} 非法：${result.reason}`);
  }
  console.log(lines.join("\n"));
}

export function runScopeGuard({ root = ROOT, argv: cliArgv = argv, env = process.env, quiet = false } = {}) {
  const flag = (name) => cliArgv.includes(name);
  const opt = (name) => {
    const index = cliArgv.indexOf(name);
    return index >= 0 && index + 1 < cliArgv.length ? cliArgv[index + 1] : null;
  };

  if (flag("--help") || flag("-h")) {
    if (!quiet) console.log(HELP);
    return 0;
  }
  if (flag("--selftest")) {
    selftest();
    return process.exitCode === 1 ? 1 : 0;
  }

  const json = flag("--json");
  const warnOnly = flag("--warn");
  const explicitScope = opt("--scope");
  const target = resolveScopeTarget(env);
  const scopePath = resolve(root, explicitScope ?? target.path);
  const scopeSource = explicitScope ? "explicit" : target.source;
  if (!explicitScope && target.source === "legacy" && !quiet) {
    console.error(`[scope-guard] 警告：未检测到会话标识（${SESSION_ENV_KEYS.join(" / ")}），已回落到历史共享路径 ${LEGACY_SCOPE_FILE}；多会话并发会互相覆盖，请用 --scope <file> 指定专属声明文件。`);
  }

  if (flag("--init")) {
    const docOnly = flag("--doc-only");
    if (isMainWorktreeDir(root) && !docOnly) {
      if (!quiet) {
        console.error("[scope-guard] 拒绝在主工作树初始化改动面声明（P0 硬边界：代码型会话必须在独立 git worktree 中开展）：");
        console.error("  git worktree add .dev/worktrees/<topic> -b feat/<topic>");
        console.error("  若确属纯文档会话（仅修改 docs/、.agents/ 或根目录 *.md），请显式传入 --doc-only。");
      }
      return 2;
    }
    if (existsSync(scopePath) && !flag("--force")) {
      if (!quiet) console.log(`[scope-guard] ${scopeFileLabel(scopePath, root)} 已存在；如需重置请加 --force（会丢失现有 allowed 与基线）`);
      return 0;
    }
    const template = writeScopeTemplate(scopePath, { root, docOnly });
    const who = target.session ? `（会话标识 ${target.session.key}）` : "";
    if (!quiet) {
      console.log(`[scope-guard] 已生成 ${scopeFileLabel(scopePath, root)}${who}${docOnly ? " [doc-only]" : ""}：请填写 task 与 allowed（当前基线快照 ${Object.keys(template.baseline).length} 项）`);
    }
    return 0;
  }

  if (flag("--refresh-baseline")) {
    const current = readScope(scopePath);
    if (current.status !== "ok") {
      report(
        {
          kind: "scope-guard",
          status: current.status === "missing" ? "missing-scope" : "invalid-scope",
          scopeFile: scopeFileLabel(scopePath, root),
          ...targetFields(target, scopeSource),
          candidates: current.status === "missing" ? scopeCandidatesFor(scopeSource, root) : [],
          reason: current.reason,
        },
        { json, quiet },
      );
      return warnOnly ? 0 : 2;
    }
    current.scope.baseline = captureBaseline(root);
    writeFileSync(scopePath, `${JSON.stringify(current.scope, null, 2)}\n`, "utf8");
    if (!quiet) console.log(`[scope-guard] ${scopeFileLabel(scopePath, root)} 基线已刷新：${Object.keys(current.scope.baseline).length} 项`);
    return 0;
  }

  const loaded = readScope(scopePath);
  if (loaded.status !== "ok") {
    report(
      {
        kind: "scope-guard",
        status: loaded.status === "missing" ? "missing-scope" : "invalid-scope",
        scopeFile: scopeFileLabel(scopePath, root),
        ...targetFields(target, scopeSource),
        candidates: loaded.status === "missing" ? scopeCandidatesFor(scopeSource, root) : [],
        reason: loaded.status === "missing" ? "未找到声明文件" : loaded.reason,
      },
      { json, quiet },
    );
    return warnOnly ? 0 : 2;
  }

  const base = opt("--base");
  const allChanges = collectChanges(base, root);
  const checkedChanges = base ? allChanges : applyBaseline(allChanges, loaded.scope.baseline, root);
  const { covered, violations } = evaluateChanges(checkedChanges, loaded.allowed);
  if (loaded.scope.mode === "doc-only") {
    for (const c of [...covered]) {
      if (!isDocOnlyPath(c.path)) {
        covered.splice(covered.indexOf(c), 1);
        violations.push({ ...c, status: `${c.status}(non-doc)` });
      }
    }
  }
  const result = {
    kind: "scope-guard",
    status: violations.length > 0 ? "violations" : "pass",
    scopeFile: scopeFileLabel(scopePath, root),
    ...targetFields(target, scopeSource),
    task: typeof loaded.scope.task === "string" ? loaded.scope.task : "",
    base: base ?? null,
    allowed: loaded.allowed,
    changed: covered,
    violations,
    ignoredByBaseline: base ? 0 : allChanges.length - checkedChanges.length,
  };
  report(result, { json, quiet });
  if (violations.length === 0) return 0;
  return warnOnly ? 0 : 1;
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  process.exitCode = runScopeGuard();
}
