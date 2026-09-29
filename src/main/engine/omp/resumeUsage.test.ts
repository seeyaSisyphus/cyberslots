/**
 * resumeUsage 单测：omp 会话 resume 后的用量种子补拉口径。
 *
 * 回归锚点（每条都对应一个真实口径/边界）：
 *  ① 锚点判据与引擎 `isTranscriptUsageAnchor` 同口径：aborted/error 不算锚点、
 *     非 assistant / 非 message 不算、零用量行不算（请求被拒，无上下文口径）；
 *  ② used 取值与引擎 `correctedPromptTokens` 同口径：contextSnapshot.promptTokens
 *     优先（含 historyRewriteTokensRemoved 扣除）→ usage.contextTokens →
 *     input+cacheRead+cacheWrite 三桶和；
 *  ③ 尾部倒扫：最后一条锚点胜出（不是第一条）、512KB 窗口外自动扩大一次；
 *  ④ 适配器接线：仅 resume 成功的会话补发 `usage.update`（无 origin —— 锚点是
 *     引擎侧真实读数，与 kimi/claude 的 resume 补拉同地位；size:0 由 SessionManager
 *     补窗口），已有更新读数（lastUsage）/ 会话已替换不盖。
 *
 * 全部用临时目录 + 真实 JSONL 行（形状取自本机真实 store，不 mock 文件系统）。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { ompSessionSlug } from '../codec/ompCodec';
import { OmpAdapter } from './OmpAdapter';
import { ompSessionFileFor, readResumeUsageSeed, resumeUsageAnchorFromLine } from './resumeUsage';

const dirs: string[] = [];

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'omp-resume-usage-'));
  dirs.push(dir);
  return dir;
}

const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(async () => {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  while (dirs.length) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

/** 一行 assistant 消息（形状取自本机真实 store `~/.omp/agent/sessions/**`）。 */
function assistantLine(opts: {
  stopReason?: string;
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  contextTokens?: number;
  promptTokens?: number;
  historyRewriteTokensRemoved?: number;
}): string {
  // 缺省带一份正 input：锚点有效性（hasContextTokenUsage 同判据）要求 usage
  // 携带上下文口径，零用量行连门都进不了 —— 想测「零用量被拒」必须显式传 0。
  const input = opts.input ?? 1000;
  const cacheRead = opts.cacheRead ?? 0;
  const cacheWrite = opts.cacheWrite ?? 0;
  return JSON.stringify({
    type: 'message',
    id: 'c294b92a',
    parentId: 'c883f6f0',
    timestamp: '2026-09-29T04:36:02.688Z',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'hi' }],
      provider: 'workbuddy',
      model: 'deepseek-v4.1-flash',
      usage: {
        input,
        output: 100,
        cacheRead,
        cacheWrite,
        totalTokens: input + 100 + cacheRead + cacheWrite,
        ...(opts.contextTokens !== undefined ? { contextTokens: opts.contextTokens } : {}),
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      ...(opts.promptTokens !== undefined
        ? {
            contextSnapshot: {
              promptTokens: opts.promptTokens,
              nonMessageTokens: 111229,
              compactionEpoch: 0,
              ...(opts.historyRewriteTokensRemoved !== undefined
                ? { historyRewriteTokensRemoved: opts.historyRewriteTokensRemoved }
                : {}),
            },
          }
        : {}),
      stopReason: opts.stopReason ?? 'stop',
      timestamp: 1759123456789,
    },
  });
}

describe('resumeUsageAnchorFromLine（逐行锚点口径）', () => {
  it('contextSnapshot.promptTokens 优先，含 historyRewrite 扣除（correctedPromptTokens 同口径）', () => {
    expect(resumeUsageAnchorFromLine(assistantLine({ promptTokens: 118208, input: 1 }))).toBe(118208);
    expect(resumeUsageAnchorFromLine(assistantLine({ promptTokens: 118208, historyRewriteTokensRemoved: 8208 }))).toBe(110000);
  });

  it('无 snapshot → usage.contextTokens → input+cacheRead+cacheWrite 逐级回落', () => {
    expect(resumeUsageAnchorFromLine(assistantLine({ contextTokens: 90000, input: 1 }))).toBe(90000);
    expect(resumeUsageAnchorFromLine(assistantLine({ input: 5000, cacheRead: 60000, cacheWrite: 700 }))).toBe(65700);
  });

  it('非锚点一律 undefined：aborted/error、非 assistant、非 message、零用量、坏行', () => {
    expect(resumeUsageAnchorFromLine(assistantLine({ stopReason: 'aborted', promptTokens: 118208 }))).toBeUndefined();
    expect(resumeUsageAnchorFromLine(assistantLine({ stopReason: 'error', promptTokens: 118208 }))).toBeUndefined();
    expect(
      resumeUsageAnchorFromLine(
        JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'q' }] } }),
      ),
    ).toBeUndefined();
    expect(resumeUsageAnchorFromLine(JSON.stringify({ type: 'session', version: 3, id: 'x' }))).toBeUndefined();
    // 零用量行 = 请求被拒/未上行（引擎 hasContextTokenUsage 同判据），不能当水位。
    expect(resumeUsageAnchorFromLine(assistantLine({ input: 0 }))).toBeUndefined();
    expect(resumeUsageAnchorFromLine('{broken json')).toBeUndefined();
    expect(resumeUsageAnchorFromLine('')).toBeUndefined();
  });
});

describe('readResumeUsageSeed（尾部倒扫）', () => {
  it('最后一条有效锚点胜出：末尾 aborted 行不算，取上一条有效 assistant', async () => {
    const dir = await makeDir();
    const file = path.join(dir, 's.jsonl');
    const lines = [
      JSON.stringify({ type: 'session', version: 3, id: 'x' }),
      assistantLine({ promptTokens: 1000 }),
      assistantLine({ promptTokens: 2000 }),
      // 末尾一条 aborted（断线回合）——必须跳过它取上一条。
      assistantLine({ stopReason: 'aborted', promptTokens: 9999 }),
    ];
    await writeFile(file, lines.join('\n') + '\n', 'utf8');
    expect(readResumeUsageSeed(file)).toBe(2000);
  });

  it('锚点落在 512KB 窗口外时自动扩大一次找到', async () => {
    const dir = await makeDir();
    const file = path.join(dir, 's.jsonl');
    // 锚点在前，后面垫 ~600KB 无锚点行 → 首个 512KB 窗口扫不到，扩到 4MB 命中。
    const filler = JSON.stringify({ type: 'custom_message', text: 'x'.repeat(1024) });
    const lines = [assistantLine({ promptTokens: 42000 }), ...Array.from({ length: 600 }, () => filler)];
    await writeFile(file, lines.join('\n') + '\n', 'utf8');
    expect(readResumeUsageSeed(file)).toBe(42000);
  });

  it('无锚点 / 文件不存在 / 空文件 → undefined（静默降级）', async () => {
    const dir = await makeDir();
    const file = path.join(dir, 's.jsonl');
    await writeFile(file, assistantLine({ stopReason: 'aborted', promptTokens: 1 }) + '\n', 'utf8');
    expect(readResumeUsageSeed(file)).toBeUndefined();
    expect(readResumeUsageSeed(path.join(dir, 'missing.jsonl'))).toBeUndefined();
    const empty = path.join(dir, 'empty.jsonl');
    await writeFile(empty, '', 'utf8');
    expect(readResumeUsageSeed(empty)).toBeUndefined();
  });
});

describe('OmpAdapter.seedUsageAfterResume（resume 后补发 usage.update）', () => {
  type Internals = {
    sessionId: string;
    lastUsage: { used: number; size: number } | undefined;
    disposed: boolean;
    seedUsageAfterResume(sessionId: string): void;
  };

  /** 造一个 resume 成功的 adapter：临时 agent 目录 + 落一份带锚点的会话文件。 */
  async function makeResumedAdapter(anchorLine: string): Promise<{ events: EngineEvent[]; as: Internals; cwd: string }> {
    const agentDir = await makeDir();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const cwd = await makeDir();
    const sessionId = '01a0eb61-14c1-740c-ad48-23e031e8168a';
    const sessDir = path.join(agentDir, 'sessions', ompSessionSlug(cwd, homedir(), tmpdir()));
    await mkdir(sessDir, { recursive: true });
    await writeFile(path.join(sessDir, `2026-09-29T04-16-43-201Z_${sessionId}.jsonl`), anchorLine + '\n', 'utf8');
    const events: EngineEvent[] = [];
    const adapter = new OmpAdapter({ cwd, resumeSessionId: sessionId } as never, (e) => events.push(e));
    const as = adapter as unknown as Internals;
    as.sessionId = sessionId; // openSession 成功后的落点
    return { events, as, cwd };
  }

  it('resume 成功 → 补发 usage.update（真实锚点、size:0、无 origin）', async () => {
    const { events, as, cwd } = await makeResumedAdapter(assistantLine({ promptTokens: 118208, input: 1 }));
    // 文件定位与适配器同源：同参数必命中刚落的会话文件（找不到时整个补拉静默降级）。
    expect(ompSessionFileFor(cwd, '01a0eb61-14c1-740c-ad48-23e031e8168a')).toBeTruthy();
    as.seedUsageAfterResume('01a0eb61-14c1-740c-ad48-23e031e8168a');
    const update = events.find((e) => e.type === 'usage.update');
    expect(update).toMatchObject({ used: 118208, size: 0 });
    expect(update && 'origin' in update ? update.origin : undefined).toBeUndefined();
    expect(as.lastUsage).toEqual({ used: 118208, size: 0 });
  });

  it('已有更新读数（lastUsage）或会话已替换 → 不盖、不发帧', async () => {
    const { events, as } = await makeResumedAdapter(assistantLine({ promptTokens: 118208 }));
    as.lastUsage = { used: 500, size: 262144 };
    as.seedUsageAfterResume('01a0eb61-14c1-740c-ad48-23e031e8168a');
    expect(events.filter((e) => e.type === 'usage.update')).toHaveLength(0);
    expect(as.lastUsage).toEqual({ used: 500, size: 262144 });
    // 会话已替换（种子落地前 respawn/dispose）→ 静默放弃。
    as.lastUsage = undefined;
    as.seedUsageAfterResume('other-session-id');
    expect(events.filter((e) => e.type === 'usage.update')).toHaveLength(0);
    expect(as.lastUsage).toBeUndefined();
  });

  it('会话文件缺失/无锚点 → 静默降级（不发帧、不抛错）', async () => {
    const { events, as } = await makeResumedAdapter(assistantLine({ stopReason: 'aborted', promptTokens: 118208 }));
    as.seedUsageAfterResume('01a0eb61-14c1-740c-ad48-23e031e8168a');
    expect(events.filter((e) => e.type === 'usage.update')).toHaveLength(0);
  });
});
