#!/usr/bin/env node
/**
 * scope-guard — 改动面边界守门（防「改 A 顺手改坏 B」）。
 *
 * 开工时把本次任务的允许改动面写进 .dev/scope.json（`--init` 生成模板并同时
 * 快照当前脏工作区基线）；收尾执行 `npm run scope:check`：
 *
 *   1. 枚举当前脏工作区（含未跟踪文件与重命名两侧）；
 *   2. 用基线指纹过滤掉「进入本任务之前就已存在的改动」，只保留声明之后新增/变化的文件；
 *   3. 逐一匹配 allowed 模式（支持 `dir/`、`dir/**`、`*`、`?`，大小写不敏感）；
 *   4. 出现允许面之外的改动即非零退出，并逐条列出（含 git 状态码）。
 *
 * 用法：
 *   node scripts/scope-guard.mjs                     # 用 .dev/scope.json 检查（收尾必跑）
 *   node scripts/scope-guard.mjs --init              # 生成声明模板 + 基线快照（已有则拒绝覆盖）
 *   node scripts/scope-guard.mjs --refresh-baseline  # 只刷新基线（提交里程碑/确认既有脏改动后）
 *   node scripts/scope-guard.mjs --base <ref>        # 改按「相对某提交的全部改动」检查（忽略基线）
 *   node scripts/scope-guard.mjs --scope <file>      # 指定声明文件（默认 .dev/scope.json）
 *   node scripts/scope-guard.mjs --warn              # 只告警不失败（exit 0），用于软检查
 *   node scripts/scope-guard.mjs --json              # 机器可读输出
 *   node scripts/scope-guard.mjs --selftest          # 匹配器与评估逻辑自检
 *   node scripts/scope-guard.mjs --help
 *
 * 退出码：0 = 通过（或 --warn）；1 = 存在越界改动；2 = 声明缺失/非法。
 * 约定：.dev/ 已被 .gitignore 忽略，声明文件与基线不进入版本库。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_SCOPE_FILE = ".dev/scope.json";
const MISSING_FINGERPRINT = "<missing>";

const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(name);
const optionValue = (name) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : null;
};

const HELP = `scope-guard — 改动面边界守门（见 AGENTS.md「改动边界（强制）」）

用法：
  node scripts/scope-guard.mjs                     # 用 .dev/scope.json 检查（收尾必跑）
  node scripts/scope-guard.mjs --init              # 生成声明模板 + 基线快照
  node scripts/scope-guard.mjs --refresh-baseline  # 只刷新基线（不重置 allowed）
  node scripts/scope-guard.mjs --base <ref>        # 相对某提交检查全部改动（忽略基线）
  node scripts/scope-guard.mjs --scope <file>      # 指定声明文件
  node scripts/scope-guard.mjs --warn              # 只告警不失败
  node scripts/scope-guard.mjs --json              # 机器可读输出
  node scripts/scope-guard.mjs --selftest          # 自检

声明文件格式（.dev/scope.json）：
  {
    "task": "一句话任务标题",
    "allowed": ["src/renderer/src/components/Foo.tsx", "scripts/**"],
    "baseline": { "src/main/A.ts": "<git blob sha1>" },
    "note": "允许面按最小必要声明；越界必须回退或经用户确认后扩展"
  }

匹配规则：「dir/」与「dir」（无通配符）按目录前缀；「*」只跨单层目录，「**」跨多层；
「?」匹配单字符；比较不区分大小写；「allowed」之外的改动即越界。`;

// ---------- 工具 ----------
function git(args, { allowFailure = false } = {}) {
  const result = spawnSync("git", args, { cwd: ROOT, encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  if (!allowFailure && result.status !== 0) {
    const detail = String(result.stderr || "").trim() || `exit=${result.status}`;
    throw new Error(`git ${args.join(" ")} 失败: ${detail}`);
  }
  return result.status === 0 ? String(result.stdout || "") : "";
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
function collectChanges(base = null) {
  const changes = new Map();
  const add = (rawPath, status) => {
    const cleaned = String(rawPath ?? "").trim().replace(/^"|"$/gu, "");
    if (!cleaned) return;
    const key = normalizePath(cleaned);
    if (!changes.has(key)) changes.set(key, { path: cleaned.replace(/\\/gu, "/"), status: status || "M" });
  };

  if (base) {
    for (const line of git(["diff", "--name-status", base]).split(/\r?\n/u)) {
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
    for (const line of git(["status", "--porcelain"]).split(/\r?\n/u)) {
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

  for (const line of git(["ls-files", "--others", "--exclude-standard"]).split(/\r?\n/u)) {
    if (line.trim()) add(line, "??");
  }

  return [...changes.values()].sort((left, right) => left.path.localeCompare(right.path));
}

/** 进程内 sha1 指纹：快照与核对都不依赖逐文件 spawn git，几十毫秒即可完成全量基线。 */
function fingerprint(relativePath) {
  try {
    const buffer = readFileSync(resolve(ROOT, relativePath));
    return createHash("sha1").update(buffer).digest("hex");
  } catch {
    return MISSING_FINGERPRINT;
  }
}

function captureBaseline() {
  const baseline = {};
  for (const change of collectChanges()) baseline[change.path] = fingerprint(change.path);
  return baseline;
}

function applyBaseline(changes, baseline) {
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
    if (recorded !== fingerprint(change.path)) tracked.push(change);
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
    return { status: "ok", scope: parsed, allowed };
  } catch (error) {
    return { status: "invalid", reason: `不是合法 JSON：${error instanceof Error ? error.message : String(error)}` };
  }
}

const TEMPLATE_NOTE = "允许面按「最小必要」声明；目录用 dir/ 或 dir/**；越界改动必须回退，或经用户确认后扩展并说明理由";

function writeScopeTemplate(scopePath) {
  const template = {
    task: "（一句话任务标题）",
    allowed: ["src/…本任务允许改动的文件或目录"],
    baseline: captureBaseline(),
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
  expectMatch("docs/features/index.md", "文档目录*/*.md", true);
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

  if (failures.length > 0) {
    console.error("[scope-guard] 自检失败：");
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log("[scope-guard] 自检通过：模式匹配、改动评估、基线过滤全部符合预期");
}

// ---------- 主流程 ----------
function report(result, { json }) {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const lines = [];
  if (result.status === "pass") {
    lines.push(`[scope-guard] 改动面检查通过：${result.changed.length} 个本任务改动全部在允许面内`);
    if (result.ignoredByBaseline > 0) lines.push(`  （另忽略 ${result.ignoredByBaseline} 个声明前就已存在的既有改动）`);
    for (const change of result.changed) lines.push(`  ${change.status.padEnd(2)} ${change.path}`);
  } else if (result.status === "violations") {
    lines.push(`[scope-guard] 发现 ${result.violations.length} 个越界改动（不在 allowed 内）：`);
    for (const change of result.violations) lines.push(`  ${change.status.padEnd(2)} ${change.path}`);
    lines.push("处理：回退这些改动，或经用户确认后把对应路径补进 .dev/scope.json 的 allowed 并说明理由，然后重跑。");
  } else if (result.status === "missing-scope") {
    lines.push(`[scope-guard] 未找到声明文件 ${result.scopeFile}：先声明本次任务的允许改动面`);
    lines.push("  node scripts/scope-guard.mjs --init   # 生成模板并快照当前脏工作区基线");
    lines.push("  规则见 AGENTS.md「改动边界（强制）」；软检查可加 --warn。");
  } else {
    lines.push(`[scope-guard] 声明文件 ${result.scopeFile} 非法：${result.reason}`);
  }
  console.log(lines.join("\n"));
}

function main() {
  if (hasFlag("--help") || hasFlag("-h")) {
    console.log(HELP);
    return 0;
  }
  if (hasFlag("--selftest")) {
    selftest();
    return process.exitCode === 1 ? 1 : 0;
  }

  const json = hasFlag("--json");
  const warnOnly = hasFlag("--warn");
  const scopePath = resolve(ROOT, optionValue("--scope") ?? DEFAULT_SCOPE_FILE);

  if (hasFlag("--init")) {
    if (existsSync(scopePath) && !hasFlag("--force")) {
      console.log(`[scope-guard] ${scopePath} 已存在；如需重置请加 --force（会丢失现有 allowed 与基线）`);
      return 0;
    }
    const template = writeScopeTemplate(scopePath);
    console.log(`[scope-guard] 已生成 ${scopePath}：请填写 task 与 allowed（当前基线快照 ${Object.keys(template.baseline).length} 项）`);
    return 0;
  }

  if (hasFlag("--refresh-baseline")) {
    const current = readScope(scopePath);
    if (current.status !== "ok") {
      report({ kind: "scope-guard", status: current.status === "missing" ? "missing-scope" : "invalid-scope", scopeFile: scopePath, reason: current.reason }, { json });
      return warnOnly ? 0 : 2;
    }
    current.scope.baseline = captureBaseline();
    writeFileSync(scopePath, `${JSON.stringify(current.scope, null, 2)}\n`, "utf8");
    console.log(`[scope-guard] 基线已刷新：${Object.keys(current.scope.baseline).length} 项`);
    return 0;
  }

  const loaded = readScope(scopePath);
  if (loaded.status !== "ok") {
    report(
      {
        kind: "scope-guard",
        status: loaded.status === "missing" ? "missing-scope" : "invalid-scope",
        scopeFile: scopePath,
        reason: loaded.status === "missing" ? "未找到声明文件" : loaded.reason,
      },
      { json },
    );
    return warnOnly ? 0 : 2;
  }

  const base = optionValue("--base");
  const allChanges = collectChanges(base);
  const checkedChanges = base ? allChanges : applyBaseline(allChanges, loaded.scope.baseline);
  const { covered, violations } = evaluateChanges(checkedChanges, loaded.allowed);
  const result = {
    kind: "scope-guard",
    status: violations.length > 0 ? "violations" : "pass",
    scopeFile: scopePath,
    task: typeof loaded.scope.task === "string" ? loaded.scope.task : "",
    base: base ?? null,
    allowed: loaded.allowed,
    changed: covered,
    violations,
    ignoredByBaseline: base ? 0 : allChanges.length - checkedChanges.length,
  };
  report(result, { json });
  if (violations.length === 0) return 0;
  return warnOnly ? 0 : 1;
}

process.exitCode = main();
