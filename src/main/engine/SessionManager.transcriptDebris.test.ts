/**
 * SessionManager.transcript() 引擎噪声过滤测试 —— 赛马角色间产物交接取的是
 * 「本回合助手正文」，而 omp 自动压缩会把摘要器的 `<analysis>/<summary>` 信封
 * 当普通 assistant 文本吐回会话（2026-09-19 实测：8118 字符记账原样落库）。
 * 若不过滤，交接给裁判/选手的「方案」会变成一整段内部记账。
 *
 * 不启动 Electron，直接实例化后直灌私有暂存字段（同 turnRetry 测试风格）。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-transcript-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  return new SessionManager(
    { get: () => ({ notifications: {}, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

/** 直灌回合正文暂存（transcript 的两个数据源）。 */
function setTurnText(sm: SessionManager, id: string, final: string, fallback = ''): void {
  const priv = sm as unknown as {
    turnText: Map<string, string>;
    turnFallback: Map<string, string>;
  };
  priv.turnText.set(id, final);
  if (fallback) priv.turnFallback.set(id, fallback);
}

const ENVELOPE =
  '<analysis>\nLet me chronologically analyze this conversation.\n\n**Message 1 (user):** 截图\n</analysis>\n\n' +
  '<summary>\n1. Primary Request and Intent:\n   **Turn 1 (completed):** …\n</summary>';

describe('SessionManager.transcript 噪声过滤', () => {
  it('收尾正文是压缩记账信封 → 交付出空串，而不是把记账当产物交出', () => {
    const sm = makeSM();
    setTurnText(sm, 's1', ENVELOPE);
    expect(sm.transcript('s1')).toBe('');
  });

  it('收尾是记账信封、暂存段是真实产物 → 回落交出暂存段', () => {
    const sm = makeSM();
    setTurnText(sm, 's2', ENVELOPE, '## 方案\n\n1. 先做 A\n2. 再做 B');
    expect(sm.transcript('s2')).toBe('## 方案\n\n1. 先做 A\n2. 再做 B');
  });

  it('收尾是裸围栏碎片 → 同样不交出', () => {
    const sm = makeSM();
    setTurnText(sm, 's3', '```');
    expect(sm.transcript('s3')).toBe('');
  });

  it('两段都是真实正文 → 维持既有「暂存段长 3 倍则取暂存段」口径', () => {
    const sm = makeSM();
    const short = '已完成。';
    const long = '## 完整方案\n' + '细节说明。'.repeat(20);
    setTurnText(sm, 's4', short, long);
    expect(sm.transcript('s4')).toBe(long);
    expect(sm.transcript('s4').length).toBeGreaterThan(short.length * 3);
  });

  it('正常收尾段（无噪声）原样交出', () => {
    const sm = makeSM();
    setTurnText(sm, 's5', '  修复完成，测试全绿。  ');
    expect(sm.transcript('s5')).toBe('修复完成，测试全绿。');
  });
});
