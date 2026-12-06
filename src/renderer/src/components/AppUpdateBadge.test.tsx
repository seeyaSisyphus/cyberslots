// @vitest-environment jsdom
/**
 * AppUpdateBadge 单测：无可用更新时零占位；有新版时常驻并可打开详情弹窗；
 * 检查中（已知有新版）不闪退。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AppUpdateState } from '@shared/appUpdate';
import { setI18nLang } from '../i18nLang';
import { useAppUpdateStore } from '../store/appUpdateStore';
import { AppUpdateBadge } from './AppUpdateBadge';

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
    cardVisible: false,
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

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setI18nLang('zh');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useAppUpdateStore.setState({ state: null, dialogOpen: false });
  act(() => {
    root.render(<AppUpdateBadge />);
  });
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  setI18nLang('zh');
});

describe('AppUpdateBadge', () => {
  it('无状态 / 已是最新 / 已跳过 / 版本不可解析 → 零占位', () => {
    expect(container.querySelector('[data-app-update-badge]')).toBeNull();

    for (const over of [
      { status: 'upToDate' as const, release: { ...makeState().release!, version: '1.0.2' } },
      { status: 'upToDate' as const, skippedVersion: '1.0.3' },
      { release: { ...makeState().release!, version: 'release-2026-12-06' } },
    ]) {
      act(() => {
        useAppUpdateStore.setState({ state: makeState(over) });
      });
      expect(container.querySelector('[data-app-update-badge]')).toBeNull();
    }
  });

  it('有新版：渲染徽标（无障碍名称带版本号），点击打开详情弹窗', () => {
    act(() => {
      useAppUpdateStore.setState({ state: makeState() });
    });
    const badge = container.querySelector('[data-app-update-badge]');
    expect(badge).not.toBeNull();
    const btn = badge!.querySelector('button') as HTMLButtonElement;
    expect(btn.getAttribute('aria-label')).toBe('有新版本 v1.0.3');
    expect(useAppUpdateStore.getState().dialogOpen).toBe(false);
    act(() => {
      btn.click();
    });
    expect(useAppUpdateStore.getState().dialogOpen).toBe(true);
  });

  it('重新检查期间（status=checking）已知有新版 → 徽标不闪退', () => {
    act(() => {
      useAppUpdateStore.setState({ state: makeState({ status: 'checking' }) });
    });
    expect(container.querySelector('[data-app-update-badge]')).not.toBeNull();
  });
});
