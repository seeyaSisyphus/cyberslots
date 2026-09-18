// claude 习得窗口表：登记 → 查询 → 落盘 → 重载回读；脏数据与损坏文件兜底。

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ClaudeModelWindows } from './modelWindows';
let dir: string;
let file: string;
const activeInstances: ClaudeModelWindows[] = [];

function track(mw: ClaudeModelWindows): ClaudeModelWindows {
  activeInstances.push(mw);
  return mw;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'claude-model-windows-'));
  file = join(dir, 'claude-model-windows.json');
});

afterEach(() => {
  for (const mw of activeInstances) mw.dispose();
  activeInstances.length = 0;
  rmSync(dir, { recursive: true, force: true });
});

/** 落盘是 500ms 防抖的；等它写完再断言文件内容。 */
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 700));

describe('ClaudeModelWindows', () => {
  it('records context windows by actual model id and looks them up', () => {
    const mw = track(new ClaudeModelWindows(file));
    mw.record({
      'claude-opus-4-1': { contextWindow: 200_000 },
      'claude-sonnet-4-5': { contextWindow: 1_000_000 },
    });
    expect(mw.lookup('claude-opus-4-1')).toBe(200_000);
    expect(mw.lookup('claude-sonnet-4-5')).toBe(1_000_000);
    expect(mw.lookup('claude-haiku-4-5')).toBeUndefined();
  });

  it('persists and reloads across instances', async () => {
    const mw = track(new ClaudeModelWindows(file));
    mw.record({ 'claude-sonnet-4-5': { contextWindow: 1_000_000 } });
    await flush();

    const reloaded = track(new ClaudeModelWindows(file));
    expect(reloaded.lookup('claude-sonnet-4-5')).toBe(1_000_000);
  });

  it('rejects dirty values (zero / negative / absurd) and ignores non-numeric entries', async () => {
    const mw = track(new ClaudeModelWindows(file));
    mw.record({
      good: { contextWindow: 200_000 },
      zero: { contextWindow: 0 },
      tiny: { contextWindow: 512 },
      absurd: { contextWindow: 10 ** 12 },
      missing: {},
      junk: undefined,
    });
    expect(mw.lookup('good')).toBe(200_000);
    expect(mw.lookup('zero')).toBeUndefined();
    expect(mw.lookup('tiny')).toBeUndefined();
    expect(mw.lookup('absurd')).toBeUndefined();
    expect(mw.lookup('missing')).toBeUndefined();
    await flush();
    expect(track(new ClaudeModelWindows(file)).lookup('good')).toBe(200_000);
  });

  it('updates an existing entry when the engine reports a different window', () => {
    const mw = track(new ClaudeModelWindows(file));
    mw.record({ 'claude-sonnet-4-5': { contextWindow: 200_000 } });
    mw.record({ 'claude-sonnet-4-5': { contextWindow: 1_000_000 } });
    expect(mw.lookup('claude-sonnet-4-5')).toBe(1_000_000);
  });

  it('lookup 兜变体后缀：记的是 deepseek-flash[1M]，查基础 id 也命中（双向）', () => {
    const mw = track(new ClaudeModelWindows(file));
    mw.record({ 'deepseek-flash[1M]': { contextWindow: 1_000_000 } });
    expect(mw.lookup('deepseek-flash[1M]')).toBe(1_000_000); // 精确
    expect(mw.lookup('deepseek-flash')).toBe(1_000_000); // 基础 id → 带后缀的键
    mw.record({ 'union-alpha': { contextWindow: 200_000 } });
    expect(mw.lookup('union-alpha[262k]')).toBe(200_000); // 反向
    expect(mw.lookup('unrelated')).toBeUndefined();
  });

  it('starts empty on a corrupt file without throwing', async () => {
    writeFileSync(file, '{not json', 'utf8');
    const mw = track(new ClaudeModelWindows(file));
    expect(mw.lookup('anything')).toBeUndefined();
    mw.record({ ok: { contextWindow: 128_000 } });
    expect(mw.lookup('ok')).toBe(128_000);
    await flush(); // 收掉防抖落盘计时器，防 afterEach 删目录后迟到写入报 ENOENT
  });
});
