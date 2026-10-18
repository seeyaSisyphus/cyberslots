/**
 * resolveOmpRpcResumeTarget 单测：**引擎会话 id → 会话文件路径** 的桥。
 *
 * 桩口径：`PI_CODING_AGENT_DIR` 覆盖档（`ompSessionStorage` 里唯一 verified 的
 * 覆盖形态）指向临时目录，绝不触真实 `~/.omp`。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ompSessionFileName, ompSessionSlug, uuidv7At, uuidv7Timestamp } from '../codec/ompCodec';
import { resolveOmpRpcResumeTarget, sameOmpRpcSessionRef } from './resumeTarget';

let agentDir: string;
let cwd: string;
let env: NodeJS.ProcessEnv;

const MS = 1_700_000_000_000;
const ID = uuidv7At(MS);

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), 'omp-rpc-resume-'));
  cwd = mkdtempSync(join(tmpdir(), 'omp-rpc-cwd-'));
  env = { PI_CODING_AGENT_DIR: agentDir };
});

afterEach(() => {
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

/** 按 omp 的落盘口径造出会话文件（与 codec materialize 同源推导）。 */
function makeSessionFile(id: string, ms: number, dir = cwd): string {
  const sessionDir = join(agentDir, 'sessions', ompSessionSlug(dir, homedir(), tmpdir()));
  mkdirSync(sessionDir, { recursive: true });
  const file = join(sessionDir, ompSessionFileName(id, ms));
  writeFileSync(file, '{"type":"session"}\n', 'utf8');
  return file;
}

describe('resolveOmpRpcResumeTarget', () => {
  it('已是存在的文件路径 → 原样返回（适配器自持的路径锚）', () => {
    const file = makeSessionFile(ID, MS);
    expect(resolveOmpRpcResumeTarget(cwd, file, env)).toBe(file);
  });

  it('引擎会话 id（UUIDv7）→ 解出同源的会话文件路径', () => {
    const file = makeSessionFile(ID, MS);
    expect(uuidv7Timestamp(ID)).toBe(MS); // 前提：id 前 48bit 即文件名时间戳
    expect(resolveOmpRpcResumeTarget(cwd, ID, env)).toBe(file);
  });

  it('产物不在盘上 / 非 v7 的裸 id → undefined（不猜路径）', () => {
    expect(resolveOmpRpcResumeTarget(cwd, ID, env)).toBeUndefined();
    expect(resolveOmpRpcResumeTarget(cwd, 'not-a-uuid', env)).toBeUndefined();
    expect(resolveOmpRpcResumeTarget(cwd, '', env)).toBeUndefined();
  });

  it('换 cwd 后 id 不再命中（会话按 cwd 分目录，与 omp 同口径）', () => {
    makeSessionFile(ID, MS);
    const otherCwd = mkdtempSync(join(tmpdir(), 'omp-rpc-cwd2-'));
    try {
      expect(resolveOmpRpcResumeTarget(otherCwd, ID, env)).toBeUndefined();
    } finally {
      rmSync(otherCwd, { recursive: true, force: true });
    }
  });

  it('存储布局未证实（profile 档）→ undefined（绝不往可能读不到的位置猜读）', () => {
    const file = makeSessionFile(ID, MS);
    expect(resolveOmpRpcResumeTarget(cwd, file, env)).toBe(file); // 显式路径不受布局闸门限制
    const profileEnv: NodeJS.ProcessEnv = { ...env, OMP_PROFILE: 'work' };
    expect(resolveOmpRpcResumeTarget(cwd, ID, profileEnv)).toBeUndefined();
  });
});

describe('sameOmpRpcSessionRef — 同一会话的两种表示（降级判据）', () => {
  it('★ id 与它解出的文件路径 → 同一会话（成功恢复不得误判成降级）', () => {
    // 2026-10-17 实测：原生交接把 codec 合成的 id 写进 meta，适配器恢复后回报
    // 会话文件路径 —— 直接 !== 会误报「未能恢复自己的会话记录」并把 125k 字符
    // 历史重播进已恢复的会话（上下文翻倍超窗）。
    const file = makeSessionFile(ID, MS);
    expect(sameOmpRpcSessionRef(cwd, ID, file, env)).toBe(true);
  });

  it('相等引用 → 同一会话；不同会话（含两个真实文件）→ 否', () => {
    expect(sameOmpRpcSessionRef(cwd, 'same', 'same', env)).toBe(true);
    const file = makeSessionFile(ID, MS);
    const other = makeSessionFile(uuidv7At(MS + 1000), MS + 1000);
    expect(sameOmpRpcSessionRef(cwd, ID, other, env)).toBe(false);
    expect(sameOmpRpcSessionRef(cwd, file, other, env)).toBe(false);
  });

  it('解析不出（文件缺失 / 布局未证实）→ 否（宁可多播一遍，也不无声失忆）', () => {
    expect(sameOmpRpcSessionRef(cwd, ID, '/nope/never.jsonl', env)).toBe(false);
    const file = makeSessionFile(ID, MS);
    expect(sameOmpRpcSessionRef(cwd, ID, file, { ...env, OMP_PROFILE: 'work' })).toBe(false);
  });
});
