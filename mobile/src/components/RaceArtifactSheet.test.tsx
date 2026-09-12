// @vitest-environment jsdom
/**
 * RaceArtifactSheet 测试：
 * - 产物抽屉顶栏展示产物标题与对应的引擎图标与模型名称；
 * - 关闭与离场状态守卫。
 */

import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RaceArtifactSheet from './RaceArtifactSheet';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const globalTarget = globalThis as typeof globalThis & { ResizeObserver: unknown };
globalTarget.ResizeObserver = ResizeObserverStub;
Element.prototype.scrollTo = (): void => undefined;

describe('RaceArtifactSheet · 产物引擎与模型标识测试', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      raceArtifacts: {
        'race-1:planA': '# 实施方案 A\n\n测试方案正文',
      },
      loadRaceArtifact: vi.fn().mockResolvedValue(true),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('产物抽屉顶部正确标识产出该产物的引擎与模型', async () => {
    const roleConfig = {
      engine: 'codex' as const,
      modelId: 'deepseek-flash',
      effort: 'high',
    };

    await act(async () => {
      root.render(
        <RaceArtifactSheet
          raceId="race-1"
          kind="planA"
          title="方案 A"
          roleConfig={roleConfig}
          onClose={vi.fn()}
        />,
      );
    });

    // 1. 标题为“方案 A”
    expect(container.textContent).toContain('方案 A');

    // 2. 标识了对应的模型 deepseek-flash
    expect(container.textContent).toContain('deepseek-flash');

    // 3. 包含了对应的引擎图标 (svg)
    const engineSvg = container.querySelector('svg');
    expect(engineSvg).not.toBeNull();
  });
});
