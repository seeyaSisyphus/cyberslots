// @vitest-environment jsdom
/**
 * SettingsPi 定向回归 —— Pi 设置卡的 CLI 路径 / 安装态 / 模型目录来源。
 *
 * 事故背景：M4 合并后 SettingsView 没有 Pi 子页卡片，CLI 路径与目录来源不可见；
 * 无活会话时 `piModels` 为空，用户只能看到「跟随默认」却不知道原因。本卡把
 * 「目录来自 Pi 会话/只读探针」「首次会话前跟随引擎默认」如实说清，并提供
 * `piCliPath` 覆盖与目录刷新入口。
 */

import { act, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PiCatalogSnapshot } from '@shared/ipc';
import type { EngineConfigsSnapshot, PiConfigSnapshot } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { resetEngineConfigsRequestStateForTest } from '../store/engineConfigsRefresh';
import { resetPiCatalogLoaderForTest } from '../store/piCatalogLoader';
import { resetPiCatalogRevision } from '../store/piCatalogRevision';
import { zh } from '../i18n/domains/settings';
import { PiConfigCard } from './SettingsPi';

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
/** 测试会替换 store action；beforeEach 必须恢复真实实现（否则后续用例继承 mock）。 */
const realRefreshTracked = useChatStore.getState().refreshEngineConfigsTracked;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    piCatalogGet: vi.fn().mockResolvedValue({ models: [] }),
  };
  useChatStore.setState({
    settings: { language: 'zh', piCliPath: '', piHiddenModels: [] } as never,
    piModels: [],
    refreshEngineConfigsTracked: realRefreshTracked,
  });
  resetPiCatalogRevision();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  resetPiCatalogLoaderForTest();
  resetEngineConfigsRequestStateForTest();
  vi.restoreAllMocks();
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function engineSnapshot(pi: PiConfigSnapshot): EngineConfigsSnapshot {
  return {
    kimi: { exists: true, providers: [] },
    codex: { exists: true, catalogModels: [], model: '', reasoningEffort: '', multiAgentV2: false, multiAgent: false, agentsEnabled: false },
    opencode: { installed: true },
    omp: { installed: true },
    claude: { installed: true },
    dsh: { installed: true },
    pi,
  } as never;
}

/** 顶层测试壳：hooks 必须无条件执行（hooks-guard），每例的数据/回调经 props 注入。 */
function ConfigHarness({
  initialSnap,
  onApplied,
}: {
  initialSnap: EngineConfigsSnapshot;
  onApplied?: (snap: EngineConfigsSnapshot) => void;
}): JSX.Element {
  const refreshTracked = useChatStore((s) => s.refreshEngineConfigsTracked);
  const [snap, setSnap] = useState<EngineConfigsSnapshot>(initialSnap);
  useEffect(() => {
    void refreshTracked(true).then((next) => {
      if (!next.stale) {
        setSnap(next.snap);
        onApplied?.(next.snap);
      }
    });
  }, [refreshTracked, onApplied]);
  return <PiConfigCard snap={snap.pi} onSnap={setSnap} />;
}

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
  async function expandGroup(name: string): Promise<void> {
    const head = Array.from(container.querySelectorAll('div')).find(
      (d) => (d.textContent ?? '').startsWith(name) && d.className.includes('cursor-pointer'),
    );
    await act(async () => {
      (head as HTMLElement | undefined)?.click();
    });
  }

  function rowBySlug(slug: string): HTMLElement | undefined {
    return Array.from(container.querySelectorAll<HTMLElement>('div[title]')).find(
      (d) => d.getAttribute('title') === slug,
    );
  }

  it('★ 展示安装版本、CLI 路径与模型目录计数', async () => {
    await act(async () => {
      root.render(<PiConfigCard snap={snapWithModels} />);
    });
    await expandGroup('anthropic');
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
    const refreshEngineConfigsTracked = vi.fn().mockResolvedValue({ snap: nextSnap, stale: false });
    const onSnap = vi.fn();
    useChatStore.setState({ saveSettings, refreshEngineConfigsTracked } as never);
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
    expect(refreshEngineConfigsTracked).toHaveBeenCalledWith(true);
    // 路径保存后必须把新快照写回父级（否则版本/CLI 行仍显示旧值）。
    expect(onSnap).toHaveBeenCalledWith(nextSnap);
  });

  it('★ A pending → blur B：force B 必须真的发出，A 迟到结果不得回写/覆盖 B 错误', async () => {
    const first = deferred<PiCatalogSnapshot>();
    const second = deferred<PiCatalogSnapshot>();
    const piCatalogGet = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    (window as unknown as { cyberslots: { piCatalogGet: typeof piCatalogGet } }).cyberslots.piCatalogGet = piCatalogGet;
    const saveSettings = vi.fn().mockResolvedValue(undefined);
    const nextSnap = { pi: { installed: true, version: '1.5.0' } } as never;
    const refreshEngineConfigsTracked = vi.fn().mockResolvedValue({ snap: nextSnap, stale: false });
    const onSnap = vi.fn();
    useChatStore.setState({ saveSettings, refreshEngineConfigsTracked } as never);
    await act(async () => {
      root.render(<PiConfigCard snap={{ installed: true, version: '1.4.0' }} onSnap={onSnap} />);
      await Promise.resolve();
    });
    // 挂载的 A 请求（非 force）在途。
    expect(piCatalogGet).toHaveBeenCalledTimes(1);
    expect(piCatalogGet).toHaveBeenNthCalledWith(1, false);

    const input = container.querySelector('input') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, '/opt/pi-b');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    // force B 不得被 A 的在途 loading 吞掉。
    expect(piCatalogGet).toHaveBeenCalledTimes(2);
    expect(piCatalogGet).toHaveBeenNthCalledWith(2, true);
    expect(onSnap).toHaveBeenCalledWith(nextSnap);

    // A 迟到：成功但不得把旧目录写回新路径。
    await act(async () => {
      first.resolve({
        models: [
          {
            slug: 'anthropic/faux-a',
            provider: 'anthropic',
            modelID: 'faux-a',
            displayName: 'Faux A',
            efforts: ['off'],
            defaultEffort: 'off',
          },
        ],
        cliIdentity: '/opt/pi-a',
        revision: 1,
      });
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    expect(useChatStore.getState().piModels).toEqual([]);
    expect(container.textContent).not.toContain('Faux A');

    // B 失败：错误必须显示，且 A 的迟到结果不能把它覆盖掉。
    await act(async () => {
      second.resolve({ models: [], error: 'new path probe failed' });
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    expect(container.textContent).toContain('new path probe failed');
    expect(useChatStore.getState().piModels).toEqual([]);
  });

  it('★ A config/catalog pending → B blur → B 全成功 → A 迟到：不得清 B 目录/回写 A CLI', async () => {
    const configA = deferred<EngineConfigsSnapshot>();
    const configB = deferred<EngineConfigsSnapshot>();
    const catalogA = deferred<PiCatalogSnapshot>();
    const catalogB = deferred<PiCatalogSnapshot>();
    const engineConfigsGet = vi
      .fn()
      .mockReturnValueOnce(configA.promise)
      .mockReturnValueOnce(configB.promise);
    const piCatalogGet = vi
      .fn()
      .mockReturnValueOnce(catalogA.promise)
      .mockReturnValueOnce(catalogB.promise);
    (window as unknown as { cyberslots: unknown }).cyberslots = { engineConfigsGet, piCatalogGet };
    const saveSettings = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ saveSettings } as never);

    const modelA = {
      slug: 'anthropic/faux-a',
      provider: 'anthropic',
      modelID: 'faux-a',
      displayName: 'Faux A',
      efforts: ['off'],
      defaultEffort: 'off',
    };
    const modelB = {
      slug: 'anthropic/faux-b',
      provider: 'anthropic',
      modelID: 'faux-b',
      displayName: 'Faux B',
      efforts: ['off', 'max'],
      defaultEffort: 'max',
    };
    const snapA = engineSnapshot({ installed: true, version: '1.4.0', cliPath: '/opt/pi-a', models: [modelA], modelsRevision: 1 });
    const snapB = engineSnapshot({ installed: true, version: '1.5.0', cliPath: '/opt/pi-b', models: [modelB], modelsRevision: 2 });

    await act(async () => {
      root.render(<ConfigHarness initialSnap={snapA} />);
      await Promise.resolve();
    });
    expect(engineConfigsGet).toHaveBeenCalledTimes(1);
    expect(piCatalogGet).toHaveBeenCalledTimes(1);

    const input = container.querySelector('input') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, '/opt/pi-b');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    // B 的 config 与 catalog 都必须真的发出。
    expect(engineConfigsGet).toHaveBeenCalledTimes(2);
    expect(engineConfigsGet).toHaveBeenNthCalledWith(2, true);
    expect(piCatalogGet).toHaveBeenCalledTimes(2);
    expect(piCatalogGet).toHaveBeenNthCalledWith(2, true);

    // B 全成功。
    await act(async () => {
      configB.resolve(snapB);
      catalogB.resolve({ models: [modelB], cliIdentity: '/opt/pi-b', revision: 2 });
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    expect(useChatStore.getState().piModels.map((m) => m.slug)).toEqual(['anthropic/faux-b']);
    await expandGroup('anthropic');
    expect(container.textContent).toContain('/opt/pi-b');
    expect(container.textContent).toContain('1.5.0');
    expect(container.textContent).toContain('Faux B');

    // A 迟到（config 带旧 A 目录 + catalog 带 Faux A）：都不得回写。
    await act(async () => {
      configA.resolve(snapA);
      catalogA.resolve({ models: [modelA] });
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    expect(useChatStore.getState().piModels.map((m) => m.slug)).toEqual(['anthropic/faux-b']);
    expect(container.textContent).toContain('/opt/pi-b');
    expect(container.textContent).not.toContain('/opt/pi-a');
    expect(container.textContent).not.toContain('Faux A');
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
    await expandGroup('anthropic');
    const text = container.textContent ?? '';
    // 旧模型不丢（避免空白惊吓），但本次失败原因不能因 models.length>0 被隐藏。
    expect(text).toContain('Claude Sonnet 4');
    expect(text).toContain('new path probe failed');
  });

  it('★ 模型展示管理：提示用 piHideHint，点眼睛发 piHiddenModelsDelta 增量，隐藏项仍在列表里', async () => {
    const saveSettings = vi.fn().mockResolvedValue(undefined);
    const twoModels: PiConfigSnapshot = {
      ...snapWithModels,
      models: [
        ...snapWithModels.models!,
        {
          slug: 'anthropic/claude-opus-4',
          provider: 'anthropic',
          modelID: 'claude-opus-4',
          displayName: 'Claude Opus 4',
          efforts: ['off', 'max'],
          defaultEffort: 'max',
        },
      ],
    };
    useChatStore.setState({
      settings: { language: 'zh', piCliPath: '', piHiddenModels: ['anthropic/claude-sonnet-4'] } as never,
      saveSettings,
    } as never);
    await act(async () => {
      root.render(<PiConfigCard snap={twoModels} />);
    });
    const text = container.textContent ?? '';
    expect(text).toContain(zh.piHideHint);
    expect(text).toContain(zh.mvShown.replace('{a}', '1').replace('{b}', '2'));

    await expandGroup('anthropic');
    // 已隐藏的模型仍在管理列表里，点击触发 remove 增量。
    const hiddenRow = rowBySlug('anthropic/claude-sonnet-4');
    expect(hiddenRow).toBeTruthy();
    await act(async () => {
      hiddenRow?.click();
    });
    expect(saveSettings).toHaveBeenLastCalledWith({
      piHiddenModelsDelta: { remove: ['anthropic/claude-sonnet-4'] },
    });

    // 未隐藏的模型点击触发 add 增量，且只带 piHiddenModelsDelta。
    await act(async () => {
      rowBySlug('anthropic/claude-opus-4')?.click();
    });
    const last = saveSettings.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(last).toEqual({ piHiddenModelsDelta: { add: ['anthropic/claude-opus-4'] } });
    expect(Object.keys(last)).toEqual(['piHiddenModelsDelta']);
  });
});
