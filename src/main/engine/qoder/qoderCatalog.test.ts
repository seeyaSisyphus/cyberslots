import { beforeEach, describe, expect, it } from 'vitest';

import type { JsonRpcMessage } from './qoderProtocol';
import { FakeQoderChannel } from './fixtures/fakeChannel';
import { getQoderCatalog, qoderCatalogViews, qoderEffortsForModel, rememberQoderCatalog, resetQoderCatalogForTest } from './qoderCatalog';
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
