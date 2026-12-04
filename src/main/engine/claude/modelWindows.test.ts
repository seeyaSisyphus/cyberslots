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

  it('习得官方裸别名 → 完整模型 id 映射并持久化，未记录别名时按同家族官方模型回落', async () => {
    const mw = track(new ClaudeModelWindows(file));
    mw.record({
      'claude-sonnet-4-6': { contextWindow: 1_000_000 },
      'claude-opus-4-5-20251101': { contextWindow: 200_000 },
      'claude-opus-4-6': { contextWindow: 1_000_000 },
      'deepseek-v4': { contextWindow: 128_000 },
    });
    mw.recordAlias('sonnet', 'claude-sonnet-4-6');
    mw.recordAlias('default', 'claude-opus-4-6');
    // 非法或自指别名被忽略
    mw.recordAlias('sonnet', 'sonnet');
    mw.recordAlias('unknown-slot', 'claude-sonnet-4-6');

    expect(mw.lookup('sonnet')).toBe(1_000_000);
    expect(mw.lookup('default')).toBe(1_000_000);
    // opus 未显式 recordAlias，但按同家族最新登记的官方模型 claude-opus-4-6 回落
    expect(mw.lookup('opus')).toBe(1_000_000);
    // haiku 既无别名映射也无同家族官方模型 → undefined（绝不串读 deepseek-v4）
    expect(mw.lookup('haiku')).toBeUndefined();

    await flush();
    const reloaded = track(new ClaudeModelWindows(file));
    expect(reloaded.lookup('sonnet')).toBe(1_000_000);
    expect(reloaded.lookup('default')).toBe(1_000_000);
  });

  it('网关第三方模型与跨家族热切不得污染裸别名；落盘脏别名自动过滤；同家族与剥后缀按最近观测优先', async () => {
    // 预埋一份旧版本可能遗留的脏盘别名（sonnet → deepseek-v4）
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        windows: {
          'deepseek-v4': 128_000,
          'claude-sonnet-4-6': 200_000,
        },
        aliases: {
          sonnet: 'deepseek-v4',
          opus: 'claude-sonnet-4-6',
          default: 'deepseek-v4',
        },
      }),
      'utf8',
    );
    const mw = track(new ClaudeModelWindows(file));
    // 脏盘里的 sonnet→deepseek-v4 被忽略，直接按同家族官方模型命中 200_000
    expect(mw.lookup('sonnet')).toBe(200_000);
    expect(mw.lookup('default')).toBeUndefined();

    // 运行时网关模型或热切错绑（opus → sonnet）均被护栏拦截
    mw.recordAlias('sonnet', 'deepseek-v4');
    mw.recordAlias('opus', 'claude-sonnet-4-6');
    expect(mw.lookup('sonnet')).toBe(200_000);
    expect(mw.lookup('opus')).toBeUndefined();

    // 同家族重新观测已有键应将其推到最新：先 4-6(1M)，后子代理 4-5(200k)，再观测 4-6(1M) → 仍返回 1M
    mw.record({ 'claude-opus-4-6': { contextWindow: 1_000_000 } });
    mw.record({ 'claude-opus-4-5-20251101': { contextWindow: 200_000 } });
    expect(mw.lookup('opus')).toBe(200_000);
    mw.record({ 'claude-opus-4-6': { contextWindow: 1_000_000 } });
    expect(mw.lookup('opus')).toBe(1_000_000);

    // 剥后缀回落取最近观测：新记的 claude-sonnet-4-6[1m](1M) 覆盖老的 claude-sonnet-4-6(200k)
    mw.record({ 'claude-sonnet-4-6[1m]': { contextWindow: 1_000_000 } });
    expect(mw.lookup('claude-sonnet-4-6[1m]')).toBe(1_000_000);
    expect(mw.lookup('claude-sonnet-4-6[200k]')).toBe(1_000_000);
    await flush();
  });
});
