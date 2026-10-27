// @vitest-environment jsdom
/**
 * SettingsPi 定向回归 —— Pi 设置卡的 CLI 路径 / 安装态 / 模型目录来源。
 *
 * 事故背景：M4 合并后 SettingsView 没有 Pi 子页卡片，CLI 路径与目录来源不可见；
 * 无活会话时 `piModels` 为空，用户只能看到「跟随默认」却不知道原因。本卡把
 * 「目录来自 Pi 会话/只读探针」「首次会话前跟随引擎默认」如实说清，并提供
 * `piCliPath` 覆盖与目录刷新入口。
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PiConfigSnapshot } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { zh } from '../i18n/domains/settings';
import { PiConfigCard } from './SettingsPi';

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    piCatalogGet: vi.fn().mockResolvedValue({ models: [] }),
  };
  useChatStore.setState({
    settings: { language: 'zh', piCliPath: '' } as never,
    piModels: [],
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const snapWithModels: PiConfigSnapshot = {
  installed: true,
  version: '1.4.0',
  cliPath: '/usr/local/bin/pi',
  models: [
    {
      slug: 'anthropic/claude-sonnet-4',
      provider: 'anthropic',
      modelID: 'claude-sonnet-4',
      displayName: 'Claude Sonnet 4',
      efforts: ['off', 'low', 'medium', 'high'],
      defaultEffort: 'high',
    },
  ],
};

describe('PiConfigCard', () => {
  it('★ 展示安装版本、CLI 路径与模型目录计数', async () => {
    await act(async () => {
      root.render(<PiConfigCard snap={snapWithModels} />);
    });
    const text = container.textContent ?? '';
    expect(text).toContain('1.4.0');
    expect(text).toContain('/usr/local/bin/pi');
    expect(text).toContain(zh.piCatalogTitle);
    expect(text).toContain(zh.piCatalogCount.replace('{n}', '1'));
    expect(text).toContain('Claude Sonnet 4');
  });

  it('★ 无活会话/探针失败：如实说明目录来源与失败原因，不伪造模型', async () => {
    (window as unknown as { cyberslots: { piCatalogGet: ReturnType<typeof vi.fn> } }).cyberslots.piCatalogGet =
      vi.fn().mockResolvedValue({ models: [], error: 'Pi returned no models (credentials may not be configured)' });
    await act(async () => {
      root.render(<PiConfigCard snap={{ installed: true, version: '1.4.0' }} />);
    });
    const text = container.textContent ?? '';
    expect(text).toContain(zh.piCatalogEmpty);
    expect(text).toContain('Pi returned no models');
    // 目录空时不会凭空渲染模型 chip。
    expect(text).not.toContain('Claude Sonnet 4');
  });

  it('★ CLI 路径失焦保存到 settings.piCliPath 并刷新快照', async () => {
    const saveSettings = vi.fn().mockResolvedValue(undefined);
    const nextSnap = { pi: { installed: true, version: '1.5.0' } } as never;
    const refreshEngineConfigs = vi.fn().mockResolvedValue(nextSnap);
    const onSnap = vi.fn();
    useChatStore.setState({ saveSettings, refreshEngineConfigs } as never);
    await act(async () => {
      root.render(<PiConfigCard snap={{ installed: true, version: '1.4.0' }} onSnap={onSnap} />);
    });
    const input = container.querySelector('input') as HTMLInputElement;
    expect(input).not.toBeNull();
    await act(async () => {
      // React 受控输入用 value tracker 去重；必须走原生 setter 再派发 input，
      // 否则直接改 .value 会被 React 当成「未变化」而吞掉 onChange。
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, '/opt/pi/bin/pi');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // onChange 的 state 更新要等下一拍才进闭包；blur 必须单独 act，
    // 否则 saveCliPath 读到的仍是旧草稿（''）而直接 return。
    await act(async () => {
      // React 17+ 的 onBlur 委托在 focusout（冒泡）上；直接派发 blur 不会命中。
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await Promise.resolve();
    });
    expect(saveSettings).toHaveBeenCalledWith({ piCliPath: '/opt/pi/bin/pi' });
    expect(refreshEngineConfigs).toHaveBeenCalledWith(true);
    // 路径保存后必须把新快照写回父级（否则版本/CLI 行仍显示旧值）。
    expect(onSnap).toHaveBeenCalledWith(nextSnap);
  });

  it('★ 刷新失败但仍有旧模型：旧目录照常展示，失败原因也必须可见', async () => {
    (window as unknown as { cyberslots: { piCatalogGet: ReturnType<typeof vi.fn> } }).cyberslots.piCatalogGet =
      vi.fn().mockResolvedValue({ models: [], error: 'new path probe failed' });
    useChatStore.setState({ piModels: snapWithModels.models as never });
    await act(async () => {
      root.render(<PiConfigCard snap={{ installed: true, version: '1.4.0' }} />);
    });
    // 挂载时的非 force 加载会因已有缓存短路；这里走显式刷新（force）制造本次失败。
    const refresh = container.querySelector('button[aria-label="刷新模型目录"]') as HTMLButtonElement;
    expect(refresh).not.toBeNull();
    await act(async () => {
      refresh.click();
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    const text = container.textContent ?? '';
    // 旧模型不丢（避免空白惊吓），但本次失败原因不能因 models.length>0 被隐藏。
    expect(text).toContain('Claude Sonnet 4');
    expect(text).toContain('new path probe failed');
  });
});
