/**
 * @vitest-environment jsdom
 *
 * AntigravityWarmup 设置卡的同步编辑态回归：
 * - 服务端 settings 重投递即便换了对象引用、取值等价，也不得清掉用户未失焦的 prompt 草稿；
 * - 只聚焦未编辑时，期间到达的服务端新 prompt 在失焦后接管视图，且不把旧草稿写回；
 * - 初次 `antigravity.warmupStatus` 拉取与并发 `antigravity.warmup` 推送交错时，
 *   依赖 `remoteSyncGate` 的因果版本，迟到旧拉取不得覆盖新推送状态。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { __BUILD_AT__: string }).__BUILD_AT__ = '2026-11-14T00:00:00.000Z';

vi.mock('../../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal<typeof import('../../rpc/client')>()),
);
vi.mock('../../hooks/useAutoUpdate', () => ({ useAutoUpdate: () => ({ checking: false, checkNow: vi.fn() }) }));
vi.mock('../PushSettings', () => ({ PushSettings: () => null }));
vi.mock('../PushDeviceManager', () => ({ PushDeviceManager: () => null }));

import type { AntigravityAccountPoolSnapshot } from '@shared/antigravity';
import type { AntigravityWarmupStatus } from '@shared/antigravityWarmup';
import type { RemoteSyncEnvelopeMeta } from '@shared/remoteSync';

import { useI18nStore } from '../../i18n';
import { attachRpcSync } from '../../rpc/client';
import type { PublicSettings } from '../../rpc/protocol';
import { client, useRemoteStore } from '../../store/remoteStore';
import { remoteSyncGate } from '../../store/syncRequestGate';
import { AntigravityWarmup } from './AntigravityWarmup';

const callMock = vi.spyOn(client, 'call');
const realSettings = useRemoteStore.getState().settings;
const realWarmupStatus = useRemoteStore.getState().antigravityWarmupStatus;

const singlePool: AntigravityAccountPoolSnapshot = {
  activeSlot: 1,
  queriedAt: 1,
  multiAccountSupported: false,
  accounts: [{ slot: 1, isolated: false, configured: true, status: 'ready', email: 'win@example.com' }],
};

function baseSettings(prompt = 'initial-p'): PublicSettings {
  return {
    themeMode: 'dark',
    language: 'zh',
    closeBehavior: 'tray',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    engineOrder: ['antigravity'],
    workspaces: [],
    notifications: { taskComplete: true, question: true, error: true },
    vision: { enabled: false },
    browserUse: { enabled: true, mode: 'builtin' },
    computerUse: false,
    computerUseMode: 'foreground',
    engineTurnTimeoutMin: 60,
    engineDefaults: {},
    antigravityWarmup: {
      enabled: false,
      slots: [1],
      prompt,
      channels: {
        thirdParty: { enabled: true },
        gemini: { enabled: true },
        argon: { enabled: true },
      },
    },
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  remoteSyncGate.resetAll();
  useI18nStore.setState({ locale: 'zh' });
  useRemoteStore.setState({ settings: baseSettings(), antigravityWarmupStatus: null });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  // packGate：每个 createRoot 必须在 afterEach 卸载。
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  useRemoteStore.setState({ settings: realSettings, antigravityWarmupStatus: realWarmupStatus });
  remoteSyncGate.resetAll();
  vi.clearAllMocks();
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await Promise.resolve();
  });
}

async function renderWarmup(commit: (patch: unknown) => void): Promise<void> {
  await act(async () => {
    root.render(<AntigravityWarmup pool={singlePool} models={[]} commit={commit} />);
  });
  await flush();
}

function promptInput(): HTMLInputElement {
  const input = host.querySelector<HTMLInputElement>('input[aria-label="预热词"]');
  expect(input).toBeTruthy();
  return input!;
}

const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;

describe('AntigravityWarmup · 设置同步与编辑态', () => {
  it('值等价的重投递（新对象引用）保留用户未失焦的 prompt 草稿', async () => {
    callMock.mockResolvedValue({ running: false, activeSlots: [1], accounts: [] });
    const commit = vi.fn();

    await renderWarmup(commit);
    const input = promptInput();
    expect(input.value).toBe('initial-p');

    await act(async () => {
      input.focus();
      valueSetter.call(input, '用户正在输入的草稿');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input.value).toBe('用户正在输入的草稿');

    const current = useRemoteStore.getState().settings!;
    const cloned = JSON.parse(JSON.stringify(current)) as PublicSettings;
    expect(cloned).not.toBe(current);
    expect(cloned.antigravityWarmup).not.toBe(current.antigravityWarmup);
    expect(cloned.antigravityWarmup).toEqual(current.antigravityWarmup);

    await act(async () => {
      useRemoteStore.setState({ settings: cloned });
      await Promise.resolve();
    });

    // 值签名相等：不得用服务端快照覆盖本地编辑态。
    expect(input.value).toBe('用户正在输入的草稿');
    expect(commit).not.toHaveBeenCalled();
  });

  it('只聚焦未编辑：期间服务端 prompt 更新在失焦后接管视图，且不把旧草稿写回', async () => {
    callMock.mockResolvedValue({ running: false, activeSlots: [1], accounts: [] });
    const commit = vi.fn();

    await renderWarmup(commit);
    const input = promptInput();
    expect(input.value).toBe('initial-p');

    await act(async () => {
      input.focus();
    });

    await act(async () => {
      useRemoteStore.setState({ settings: baseSettings('server-prompt') });
      await Promise.resolve();
    });
    // 聚焦期间不打断视图（仍是焦点上的旧草稿）。
    expect(input.value).toBe('initial-p');
    expect(commit).not.toHaveBeenCalled();

    await act(async () => {
      input.blur();
    });
    expect(input.value).toBe('server-prompt');
    expect(commit).not.toHaveBeenCalled();
  });

  it('初次 warmupStatus 拉取与并发 warmup 推送交错：迟到旧拉取不得覆盖新推送状态', async () => {
    let resolveStatus!: (value: AntigravityWarmupStatus) => void;
    const pullSync: RemoteSyncEnvelopeMeta = {
      lane: 'antigravityWarmup',
      producerEpoch: 'e1',
      revision: 1,
      key: '*',
      authoritative: true,
    };
    callMock.mockImplementation(((method: string) => {
      if (method === 'antigravity.warmupStatus') {
        const pending = new Promise<AntigravityWarmupStatus>((resolve) => {
          resolveStatus = resolve;
        });
        return attachRpcSync(pending, pullSync);
      }
      return Promise.resolve(undefined);
    }) as never);

    remoteSyncGate.setAuthoritativeEpoch('e1');
    const commit = vi.fn();
    await renderWarmup(commit);
    expect(callMock).toHaveBeenCalledWith('antigravity.warmupStatus', {}, 20_000);

    // 拉取在途：并发推送带来更新的 revision 与运行态。
    const pushedStatus: AntigravityWarmupStatus = {
      running: true,
      activeSlots: [1],
      accounts: [],
      lastRunAt: 1_800_000_000_000,
    };
    await act(async () => {
      useRemoteStore.getState().handleEvent('antigravity.warmup', pushedStatus, {
        lane: 'antigravityWarmup',
        producerEpoch: 'e1',
        revision: 2,
        key: '*',
        authoritative: true,
      } as RemoteSyncEnvelopeMeta);
    });
    expect(useRemoteStore.getState().antigravityWarmupStatus).toEqual(pushedStatus);
    expect(remoteSyncGate.getCursor('antigravityWarmup').authoritativeRevision).toBe(2);

    // 旧拉取最后返回：acceptScalarPull 判 stale_authoritative，组件不得回写。
    await act(async () => {
      resolveStatus({ running: false, activeSlots: [], accounts: [] });
      await Promise.resolve();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(useRemoteStore.getState().antigravityWarmupStatus).toEqual(pushedStatus);
    expect(host.textContent).toContain('预热中…');
    expect(remoteSyncGate.getCursor('antigravityWarmup').authoritativeRevision).toBe(2);
  });
});
