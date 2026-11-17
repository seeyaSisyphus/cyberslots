#!/usr/bin/env node
/**
 * commit-msg git hook — P0 提交信息与行为变更校验：
 *   1. fix 提交必须带 `Defect-Class:` 与 `Found-By:` trailers；
 *   2. 改动 `test/snapshots/.../expected.json` 必须带有效 `Behavior-Change:` trailer；
 *   3. P2 翻转/删除提交不得带 `expected.json` diff。
 *
 * 旁路：`CS_COMMIT_BYPASS_REASON="<理由>"`（追加记账到 `<git-common-dir>/cs-land-bypass.jsonl`）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveGitCommonDir, validateCommitPolicy } from '../lib/gitTrailers.mjs';
import { appendBypassRecord, bypassLogPath } from './reference-transaction.mjs';

function stagedFiles(cwd) {
  try {
    const out = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return out.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

export function checkCommitMessageFile(msgFile, cwd = process.cwd(), env = process.env) {
  const message = readFileSync(msgFile, 'utf8');
  const changedFiles = stagedFiles(cwd);
  const errors = validateCommitPolicy({ message, changedFiles });
  if (errors.length === 0) return { ok: true, errors: [] };

  const bypassReason = String(env.CS_COMMIT_BYPASS_REASON ?? '').trim();
  if (bypassReason) {
    const commonDir = resolveGitCommonDir(cwd);
    appendBypassRecord(commonDir, {
      ts: new Date().toISOString(),
      hook: 'commit-msg',
      reason: bypassReason,
      errors,
      user: env.USER || env.USERNAME || 'unknown',
    });
    console.error(`[commit-msg] 警告：已通过 CS_COMMIT_BYPASS_REASON 旁路并记账：${bypassReason}`);
    return { ok: true, errors: [], bypassed: true };
  }
  return { ok: false, errors };
}

function selftest() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'cs-commit-msg-'));
  const fails = [];
  const assert = (cond, msg) => {
    if (!cond) fails.push(msg);
  };
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'selftest@example.com'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Selftest'], { cwd: tmp, stdio: 'ignore' });
    mkdirSync(path.join(tmp, 'test', 'snapshots', 'kimi', 'basic-turn'), { recursive: true });
    writeFileSync(path.join(tmp, 'test', 'snapshots', 'kimi', 'basic-turn', 'expected.json'), '{"ok":true}\n');
    execFileSync('git', ['add', '-A'], { cwd: tmp, stdio: 'ignore' });

    const msgPath = path.join(tmp, 'COMMIT_EDITMSG');

    // 1. fix 缺少 trailers → 拒
    writeFileSync(msgPath, 'fix(engine): repair turn end');
    assert(!checkCommitMessageFile(msgPath, tmp, {}).ok, 'fix 缺少 Defect-Class / Found-By 必须被拒');

    // 2. fix 非法 Defect-Class → 拒
    writeFileSync(msgPath, 'fix(engine): repair turn end\n\nDefect-Class: bogus\nFound-By: user');
    assert(!checkCommitMessageFile(msgPath, tmp, {}).ok, 'fix 非法 Defect-Class 必须被拒');

    // 3. expected.json 暂存改动缺少 Behavior-Change → 拒
    writeFileSync(msgPath, 'test(engine): update snapshot');
    assert(!checkCommitMessageFile(msgPath, tmp, {}).ok, '改动 expected.json 缺 Behavior-Change 必须被拒');

    // 4. expected.json 暂存改动带敷衍值 Behavior-Change: none → 拒
    writeFileSync(msgPath, 'test(engine): update snapshot\n\nBehavior-Change: none');
    assert(!checkCommitMessageFile(msgPath, tmp, {}).ok, '改动 expected.json 带无效 Behavior-Change 必须被拒');

    // 5. P2 flip 改动 expected.json → 拒（即便带了 Behavior-Change）
    writeFileSync(msgPath, 'refactor(engine): P2 flip authoritative\n\nRefactor-Kind: p2-flip\nBehavior-Change: mixed');
    assert(!checkCommitMessageFile(msgPath, tmp, {}).ok, 'P2 翻转提交含 expected.json 必须被拒');

    // 6. 合法 fix + Behavior-Change → 放行
    writeFileSync(
      msgPath,
      'fix(engine): align expected output\n\nDefect-Class: stateful-turn\nFound-By: replay\nBehavior-Change: align replay fixture with fixed stopReason',
    );
    assert(checkCommitMessageFile(msgPath, tmp, {}).ok, '合法 trailers 应放行');

    // 7. 旁路带理由 → 放行并记账
    writeFileSync(msgPath, 'fix(engine): emergency patch');
    const bypassRes = checkCommitMessageFile(msgPath, tmp, { CS_COMMIT_BYPASS_REASON: 'emergency hotfix', USER: 'tester' });
    const commonDir = resolveGitCommonDir(tmp);
    assert(bypassRes.ok && bypassRes.bypassed === true && existsSync(bypassLogPath(commonDir)), '旁路应放行并写入旁路账本');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (fails.length) {
    for (const f of fails) console.error(`[commit-msg selftest] FAIL: ${f}`);
    return 1;
  }
  console.log('[commit-msg selftest] OK（fix trailers / expected Behavior-Change / P2 flip 禁 expected / 旁路记账）');
  return 0;
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    process.exit(selftest());
  }
  const msgFile = args[0];
  if (!msgFile) {
    console.error('[commit-msg] 缺少提交信息文件路径参数');
    process.exit(2);
  }
  const res = checkCommitMessageFile(msgFile);
  if (!res.ok) {
    for (const err of res.errors) console.error(`[commit-msg] ${err}`);
    process.exit(1);
  }
}
