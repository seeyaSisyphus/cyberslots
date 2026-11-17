#!/usr/bin/env node
/**
 * reference-transaction git hook — P0 硬闸门：
 * `refs/heads/main` 只能前进到经过 `scripts/land.mjs` 写入合规回执的 SHA。
 * 应用自带「合流」的 ff 路径（merge --ff-only / update-ref CAS）天然经本钩子校验。
 *
 * 旁路：设置环境变量 `CS_LAND_BYPASS_REASON="<明确理由>"` 放行并追加记账到
 * `<git-common-dir>/cs-land-bypass.jsonl`。
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveGitCommonDir } from '../lib/gitTrailers.mjs';

const ZERO_SHA = '0000000000000000000000000000000000000000';
const CODE_FILE_RE = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/u;

export function receiptsDir(gitCommonDir) {
  return path.join(gitCommonDir, 'cs-land-receipts');
}

export function receiptPath(gitCommonDir, sha) {
  return path.join(receiptsDir(gitCommonDir), `${sha}.json`);
}

export function bypassLogPath(gitCommonDir) {
  return path.join(gitCommonDir, 'cs-land-bypass.jsonl');
}

function hasPassingCheck(checks, name) {
  return checks.some((c) => c && c.name === name && c.ok === true);
}

/**
 * 严格核验合入回执（防止伪造空回执 / 跳过静态门禁 / 过时 baseSha 绕过）：
 *   1. version === 1、passed === true、sha === newSha
 *   2. baseBranch === 'main'
 *   3. 当 oldSha 非零时，baseSha === oldSha（确保 main 前进期间未漏合新提交）
 *   4. checks 中无失败项，且必含 ci-static === ok
 *   5. 若改动含代码文件或标记 requiresVitestRelated，必含 vitest-related === ok
 *   6. 若命中 seamPacks，对应 seam-packs-vitest / seam-script:* 必全部 ok
 *   7. 若标记 requiresLoadSensitive，必存在 loadSensitiveReport
 */
export function validateReceipt(parsed, { newSha, oldSha, expectedBranch = 'main' }) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: '回执不是合法 JSON 对象' };
  }
  if (parsed.version !== 1) return { ok: false, reason: `不支持的回执版本：${String(parsed.version)}` };
  if (parsed.passed !== true) return { ok: false, reason: '回执 passed 不为 true' };
  if (parsed.sha !== newSha) return { ok: false, reason: `回执 sha 不匹配（期望 ${newSha}，实际 ${String(parsed.sha)}）` };
  if (parsed.baseBranch !== expectedBranch) {
    return { ok: false, reason: `回执 baseBranch 不匹配（期望 ${expectedBranch}，实际 ${String(parsed.baseBranch)}）` };
  }
  if (oldSha && oldSha !== ZERO_SHA && parsed.baseSha !== oldSha) {
    return {
      ok: false,
      reason: `回执 baseSha 已过期（main 当前 ${oldSha.slice(0, 12)}，回执基于 ${String(parsed.baseSha ?? 'missing').slice(0, 12)}，请重跑 scripts/land.mjs）`,
    };
  }
  if (!Array.isArray(parsed.checks)) {
    return { ok: false, reason: '回执缺少 checks 数组' };
  }
  if (parsed.checks.some((c) => !c || c.ok !== true)) {
    return { ok: false, reason: '回执包含未通过的检查项' };
  }
  if (!hasPassingCheck(parsed.checks, 'ci-static')) {
    return { ok: false, reason: '回执缺少必跑项 ci-static' };
  }

  const changedFiles = Array.isArray(parsed.changedFiles) ? parsed.changedFiles : [];
  const needsVitest =
    parsed.requiresVitestRelated === true || changedFiles.some((f) => CODE_FILE_RE.test(String(f)));
  if (needsVitest && !hasPassingCheck(parsed.checks, 'vitest-related')) {
    return { ok: false, reason: '代码改动回执缺少必跑项 vitest-related' };
  }

  const seamPacks = Array.isArray(parsed.seamPacks) ? parsed.seamPacks : [];
  let expectsSeamVitest = false;
  for (const pack of seamPacks) {
    if (!pack || typeof pack !== 'object') return { ok: false, reason: '回执 seamPacks 条目非法' };
    if ((pack.vitestCount ?? 0) > 0) expectsSeamVitest = true;
    for (const sc of pack.scripts ?? []) {
      if (!hasPassingCheck(parsed.checks, `seam-script:${sc}`)) {
        return { ok: false, reason: `回执缺少命中的接缝脚本检查 seam-script:${sc}` };
      }
    }
  }
  if (expectsSeamVitest && !hasPassingCheck(parsed.checks, 'seam-packs-vitest')) {
    return { ok: false, reason: '回执缺少命中的接缝测试包检查 seam-packs-vitest' };
  }

  if (parsed.requiresLoadSensitive === true) {
    if (!Array.isArray(parsed.loadSensitiveReport) || parsed.loadSensitiveReport.length === 0) {
      return { ok: false, reason: '回执缺少负载敏感隔离报告 loadSensitiveReport' };
    }
  }

  return { ok: true };
}

export function readValidReceipt(gitCommonDir, newSha, oldSha = undefined, expectedBranch = 'main') {
  if (!newSha || newSha === ZERO_SHA) return { ok: false, reason: '目标 SHA 无效' };
  const p = receiptPath(gitCommonDir, newSha);
  if (!existsSync(p)) return { ok: false, reason: '缺少 scripts/land.mjs 合入回执' };
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    const check = validateReceipt(parsed, { newSha, oldSha, expectedBranch });
    if (!check.ok) return { ok: false, reason: check.reason };
    return { ok: true, receipt: parsed };
  } catch (err) {
    return { ok: false, reason: `回执 JSON 解析失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

export function appendBypassRecord(gitCommonDir, record) {
  const logFile = bypassLogPath(gitCommonDir);
  mkdirSync(path.dirname(logFile), { recursive: true });
  appendFileSync(logFile, `${JSON.stringify(record)}\n`, 'utf8');
}

export function evaluateTransaction({ state, stdinText, gitCommonDir, env = process.env }) {
  if (state !== 'prepared') return { ok: true, checked: 0, bypassed: 0 };
  const lines = String(stdinText ?? '').split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
  let checked = 0;
  let bypassed = 0;
  const errors = [];

  for (const line of lines) {
    const parts = line.split(/\s+/u);
    if (parts.length < 3) continue;
    const [oldSha, newSha, refName] = parts;
    if (refName !== 'refs/heads/main') continue;
    if (oldSha === newSha && newSha !== ZERO_SHA) continue;
    checked += 1;

    if (newSha === ZERO_SHA) {
      const reason = String(env.CS_LAND_BYPASS_REASON ?? '').trim();
      if (!reason) {
        errors.push('禁止删除 refs/heads/main（如需紧急操作请设置 CS_LAND_BYPASS_REASON）');
        continue;
      }
      appendBypassRecord(gitCommonDir, {
        ts: new Date().toISOString(),
        hook: 'reference-transaction',
        ref: refName,
        oldSha,
        newSha,
        reason,
        user: env.USER || env.USERNAME || 'unknown',
      });
      bypassed += 1;
      continue;
    }

    const receiptRes = readValidReceipt(gitCommonDir, newSha, oldSha, 'main');
    if (receiptRes.ok) continue;

    const reason = String(env.CS_LAND_BYPASS_REASON ?? '').trim();
    if (reason) {
      appendBypassRecord(gitCommonDir, {
        ts: new Date().toISOString(),
        hook: 'reference-transaction',
        ref: refName,
        oldSha,
        newSha,
        reason,
        receiptFailure: receiptRes.reason,
        user: env.USER || env.USERNAME || 'unknown',
      });
      bypassed += 1;
      continue;
    }

    errors.push(
      `[reference-transaction] 拒绝更新 refs/heads/main → ${newSha.slice(0, 12)}：${receiptRes.reason}。` +
        '请在会话 worktree 中运行 `node scripts/land.mjs`，或设置 `CS_LAND_BYPASS_REASON="<理由>"` 旁路并记账。',
    );
  }

  return { ok: errors.length === 0, checked, bypassed, errors };
}

function makeReceipt(sha, baseSha, overrides = {}) {
  return {
    version: 1,
    sha,
    baseBranch: 'main',
    baseSha,
    branch: 'feat/test',
    passed: true,
    changedFiles: ['src/shared/a.ts'],
    requiresVitestRelated: true,
    seamPacks: [],
    checks: [
      { name: 'ci-static', ok: true, durationMs: 10 },
      { name: 'vitest-related', ok: true, files: 1, durationMs: 10 },
    ],
    loadSensitiveReport: [],
    ...overrides,
  };
}

function selftest() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'cs-reftx-'));
  const fails = [];
  const assert = (cond, msg) => {
    if (!cond) fails.push(msg);
  };
  try {
    const shaA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const shaB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const shaC = 'cccccccccccccccccccccccccccccccccccccccc';
    const shaD = 'dddddddddddddddddddddddddddddddddddddddd';
    mkdirSync(receiptsDir(tmp), { recursive: true });

    // 1. 无回执更新 main → 必须拒
    const r1 = evaluateTransaction({
      state: 'prepared',
      stdinText: `${shaA} ${shaB} refs/heads/main\n`,
      gitCommonDir: tmp,
      env: {},
    });
    assert(!r1.ok, '无回执推进 refs/heads/main 必须被拒绝');

    // 2. 非 main 分支不受限
    const r2 = evaluateTransaction({
      state: 'prepared',
      stdinText: `${shaA} ${shaB} refs/heads/feat/x\n`,
      gitCommonDir: tmp,
      env: {},
    });
    assert(r2.ok, '非 main 分支不应被阻止');

    // 3. 写入完整合法回执 → 放行
    writeFileSync(receiptPath(tmp, shaB), JSON.stringify(makeReceipt(shaB, shaA)));
    const r3 = evaluateTransaction({
      state: 'prepared',
      stdinText: `${shaA} ${shaB} refs/heads/main\n`,
      gitCommonDir: tmp,
      env: {},
    });
    assert(r3.ok, `带有效回执应放行，实际：${r3.errors?.join('; ')}`);

    // 4. baseSha 过时（main 已被其他提交推进到 shaC）→ 必须拒
    const rStale = evaluateTransaction({
      state: 'prepared',
      stdinText: `${shaC} ${shaB} refs/heads/main\n`,
      gitCommonDir: tmp,
      env: {},
    });
    assert(!rStale.ok && rStale.errors[0].includes('baseSha'), 'baseSha 不匹配 oldSha 必须被拒绝');

    // 5. baseBranch 非 main → 必须拒
    writeFileSync(receiptPath(tmp, shaD), JSON.stringify(makeReceipt(shaD, shaA, { baseBranch: 'dev' })));
    const rBadBranch = evaluateTransaction({
      state: 'prepared',
      stdinText: `${shaA} ${shaD} refs/heads/main\n`,
      gitCommonDir: tmp,
      env: {},
    });
    assert(!rBadBranch.ok && rBadBranch.errors[0].includes('baseBranch'), 'baseBranch 非 main 必须被拒绝');

    // 6. 缺失 ci-static / 缺失 vitest-related / 缺失 seam-packs 检查 → 必须拒
    writeFileSync(
      receiptPath(tmp, shaD),
      JSON.stringify(makeReceipt(shaD, shaA, { checks: [{ name: 'vitest-related', ok: true }] })),
    );
    assert(
      !evaluateTransaction({ state: 'prepared', stdinText: `${shaA} ${shaD} refs/heads/main\n`, gitCommonDir: tmp, env: {} }).ok,
      '缺少 ci-static 的回执必须被拒绝',
    );
    writeFileSync(
      receiptPath(tmp, shaD),
      JSON.stringify(makeReceipt(shaD, shaA, { checks: [{ name: 'ci-static', ok: true }] })),
    );
    assert(
      !evaluateTransaction({ state: 'prepared', stdinText: `${shaA} ${shaD} refs/heads/main\n`, gitCommonDir: tmp, env: {} }).ok,
      '改动代码却缺少 vitest-related 的回执必须被拒绝',
    );
    writeFileSync(
      receiptPath(tmp, shaD),
      JSON.stringify(
        makeReceipt(shaD, shaA, {
          seamPacks: [{ id: 'remote-ipc-rpc-parity', hits: ['src/shared/ipc.ts'], vitestCount: 2, scripts: ['scripts/rpc-wire-parity-guard.mjs'] }],
        }),
      ),
    );
    assert(
      !evaluateTransaction({ state: 'prepared', stdinText: `${shaA} ${shaD} refs/heads/main\n`, gitCommonDir: tmp, env: {} }).ok,
      '命中 seamPacks 却缺少对应检查的回执必须被拒绝',
    );

    // 7. 删除 refs/heads/main 无旁路 → 必须拒
    assert(
      !evaluateTransaction({ state: 'prepared', stdinText: `${shaA} ${ZERO_SHA} refs/heads/main\n`, gitCommonDir: tmp, env: {} }).ok,
      '无旁路删除 main 必须被拒绝',
    );

    // 8. 旁路带理由 → 放行且落账
    const r4 = evaluateTransaction({
      state: 'prepared',
      stdinText: `${shaB} ${shaC} refs/heads/main\n`,
      gitCommonDir: tmp,
      env: { CS_LAND_BYPASS_REASON: 'emergency hotfix recovery', USER: 'tester' },
    });
    assert(r4.ok && r4.bypassed === 1 && existsSync(bypassLogPath(tmp)), '旁路带理由应放行并写入 cs-land-bypass.jsonl');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (fails.length) {
    for (const f of fails) console.error(`[reference-transaction selftest] FAIL: ${f}`);
    return 1;
  }
  console.log('[reference-transaction selftest] OK（无回执拒 / baseSha 与 baseBranch 核验 / 必跑项核验 / 删除拒 / 旁路记账）');
  return 0;
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    process.exit(selftest());
  }
  const state = args[0] ?? 'prepared';
  if (state !== 'prepared') process.exit(0);
  const stdinText = readFileSync(0, 'utf8');
  const gitCommonDir = resolveGitCommonDir(process.cwd());
  const res = evaluateTransaction({ state, stdinText, gitCommonDir, env: process.env });
  if (res.bypassed > 0) {
    console.error(`[reference-transaction] 警告：已通过 CS_LAND_BYPASS_REASON 旁路并记账 (${res.bypassed} 条)`);
  }
  if (!res.ok) {
    for (const err of res.errors) console.error(err);
    process.exit(1);
  }
}
