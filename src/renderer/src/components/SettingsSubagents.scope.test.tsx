// @vitest-environment jsdom
/**
 * 设置页子代理卡片的作用域 / 生效状态渲染测试（2026-09-16）。
 *
 * 锁三件事：
 *   1) 设置页内建角色卡写的是**引擎默认**（全引擎会话生效、可在对话中覆盖），
 *      不能标成「仅本对话」——那正是本次要消灭的「显示≠实际」；
 *   2) 待生效计数只在该引擎有待生效会话时出现；
 *   3) kimi 遇外部实例接管时给出「未应用」提示，而不是假装已生效。
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import { KimiSubagentCard, SubagentRolesCard } from './SettingsSubagents';

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useChatStore.setState({
    settings: {
      language: 'zh',
      subagentRoles: {},
      kimiSubagentModel: { model: 'inherit', force: false },
    } as never,
    subagentApply: {},
    subagentApplyDegraded: {},
    opencodeCatalog: { models: [] } as never,
    codexCatalog: [] as never,
    ompCatalog: { models: [] } as never,
    claudeModelLabels: {},
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const renderCard = (node: JSX.Element): string => {
  act(() => root.render(node));
  return container.textContent ?? '';
};

describe('设置页子代理卡片：作用域与生效状态', () => {
  it('codex 内建角色卡标「引擎默认（可覆盖）」，不标「仅本对话」', () => {
    const text = renderCard(<SubagentRolesCard engine="codex" />);
    expect(text).toContain('引擎默认 · 可在对话中覆盖');
    expect(text).not.toContain('仅本对话');
  });

  it('待生效计数：0 不渲染，>0 才出现（并如实报会话数）', () => {
    const idle = renderCard(<SubagentRolesCard engine="omp" />);
    expect(idle).not.toContain('执行结束后自动生效');

    useChatStore.setState({ subagentApply: { omp: 2 } });
    const pending = renderCard(<SubagentRolesCard engine="omp" />);
    expect(pending).toContain('2 个对话执行结束后自动生效');
  });

  it('kimi 卡：引擎级 chip + 外部实例接管时明确提示未应用', () => {
    const plain = renderCard(<KimiSubagentCard />);
    expect(plain).toContain('引擎级');
    expect(plain).not.toContain('写不进去');

    useChatStore.setState({ subagentApplyDegraded: { kimi: true } });
    const degraded = renderCard(<KimiSubagentCard />);
    expect(degraded).toContain('写不进去');
  });
});
