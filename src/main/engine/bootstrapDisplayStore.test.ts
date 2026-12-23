import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { bootstrapDisplayLabel } from '@shared/bootstrapDisplay';
import { BOOTSTRAP_DISPLAY_MAX_BYTES, EngineBootstrapDisplayStore } from './bootstrapDisplayStore';

const dirs: string[] = [];
const mkDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'bootstrap-display-'));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('EngineBootstrapDisplayStore & bootstrapDisplayLabel', () => {
  it('isolates entries by {engine, cliIdentity, slot} and rejects stale revisions', async () => {
    const store = new EngineBootstrapDisplayStore(mkDir());
    expect(
      await store.setEntry({
        engine: 'antigravity',
        cliIdentity: '/opt/agy',
        slot: 'slot-1',
        revision: 2,
        updatedAt: 100,
        labels: { 'm-1': 'Slot 1 Model' },
      }),
    ).toBe(true);
    expect(
      await store.setEntry({
        engine: 'antigravity',
        cliIdentity: '/opt/agy',
        slot: 'slot-2',
        revision: 1,
        updatedAt: 100,
        labels: { 'm-1': 'Slot 2 Model' },
      }),
    ).toBe(true);
    // Older revision for same key is rejected
    expect(
      await store.setEntry({
        engine: 'antigravity',
        cliIdentity: '/opt/agy',
        slot: 'slot-1',
        revision: 1,
        updatedAt: 99,
        labels: { 'm-1': 'Old Label' },
      }),
    ).toBe(false);

    const snap = store.snapshot();
    expect(bootstrapDisplayLabel(snap, { engine: 'antigravity', cliIdentity: '/opt/agy', slot: 'slot-1', modelId: 'm-1' })).toBe('Slot 1 Model');
    expect(bootstrapDisplayLabel(snap, { engine: 'antigravity', cliIdentity: '/opt/agy', slot: 'slot-2', modelId: 'm-1' })).toBe('Slot 2 Model');
    expect(bootstrapDisplayLabel(snap, { engine: 'antigravity', cliIdentity: '/other/agy', slot: 'slot-1', modelId: 'm-1' })).toBeUndefined();

    await store.clearEngine('antigravity');
    expect(store.snapshot()).toEqual({});
  });

  it('silently discards corrupted or oversized (>128 KiB) bootstrap files', async () => {
    const dir = mkDir();
    const cacheDir = join(dir, 'cache');
    const store = new EngineBootstrapDisplayStore(dir);
    expect(await store.load()).toEqual({});

    await import('node:fs/promises').then((fsp) => fsp.mkdir(cacheDir, { recursive: true }));
    writeFileSync(join(cacheDir, 'engine-bootstrap.v1.json'), 'x'.repeat(BOOTSTRAP_DISPLAY_MAX_BYTES + 10), 'utf8');
    store.clearMemory();
    expect(await store.load()).toEqual({});

    writeFileSync(join(cacheDir, 'engine-bootstrap.v1.json'), '{bad json', 'utf8');
    store.clearMemory();
    expect(await store.load()).toEqual({});

    // clearAll 清空磁盘与内存
    await store.setEntry({
      engine: 'codex',
      cliIdentity: 'default',
      revision: 1,
      updatedAt: 1,
      labels: { 'gpt-5': 'GPT-5' },
    });
    expect(Object.keys(store.snapshot())).toHaveLength(1);
    await store.clearAll();
    expect(store.snapshot()).toEqual({});
  });

  it('prevents concurrent load() + setEntry() from clobbering pre-existing disk entries', async () => {
    const dir = mkDir();
    const s1 = new EngineBootstrapDisplayStore(dir);
    expect(
      await s1.setEntry({
        engine: 'codex',
        cliIdentity: 'default',
        revision: 10,
        updatedAt: 10,
        labels: { 'gpt-5': 'GPT-5' },
      }),
    ).toBe(true);

    // 新实例冷启：并发发起 load() 与另一个引擎的 setEntry()，旧 codex 条目绝不得丢失。
    const s2 = new EngineBootstrapDisplayStore(dir);
    const [loaded, wrote] = await Promise.all([
      s2.load(),
      s2.setEntry({
        engine: 'pi',
        cliIdentity: '/opt/pi',
        revision: 20,
        updatedAt: 20,
        labels: { 'p/m': 'Pi Model' },
      }),
    ]);
    expect(wrote).toBe(true);
    expect(Object.keys(loaded).length).toBeGreaterThanOrEqual(1);
    const finalSnap = s2.snapshot();
    expect(bootstrapDisplayLabel(finalSnap, { engine: 'codex', cliIdentity: 'default', modelId: 'gpt-5' })).toBe('GPT-5');
    expect(bootstrapDisplayLabel(finalSnap, { engine: 'pi', cliIdentity: '/opt/pi', modelId: 'p/m' })).toBe('Pi Model');
  });

  it('同一 key 的后续写入合并 labels，KAP 与 config 映射互不覆盖', async () => {
    const store = new EngineBootstrapDisplayStore(mkDir());
    await store.setEntry({
      engine: 'kimi',
      cliIdentity: 'default',
      revision: 10,
      updatedAt: 10,
      labels: { alias: 'upstream-model', 'config-only': 'Config Only' },
    });
    await store.setEntry({
      engine: 'kimi',
      cliIdentity: 'default',
      revision: 11,
      updatedAt: 11,
      labels: { 'kap-only': 'KAP Only', alias: 'KAP Display' },
    });
    const snap = store.snapshot();
    expect(bootstrapDisplayLabel(snap, { engine: 'kimi', cliIdentity: 'default', modelId: 'kap-only' })).toBe('KAP Only');
    expect(bootstrapDisplayLabel(snap, { engine: 'kimi', cliIdentity: 'default', modelId: 'alias' })).toBe('KAP Display');
    // 第二次写入未出现的旧 key 必须仍保留（否则实现退化为整表替换，测试会变绿但数据丢失）。
    expect(bootstrapDisplayLabel(snap, { engine: 'kimi', cliIdentity: 'default', modelId: 'config-only' })).toBe('Config Only');

    // 旧 revision 整体拒绝（不得覆盖已有 labels）。
    expect(
      await store.setEntry({
        engine: 'kimi',
        cliIdentity: 'default',
        revision: 9,
        updatedAt: 9,
        labels: { alias: 'STALE' },
      }),
    ).toBe(false);
    expect(bootstrapDisplayLabel(store.snapshot(), { engine: 'kimi', cliIdentity: 'default', modelId: 'alias' })).toBe('KAP Display');
  });

  it('KAP 展示名优先于 config 别名映射，后到的 config 不得覆盖；超限按旧标签淘汰', async () => {
    const dir = mkDir();
    const store = new EngineBootstrapDisplayStore(dir);
    await store.setEntry(
      {
        engine: 'kimi',
        cliIdentity: 'default',
        revision: 10,
        updatedAt: 10,
        labels: { alias: 'upstream-model', 'config-only': 'Config Only' },
      },
      { preserveExistingLabels: true },
    );
    await store.setEntry({
      engine: 'kimi',
      cliIdentity: 'default',
      revision: 11,
      updatedAt: 11,
      labels: { alias: 'KAP Display', 'kap-only': 'KAP Only' },
    });
    await store.setEntry(
      {
        engine: 'kimi',
        cliIdentity: 'default',
        revision: 12,
        updatedAt: 12,
        labels: { alias: 'upstream-model', 'config-only': 'Config Only v2' },
      },
      { preserveExistingLabels: true },
    );
    const snap = store.snapshot();
    expect(bootstrapDisplayLabel(snap, { engine: 'kimi', cliIdentity: 'default', modelId: 'alias' })).toBe('KAP Display');
    expect(bootstrapDisplayLabel(snap, { engine: 'kimi', cliIdentity: 'default', modelId: 'config-only' })).toBe('Config Only v2');

    const many = Object.fromEntries(
      Array.from({ length: 2400 }, (_, i) => [`model-${i}`, `Model ${i} ${'x'.repeat(60)}`]),
    );
    expect(
      await store.setEntry({
        engine: 'kimi',
        cliIdentity: 'default',
        revision: 13,
        updatedAt: 13,
        labels: { ...many, newest: 'Newest Label' },
      }),
    ).toBe(true);
    const payload = readFileSync(join(dir, 'cache', 'engine-bootstrap.v1.json'), 'utf8');
    expect(Buffer.byteLength(payload, 'utf8')).toBeLessThanOrEqual(BOOTSTRAP_DISPLAY_MAX_BYTES);
    expect(bootstrapDisplayLabel(store.snapshot(), { engine: 'kimi', cliIdentity: 'default', modelId: 'newest' })).toBe('Newest Label');
  });

  it('loadSettled() waits for in-flight fire-and-forget setEntry() before returning entries', async () => {
    const store = new EngineBootstrapDisplayStore(mkDir());
    // 模拟 engine.ipc.ts 在 full 刷新后异步写盘但调用方立刻通过 IPC 读取的场景
    void store.setEntry({
      engine: 'dsh',
      cliIdentity: 'default',
      revision: 100,
      updatedAt: 100,
      labels: { 'deepseek/r1': 'DeepSeek R1' },
    });
    const entries = await store.loadSettled();
    expect(bootstrapDisplayLabel(entries, { engine: 'dsh', cliIdentity: 'default', modelId: 'deepseek/r1' })).toBe(
      'DeepSeek R1',
    );
  });
});
