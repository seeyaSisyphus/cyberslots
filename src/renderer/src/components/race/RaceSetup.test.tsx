// @vitest-environment jsdom
/**
 * RaceSetup 桌面端赛马发令角色选择测试：
 * 1. 选手 A/B/C 等只读角色放开 DSH 引擎选择，并渲染只读模式行（标准模式静态胶囊，非下拉）；
 * 2. 执行者（Builder）选择 DSH 引擎时，独立呈现模式下拉行（标准模式 / 极简模式）。
 */

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import RaceSetup from './RaceSetup';

const ENGINE_SNAPSHOT = {
  kimi: { exists: true, providers: [] },
  codex: { exists: true, catalogModels: [], model: '', reasoningEffort: '', multiAgentV2: false, multiAgent: false, agentsEnabled: false },
  opencode: { installed: true },
  'omp-rpc': { installed: true },
  antigravity: { installed: true },
  claude: { installed: true },
  dsh: { installed: true },
};

const roots: Root[] = [];
let container: HTMLDivElement;

function renderSetup(): void {
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<RaceSetup />);
  });
}

describe('RaceSetup DSH 角色选择与模式独立呈现', () => {
  beforeEach(() => {
    const base: Record<string, unknown> = {
      engineConfigsGet: async () => ENGINE_SNAPSHOT,
      opencodeCatalogGet: async () => ({ models: [] }),
      ompCatalogGet: async () => ({ models: [] }),
      dshCatalogGet: async () => ({ models: [] }),
    };
    (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(base, {
      get: (target, prop: string) => target[prop] ?? (() => Promise.resolve([])),
    });

    container = document.createElement('div');
    useRaceStore.setState({
      setupOpen: true,
      races: {},
    });

    useChatStore.setState({
      sessions: [{ id: 's1', title: '测试会话', engine: 'codex', cwd: '/test' } as never],
      activeSessionId: 's1',
      settings: {
        language: 'zh',
        engineOrder: ['codex', 'dsh', 'kimi'],
        race: {
          enableRacerC: false,
          defaultPreJudgeMode: 'off',
          roles: {
            racerA: { engine: 'codex', modelId: 'gpt-5', effort: '' },
            racerB: { engine: 'codex', modelId: 'gpt-5', effort: '' },
            judge: { engine: 'codex', modelId: 'gpt-5', effort: '' },
            builder: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max' },
            auditor: { engine: 'codex', modelId: 'gpt-5', effort: '' },
          },
        },
      } as never,
      engineAvailability: { codex: true, dsh: true, kimi: true } as never,
    });
  });

  afterEach(() => {
    while (roots.length > 0) {
      const r = roots.pop();
      act(() => r?.unmount());
    }
    container.remove();
    document.body.innerHTML = '';
  });

  it('只读角色（如选手 A）可选 DSH 引擎，并渲染只读模式行（非下拉）', () => {
    renderSetup();

    // 找到所有角色行的第一列 span（RaceSetup 经 OverlaySurface portal 到 body）
    const spans = Array.from(document.querySelectorAll('span'));
    const racerASpan = spans.find((s) => s.textContent?.trim() === '选手 A');
    expect(racerASpan).toBeDefined();

    // 找到选手 A 所在行并定位引擎 combobox 触发器
    const racerARow = racerASpan!.closest('.grid') as HTMLElement;
    expect(racerARow).toBeDefined();
    const engineCombobox = racerARow.querySelector('button[role="combobox"]') as HTMLButtonElement;
    expect(engineCombobox).toBeDefined();
    expect(engineCombobox.textContent).toContain('Codex');

    // 点击展开引擎下拉浮层
    act(() => {
      engineCombobox.click();
    });

    // 校验 DSH 选项存在且未被禁用，且文本不含「仅执行者」
    const options = Array.from(document.body.querySelectorAll('[role="option"]'));
    const dshOption = options.find((el) => el.getAttribute('data-value') === 'dsh') as HTMLElement;
    expect(dshOption).toBeDefined();
    expect(dshOption?.getAttribute('aria-disabled')).toBeNull();
    expect(dshOption?.textContent).not.toContain('仅执行者');

    // 切换选手 A 到 DSH 引擎
    act(() => {
      dshOption.click();
    });

    // 验证选手 A 引擎显示为 DeepSeek Harness
    expect(engineCombobox.textContent).toContain('DeepSeek Harness');

    // 验证选手 A 所在容器渲染只读模式行（零点击即可知固定标准模式）
    const racerAContainer = racerARow.parentElement as HTMLElement;
    expect(racerAContainer.textContent).toContain('模式');
    expect(racerAContainer.textContent).toContain('标准模式');
    // 只读呈现：不存在展示「标准模式」的可点 combobox（区别于 Builder 行的 Select）
    const comboboxes = Array.from(racerAContainer.querySelectorAll('button[role="combobox"]'));
    expect(comboboxes.some((b) => b.textContent?.includes('标准模式'))).toBe(false);
  });

  it('执行者（Builder）选 DSH 引擎时，独立展示模式下拉行', () => {
    renderSetup();

    // 找到执行者角色行（portal 到 body）
    const spans = Array.from(document.querySelectorAll('span'));
    const builderSpan = spans.find((s) => s.textContent?.trim() === '执行者');
    expect(builderSpan).toBeDefined();

    const builderRow = builderSpan!.closest('.grid') as HTMLElement;
    expect(builderRow).toBeDefined();
    const builderContainer = builderRow.parentElement as HTMLElement;

    // 执行者默认即为 dsh，应该独立展示模式选择行
    expect(builderContainer.textContent).toContain('模式');
    expect(builderContainer.textContent).toContain('标准模式');

    // 模式 combobox 存在且显示标准模式
    const comboboxes = Array.from(builderContainer.querySelectorAll('button[role="combobox"]'));
    const presetCombobox = comboboxes.find((b) => b.textContent?.includes('标准模式'));
    expect(presetCombobox).toBeDefined();
  });
});
