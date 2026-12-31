// @vitest-environment jsdom
/**
 * SettingsView 工具子菜单排序回归测试：
 *   - 左侧工具栏与工具总览页中「技能」紧邻「MCP 服务器」之后，
 *     「跨引擎子代理」排在「技能」之后。
 *   - 点击各条目可正常切换到对应的设置子页。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_XAGENT_SETTINGS } from '@shared/xagent';
import { useChatStore } from '../store/chatStore';
import SettingsView from './SettingsView';

let container: HTMLDivElement;
let root: Root;

function baseSettings(): never {
  return {
    language: 'zh',
    themeMode: 'dark',
    engineOrder: ['codex'],
    engineAvailability: null,
    pricing: { currency: 'usd', usdCnyRate: 7.2, sources: [] },
    engineDefaults: {},
    engineTurnTimeoutMin: 0,
    errorRetry: { enabled: false, maxAttempts: 3, maxDelayMin: 1 },
    collapseLines: 20,
    rightPanelWidth: 420,
    treeWidth: 240,
    logRetentionDays: 14,
    notifications: { taskComplete: true, question: true, error: true },
    browserUse: { enabled: false, mode: 'managed' },
    computerUse: false,
    computerUseMode: 'foreground',
    mcpManager: true,
    mcpServers: [],
    skillManager: true,
    skills: [],
    xagent: { ...DEFAULT_XAGENT_SETTINGS },
  } as never;
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  useChatStore.setState({
    settings: baseSettings(),
    shellView: { kind: 'settings' },
    engineAvailability: null,
    compatAudit: null,
    refreshEngineConfigs: (() => Promise.resolve()) as never,
  });

  window.cyberslots = new Proxy(
    {
      appLoginItemGet: () => Promise.resolve({ supported: false, enabled: false }),
      appContextMenuGet: () => Promise.resolve({ supported: false, enabled: false }),
      extensionRegistryDropped: () => Promise.resolve({ mcp: 0, skills: 0, subagentRoles: 0 }),
      skillState: () => Promise.resolve([]),
      skillDiscovered: () => Promise.resolve([]),
    } as unknown as typeof window.cyberslots,
    {
      get(target, prop) {
        if (prop in target) return (target as unknown as Record<string, unknown>)[prop as string];
        if (typeof prop === 'string' && !prop.startsWith('__')) return () => Promise.resolve(undefined);
        return Reflect.get(target, prop);
      },
    },
  );
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  useChatStore.setState({
    shellView: null,
    settings: null,
  });
  vi.restoreAllMocks();
});

describe('SettingsView 工具菜单排序', () => {
  it('左侧栏与工具总览页均按「MCP 服务器 → 技能 → 跨引擎子代理」排列且可正常切换页面', async () => {
    await act(async () => {
      root.render(<SettingsView />);
    });

    const asideLabels = Array.from(container.querySelectorAll('aside button')).map(
      (b) => b.textContent?.trim() ?? '',
    );
    const mcpIdx = asideLabels.indexOf('MCP 服务器');
    const skillsIdx = asideLabels.indexOf('技能');
    const xagentIdx = asideLabels.indexOf('跨引擎子代理');

    expect(mcpIdx).toBeGreaterThan(-1);
    expect(skillsIdx).toBe(mcpIdx + 1);
    expect(xagentIdx).toBe(skillsIdx + 1);

    // 打开「工具」总览页，校验卡片索引顺序同源一致
    const toolsBtn = Array.from(container.querySelectorAll('aside button')).find(
      (b) => b.textContent?.trim() === '工具',
    ) as HTMLButtonElement | undefined;
    expect(toolsBtn).toBeDefined();
    await act(async () => {
      toolsBtn!.click();
    });

    const overviewCards = Array.from(
      container.querySelectorAll('section[data-settings-section] button'),
    ).map((b) => b.textContent ?? '');
    const cardMcp = overviewCards.findIndex((t) => t.includes('MCP 服务器'));
    const cardSkills = overviewCards.findIndex((t) => t.includes('技能'));
    const cardXagent = overviewCards.findIndex((t) => t.includes('跨引擎子代理'));

    expect(cardMcp).toBeGreaterThan(-1);
    expect(cardSkills).toBe(cardMcp + 1);
    expect(cardXagent).toBe(cardSkills + 1);

    // 验证导航路由正确落到技能页与跨引擎子代理页
    const skillsBtn = Array.from(container.querySelectorAll('aside button')).find(
      (b) => b.textContent?.trim() === '技能',
    ) as HTMLButtonElement;
    await act(async () => {
      skillsBtn.click();
    });
    expect(container.querySelector('h1[data-settings-title]')?.textContent).toBe('技能');

    const xagentBtn = Array.from(container.querySelectorAll('aside button')).find(
      (b) => b.textContent?.trim() === '跨引擎子代理',
    ) as HTMLButtonElement;
    await act(async () => {
      xagentBtn.click();
    });
    expect(container.querySelector('h1[data-settings-title]')?.textContent).toBe('跨引擎子代理');
  });

  it('左侧栏「赛马」紧随「引擎」组之后、「工具」组之前（与手机端同序）', async () => {
    await act(async () => {
      root.render(<SettingsView />);
    });

    const asideLabels = Array.from(container.querySelectorAll('aside button')).map(
      (b) => b.textContent?.trim() ?? '',
    );
    const enginesIdx = asideLabels.indexOf('引擎');
    const raceIdx = asideLabels.indexOf('赛马');
    const toolsIdx = asideLabels.indexOf('工具');

    expect(enginesIdx).toBeGreaterThan(-1);
    expect(raceIdx).toBeGreaterThan(enginesIdx);
    expect(toolsIdx).toBe(raceIdx + 1);
  });
});
