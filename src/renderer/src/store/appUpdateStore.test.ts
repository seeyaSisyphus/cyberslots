// @vitest-environment jsdom
/**
 * appUpdateStore 单测：首帧拉取 + 推送订阅的先后竞态、动作型 IPC 的透传与落状态、
 * 失败时的 Toast 反馈、详情弹窗开合。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppUpdateState } from '@shared/appUpdate';
import { setI18nLang } from '../i18nLang';
import { useAppUpdateStore } from './appUpdateStore';
import { useToastStore } from './toastStore';

function makeState(over: Partial<AppUpdateState> = {}): AppUpdateState {
  return {
    status: 'available',
    currentVersion: '1.0.2',
    release: {
      version: '1.0.3',
      tag: 'v1.0.3',
      htmlUrl: 'https://github.com/seeyaSisyphus/cyberslots/releases/tag/v1.0.3',
      publishedAt: null,
      body: '',
      assets: [],
    },
    degraded: false,
    cardVisible: true,
    autoCheck: true,
    lastCheckedAt: 1,
    manual: false,
    error: null,
    skippedVersion: null,
    snoozedUntil: null,
    host: { platform: 'linux', arch: 'x64', translated: false },
    ...over,
  };
}

let push: ((s: AppUpdateState) => void) | undefined;
let unsubscribe: ReturnType<typeof vi.fn>;
let api: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  setI18nLang('zh');
  useAppUpdateStore.setState({ state: null, dialogOpen: false });
  useToastStore.setState({ active: null });
  push = undefined;
  unsubscribe = vi.fn();
  api = {
    appUpdateGet: vi.fn(async () => makeState({ status: 'idle', cardVisible: false })),
    appUpdateCheck: vi.fn(async () => makeState()),
    appUpdateSnooze: vi.fn(async () => makeState({ cardVisible: false, snoozedUntil: 99 })),
    appUpdateHideCard: vi.fn(async () => makeState({ cardVisible: false })),
    appUpdateSkip: vi.fn(async () => makeState({ status: 'upToDate', skippedVersion: '1.0.3' })),
    appUpdateSetAutoCheck: vi.fn(async () => makeState({ autoCheck: false })),
    appUpdateOpenDownload: vi.fn(async () => true),
    appUpdateOpenRelease: vi.fn(async () => true),
    onAppUpdateState: vi.fn((listener: (s: AppUpdateState) => void) => {
      push = listener;
      return unsubscribe;
    }),
  };
  window.cyberslots = api as unknown as typeof window.cyberslots;
});

afterEach(() => {
  setI18nLang('zh');
  useToastStore.setState({ active: null });
});

describe('appUpdateStore.init', () => {
  it('API 不可用（单测 / 旧 preload）→ 静默 no-op', async () => {
    window.cyberslots = {} as unknown as typeof window.cyberslots;
    await expect(useAppUpdateStore.getState().init()).resolves.toBeUndefined();
    expect(useAppUpdateStore.getState().state).toBeNull();
  });

  it('先订阅再拉取：拉取结果落状态，后续推送覆盖', async () => {
    await useAppUpdateStore.getState().init();
    expect(api.onAppUpdateState).toHaveBeenCalledTimes(1);
    expect(useAppUpdateStore.getState().state?.status).toBe('idle');
    push!(makeState());
    expect(useAppUpdateStore.getState().state?.status).toBe('available');
  });

  it('拉取期间已有推送 → 以推送为准（不被较旧的拉取结果覆盖）', async () => {
    let resolveGet: ((s: AppUpdateState) => void) | undefined;
    api.appUpdateGet = vi.fn(
      () =>
        new Promise<AppUpdateState>((resolve) => {
          resolveGet = resolve;
        }),
    );
    const init = useAppUpdateStore.getState().init();
    const newer = makeState({ release: { ...makeState().release!, version: '1.0.4' } });
    push!(newer);
    resolveGet!(makeState({ status: 'idle', cardVisible: false }));
    await init;
    expect(useAppUpdateStore.getState().state).toBe(newer);
  });

  it('拉取失败 → 保持 null 且不弹 Toast', async () => {
    api.appUpdateGet = vi.fn(async () => {
      throw new Error('boom');
    });
    await useAppUpdateStore.getState().init();
    expect(useAppUpdateStore.getState().state).toBeNull();
    expect(useToastStore.getState().active).toBeNull();
  });

  it('并发 init：后返回的旧拉取结果不得覆盖先完成的新初始化', async () => {
    const resolvers: Array<(s: AppUpdateState) => void> = [];
    api.appUpdateGet = vi.fn(
      () =>
        new Promise<AppUpdateState>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const first = useAppUpdateStore.getState().init();
    const second = useAppUpdateStore.getState().init();
    expect(resolvers).toHaveLength(2);
    const newest = makeState({ release: { ...makeState().release!, version: '1.0.4' } });
    resolvers[1]!(newest);
    await second;
    resolvers[0]!(makeState({ status: 'idle', cardVisible: false }));
    await first;
    expect(useAppUpdateStore.getState().state).toBe(newest);
  });

  it('重复 init 会先退订再订阅（StrictMode 双调用）', async () => {
    await useAppUpdateStore.getState().init();
    await useAppUpdateStore.getState().init();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(api.onAppUpdateState).toHaveBeenCalledTimes(2);
  });
});

describe('appUpdateStore 动作', () => {
  it('check / snooze / hideCard / skip / setAutoCheck 各自透传并落返回状态', async () => {
    const s = useAppUpdateStore.getState();
    await s.check();
    expect(api.appUpdateCheck).toHaveBeenCalledTimes(1);
    expect(useAppUpdateStore.getState().state?.status).toBe('available');

    await s.snooze();
    expect(api.appUpdateSnooze).toHaveBeenCalledTimes(1);
    expect(useAppUpdateStore.getState().state?.snoozedUntil).toBe(99);

    await s.hideCard();
    expect(api.appUpdateHideCard).toHaveBeenCalledTimes(1);
    expect(useAppUpdateStore.getState().state?.cardVisible).toBe(false);

    await s.skip('v1.0.3');
    expect(api.appUpdateSkip).toHaveBeenCalledWith('v1.0.3');
    expect(useAppUpdateStore.getState().state?.skippedVersion).toBe('1.0.3');

    await s.skip(null);
    expect(api.appUpdateSkip).toHaveBeenLastCalledWith(null);

    await s.setAutoCheck(false);
    expect(api.appUpdateSetAutoCheck).toHaveBeenCalledWith(false);
    expect(useAppUpdateStore.getState().state?.autoCheck).toBe(false);
  });

  it('动作抛错 → error Toast（带剥离包装后的原因），状态不变', async () => {
    api.appUpdateCheck = vi.fn(async () => {
      throw new Error('Error invoking remote method \'app-update:check\': handler failed');
    });
    await useAppUpdateStore.getState().check();
    const toast = useToastStore.getState().active;
    expect(toast?.kind).toBe('error');
    expect(toast?.message).toContain('操作失败');
    expect(toast?.message).toContain('handler failed');
    expect(toast?.message).not.toContain('invoking remote method');
    expect(useAppUpdateStore.getState().state).toBeNull();
  });

  it('openDownload / openRelease：主进程拒绝（false）或抛错都弹错误 Toast', async () => {
    const s = useAppUpdateStore.getState();
    await s.openDownload('https://github.com/a/b.exe');
    expect(api.appUpdateOpenDownload).toHaveBeenCalledWith('https://github.com/a/b.exe');
    expect(useToastStore.getState().active).toBeNull();

    api.appUpdateOpenDownload = vi.fn(async () => false);
    await s.openDownload('https://evil.example/x');
    expect(useToastStore.getState().active?.message).toBe('无法打开链接');

    useToastStore.setState({ active: null });
    api.appUpdateOpenRelease = vi.fn(async () => {
      throw new Error('no browser');
    });
    await s.openRelease();
    expect(useToastStore.getState().active?.kind).toBe('error');
  });

  it('详情弹窗开合', () => {
    useAppUpdateStore.getState().openDialog();
    expect(useAppUpdateStore.getState().dialogOpen).toBe(true);
    useAppUpdateStore.getState().closeDialog();
    expect(useAppUpdateStore.getState().dialogOpen).toBe(false);
  });
});
