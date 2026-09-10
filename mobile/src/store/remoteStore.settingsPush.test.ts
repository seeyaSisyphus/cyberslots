/**
 * @vitest-environment jsdom
 *
 * 手机端 settings.updated 推送消费（跨端设置对齐）：
 * 桌面侧改公开设置（桌面设置页或另一台设备）后主进程广播权威投影，
 * 本机必须直接覆盖本地快照，否则会拿着旧值继续渲染/回写，形成跨端互相覆盖。
 */
import { describe, expect, it } from 'vitest';

import { useRemoteStore } from './remoteStore';
import type { PublicSettings } from '../rpc/protocol';

function seed(settings: PublicSettings | null): void {
  useRemoteStore.setState({ settings });
}

describe('手机端 settings.updated 推送', () => {
  it('权威投影直接覆盖本地 settings（含 engineDefaults）', () => {
    seed({ engineOrder: ['codex'], engineDefaults: { codex: { modelId: 'old' } } } as unknown as PublicSettings);
    const next = {
      engineOrder: ['codex', 'kimi'],
      engineDefaults: { codex: { modelId: 'gpt-5', effort: 'high' } },
    } as unknown as PublicSettings;
    useRemoteStore.getState().handleEvent('settings.updated', next);
    expect(useRemoteStore.getState().settings).toEqual(next);
  });

  it('异常/空载荷忽略，不清空本地设置', () => {
    const keep = { engineOrder: ['codex'], engineDefaults: {} } as unknown as PublicSettings;
    seed(keep);
    useRemoteStore.getState().handleEvent('settings.updated', undefined);
    expect(useRemoteStore.getState().settings).toEqual(keep);
    useRemoteStore.getState().handleEvent('settings.updated', { themeMode: 'dark' });
    expect(useRemoteStore.getState().settings).toEqual(keep);
  });
});
