import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { JsonRpcMessage } from './qoderProtocol';
import { FakeQoderChannel } from './fixtures/fakeChannel';
import { __setQoderSettingsFingerprintForTest, getQoderCatalog, qoderCatalogViews, qoderEffortsForModel, rememberQoderCatalog, resetQoderCatalogForTest } from './qoderCatalog';
import { qoderCatalogSnapshotFromProbe, warmQoderCatalog } from './qoderCatalogProbe';

describe('qoderCatalog', () => {
  beforeEach(() => resetQoderCatalogForTest());

  it('按 CLI identity 缓存、投影与档位查询', () => {
    rememberQoderCatalog(
      [
        { slug: 'auto', displayName: 'Auto', efforts: [] },
        { slug: 'ultimate', displayName: 'Ultimate', efforts: ['xhigh', 'high', 'medium'], defaultEffort: 'xhigh' },
      ],
      'cli-a',
    );
    expect(qoderCatalogViews('cli-a').map((m) => m.slug)).toEqual(['auto', 'ultimate']);
    expect(qoderEffortsForModel('ultimate', 'cli-a')).toEqual({ efforts: ['xhigh', 'high', 'medium'], defaultEffort: 'xhigh' });
    expect(qoderEffortsForModel('auto', 'cli-a')).toBeUndefined();
    expect(qoderCatalogViews('cli-b')).toEqual([]);
    expect(getQoderCatalog('cli-b')).toBeUndefined();
  });

  it('probe：session/new 模型目录 + 逐模型 reasoning_effort', async () => {
    let channel: FakeQoderChannel | undefined;
    const createChannel = (transport: { onMessage: (msg: JsonRpcMessage) => void; onExit: (info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string[] }) => void }) => {
      const ch = new FakeQoderChannel({
        ...transport,
        respond: (method) => {
          if (method === 'initialize') return { protocolVersion: 1 };
          if (method === 'session/new') {
            return {
              sessionId: 's1',
              models: {
                currentModelId: 'auto',
                availableModels: [
                  { modelId: 'auto', name: 'Auto' },
                  { modelId: 'ultimate', name: 'Ultimate' },
                ],
              },
              configOptions: [
                { type: 'select', id: 'mode', name: 'Mode', category: 'mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] },
                { type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: 'auto', options: [{ value: 'auto', name: 'Auto' }, { value: 'ultimate', name: 'Ultimate' }] },
              ],
            };
          }
          if (method === 'session/set_model') {
            ch.push({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 's1',
                update: {
                  sessionUpdate: 'config_option_update',
                  configOptions: [
                    { type: 'select', id: 'mode', name: 'Mode', category: 'mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] },
                    { type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: 'ultimate', options: [{ value: 'auto', name: 'Auto' }, { value: 'ultimate', name: 'Ultimate' }] },
                    {
                      type: 'select',
                      id: 'reasoning_effort',
                      name: 'Reasoning effort',
                      category: 'thought_level',
                      currentValue: 'xhigh',
                      options: [{ value: 'xhigh', name: 'XHigh' }, { value: 'high', name: 'High' }],
                    },
                  ],
                },
              },
            });
            return {};
          }
          return {};
        },
      });
      channel = ch;
      return ch;
    };
    const result = await warmQoderCatalog({
      force: true,
      settleMs: 0,
      resolveSpawn: () => ({ command: 'qodercli', args: ['--acp'], label: 'qodercli', installType: 'native' }),
      createChannel,
    });
    expect(result.ok).toBe(true);
    expect(result.models).toBe(2);
    const views = qoderCatalogViews(result.cliIdentity);
    expect(views.map((m) => m.slug)).toEqual(['auto', 'ultimate']);
    expect(views.find((m) => m.slug === 'ultimate')?.efforts).toEqual(['xhigh', 'high']);
    expect(qoderCatalogSnapshotFromProbe(result).models).toHaveLength(2);
    expect(channel?.disposed).toBe(true);
  });
});

describe('qoderCatalog × settings.json 指纹', () => {
  beforeEach(() => resetQoderCatalogForTest());
  afterEach(() => __setQoderSettingsFingerprintForTest(undefined));

  it('★ 指纹变化（新增自定义 provider）→ 目录缓存立刻失效，不重启进程也能重探', () => {
    let fp = 'a:1';
    __setQoderSettingsFingerprintForTest(() => fp);
    rememberQoderCatalog([{ slug: 'auto', efforts: [] }], 'cli-a');
    expect(getQoderCatalog('cli-a')?.models.map((m) => m.slug)).toEqual(['auto']);

    fp = 'b:2'; // 用户在 ~/.qoder/settings.json 里新增了 wb provider
    expect(getQoderCatalog('cli-a')).toBeUndefined();
    expect(qoderCatalogViews('cli-a')).toEqual([]);
  });

  it('★ 指纹不变 → 缓存照旧命中（不会每次调用都重探）', () => {
    __setQoderSettingsFingerprintForTest(() => 'same:1');
    rememberQoderCatalog([{ slug: 'auto', efforts: [] }], 'cli-a');
    expect(getQoderCatalog('cli-a')?.models).toHaveLength(1);
    expect(getQoderCatalog('cli-a')?.models).toHaveLength(1);
  });

  it('★ 指纹变化后 warmQoderCatalog 会重新 spawn 探针（而不是回旧缓存）', async () => {
    let fp = 'a:1';
    __setQoderSettingsFingerprintForTest(() => fp);
    let spawns = 0;
    const createChannel = (transport: { onMessage: (msg: JsonRpcMessage) => void; onExit: (info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string[] }) => void }) => {
      spawns += 1;
      return new FakeQoderChannel({
        ...transport,
        respond: (method) => {
          if (method === 'initialize') return { protocolVersion: 1 };
          if (method === 'session/new') {
            return {
              sessionId: 's1',
              models: {
                currentModelId: 'auto',
                availableModels: fp === 'a:1'
                  ? [{ modelId: 'auto', name: 'Auto' }]
                  : [{ modelId: 'auto', name: 'Auto' }, { modelId: 'wb/deepseek-flash', name: 'wb/deepseek-flash' }],
              },
            };
          }
          return {};
        },
      });
    };
    const opts = {
      settleMs: 0,
      resolveSpawn: () => ({ command: 'qodercli', args: ['--acp'], label: 'qodercli', installType: 'native' as const }),
      createChannel,
    };
    const first = await warmQoderCatalog({ ...opts, force: true });
    expect(first.models).toBe(1);
    const cached = await warmQoderCatalog(opts);
    expect(cached.skipped).toBe('cached');
    expect(spawns).toBe(1);

    fp = 'b:2'; // 新增 provider：缓存必须失效
    const refreshed = await warmQoderCatalog(opts);
    expect(spawns).toBe(2);
    expect(refreshed.models).toBe(2);
    expect(qoderCatalogViews(refreshed.cliIdentity).map((m) => m.slug)).toContain('wb/deepseek-flash');
  });
});
