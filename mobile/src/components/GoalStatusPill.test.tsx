/**
 * @vitest-environment jsdom
 *
 * GoalStatusPill：引擎真实 goal 状态经 session.runtime 投影驱动 ——
 * 有 goal 显示状态标签/目标正文/计时（m:ss），goal 为 null 不渲染。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import React from 'react';

import GoalStatusPill from './GoalStatusPill';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SessionRuntimeView } from '../rpc/protocol';

function runtimeWithGoal(goal: SessionRuntimeView['goal']): SessionRuntimeView {
  return {
    models: { current: 'k3-256k', available: ['k3-256k'] },
    modes: { current: 'default', available: ['default'], planMode: false },
    goal,
  };
}

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

describe('GoalStatusPill', () => {
  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({ runtimeBySession: {} });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  function renderPill(sessionId: string): HTMLElement {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    act(() => {
      root.render(<GoalStatusPill sessionId={sessionId} />);
    });
    return host;
  }

  it('有活跃 goal：显示状态标签、目标正文与外推计时', () => {
    useRemoteStore.setState({
      runtimeBySession: {
        s1: runtimeWithGoal({ objective: '修复全部类型错误', status: 'active', tokensUsed: 120, timeUsedSeconds: 65 }),
      },
    });
    const host = renderPill('s1');
    expect(host.textContent).toContain('目标进行中');
    expect(host.textContent).toContain('修复全部类型错误');
    expect(host.textContent).toContain('1:05');
  });

  it('暂停态：显示已暂停且计时不外推', () => {
    useRemoteStore.setState({
      runtimeBySession: {
        s1: runtimeWithGoal({ objective: '长跑任务', status: 'paused', tokensUsed: 0, timeUsedSeconds: 3723 }),
      },
    });
    const host = renderPill('s1');
    expect(host.textContent).toContain('目标已暂停');
    expect(host.textContent).toContain('1:02:03');
  });

  it('goal 为 null / 缺省：不渲染', () => {
    useRemoteStore.setState({ runtimeBySession: { s1: runtimeWithGoal(null) } });
    const host = renderPill('s1');
    expect(host.textContent).toBe('');
  });

  it('goal 从有到无（complete/clear）：横条消失', () => {
    useRemoteStore.setState({
      runtimeBySession: {
        s1: runtimeWithGoal({ objective: '收敛回归', status: 'active', tokensUsed: 0, timeUsedSeconds: 3 }),
      },
    });
    const host = renderPill('s1');
    expect(host.textContent).toContain('收敛回归');
    act(() => {
      useRemoteStore.setState({ runtimeBySession: { s1: runtimeWithGoal(null) } });
    });
    expect(host.textContent).toBe('');
  });

  // 轮次进度（仅 dsh）：引擎侧自动续跑的唯一进度语义。
  it('★ dsh 有轮次字段：显示 第 N 轮 · 上限 M', () => {
    useRemoteStore.setState({
      runtimeBySession: {
        s1: runtimeWithGoal({
          objective: '跑满四轮', status: 'active', tokensUsed: 0, timeUsedSeconds: 12,
          roundsStarted: 4, maxGoalRounds: 256,
        }),
      },
    });
    const host = renderPill('s1');
    expect(host.textContent).toContain('第 4 轮');
    expect(host.textContent).toContain('上限 256');
  });

  it('roundsStarted 缺省按 0（goal 刚建、尚未起续跑轮）', () => {
    useRemoteStore.setState({
      runtimeBySession: {
        s1: runtimeWithGoal({ objective: '刚建', status: 'active', tokensUsed: 0, timeUsedSeconds: 1, maxGoalRounds: 256 }),
      },
    });
    const host = renderPill('s1');
    expect(host.textContent).toContain('第 0 轮');
  });

  it('无轮次字段（codex/kimi 等）：不显示轮次（零回归）', () => {
    useRemoteStore.setState({
      runtimeBySession: {
        s1: runtimeWithGoal({ objective: 'codex 目标', status: 'active', tokensUsed: 120, timeUsedSeconds: 65 }),
      },
    });
    const host = renderPill('s1');
    expect(host.textContent).toContain('codex 目标');
    expect(host.textContent).not.toContain('轮');
  });
});
