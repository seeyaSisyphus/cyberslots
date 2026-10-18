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

  // 轮次进度（仅 dsh）：引擎侧自动续跑的唯一进度语义（上限为内部 cap 不显示在主行）。
  it('★ dsh 有轮次字段：显示 第 N 轮（不显示上限）', () => {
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
    expect(host.textContent).not.toContain('上限');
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

  // ★ 重进会话不重置计时（用户实测「手机端重新进来就又从 0 显示时间」）。
  // dsh 不给 timeUsedSeconds（恒 0）也无实时时间戳，只有绝对创建时刻 createdAtMs：
  // 组件重挂载时台账条目已回收，若只靠墙钟外推会从 0 重计时。
  it('★ dsh 有 createdAtMs：重挂载后按绝对时刻显示已耗时（不重置为 0）', () => {
    // goal 创建于 3 分 5 秒前（同一次 goal，跨"重进会话"两次挂载）
    const created = Date.now() - 185_000;
    const g = { objective: '长跑目标', status: 'active' as const, tokensUsed: 0, timeUsedSeconds: 0, createdAtMs: created };
    useRemoteStore.setState({ runtimeBySession: { s1: runtimeWithGoal(g) } });
    const first = renderPill('s1').textContent ?? '';
    expect(first).toContain('3:05');
    // 重新进入会话 = 组件卸载重挂载（台账已回收）→ 仍应显示 ~3:05，而非 0:00
    document.body.innerHTML = '';
    useRemoteStore.setState({ runtimeBySession: {} }); // 模拟离开时投影清空
    useRemoteStore.setState({ runtimeBySession: { s1: runtimeWithGoal(g) } });
    const second = renderPill('s1').textContent ?? '';
    expect(second).toContain('3:0'); // 3:05 或 3:06（秒级推进）
    expect(second).not.toContain('0:00');
  });

  it('无 createdAtMs（codex/kimi）：维持原墙钟外推（零回归）', () => {
    useRemoteStore.setState({
      runtimeBySession: {
        s1: runtimeWithGoal({ objective: 'codex', status: 'active', tokensUsed: 0, timeUsedSeconds: 65 }),
      },
    });
    const host = renderPill('s1');
    expect(host.textContent).toContain('1:05');
  });
  it('点击目标标题：弹出完整目标详情对话框（剥离附件标记），只读仅关闭', async () => {
    const rawObjective = '修复所有类型错误【图片 1（附加文本）】';
    useRemoteStore.setState({
      runtimeBySession: {
        s1: runtimeWithGoal({ objective: rawObjective, status: 'active', tokensUsed: 0, timeUsedSeconds: 10 }),
      },
    });
    const host = renderPill('s1');
    expect(host.textContent).toContain('修复所有类型错误');
    expect(host.textContent).not.toContain('【图片');

    // 找到标题按钮并点击
    const titleBtn = host.querySelector('button[aria-label="修复所有类型错误"]');
    expect(titleBtn).toBeTruthy();

    act(() => {
      titleBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 弹窗应出现在 DOM 中，展示清洗后的完整目标
    expect(document.body.textContent).toContain('目标内容');
    expect(document.body.textContent).toContain('修复所有类型错误');
    expect(document.body.textContent).not.toContain('【图片');

    // **只读弹框**：只有关闭，没有「复制正文」（目标正文已在 rail 完整可见，复制入口属冗余）。
    expect(document.body.textContent).not.toContain('复制正文');
    const closeBtn = document.body.querySelector('button');
    expect(closeBtn).toBeTruthy();

    // 弹窗遮罩不包含 backdrop-blur 背景模糊（保持底层内容清晰可见）
    const dialogOverlay = document.body.querySelector('[role="dialog"]');
    expect(dialogOverlay).toBeTruthy();
    expect(dialogOverlay?.className).not.toContain('backdrop-blur');
   });

  it('★ claude 权威面：无上限也显示轮次，并展示上次未达成原因', () => {
    useRemoteStore.setState({
      runtimeBySession: {
        s1: runtimeWithGoal({
          objective: '修复全部测试', status: 'active', tokensUsed: 0, timeUsedSeconds: 5,
          roundsStarted: 2, lastReason: '还有 2 个测试失败',
        }),
      },
    });
    const host = renderPill('s1');
    expect(host.textContent).toContain('第 2 轮');
    expect(host.textContent).toContain('上次未达成：');
    expect(host.textContent).toContain('还有 2 个测试失败');
  });

  it('★ lastReason 进入目标详情弹框（手机端无 hover，完整原因只能在这里看）', () => {
    useRemoteStore.setState({
      runtimeBySession: {
        s1: runtimeWithGoal({
          objective: '修复全部测试', status: 'active', tokensUsed: 0, timeUsedSeconds: 5,
          roundsStarted: 2, lastReason: '还有 2 个测试失败',
        }),
      },
    });
    const host = renderPill('s1');
    const titleBtn = host.querySelector('button[aria-label="修复全部测试"]');
    expect(titleBtn).toBeTruthy();
    act(() => {
      titleBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).toBeTruthy();
    // 只认弹框内的正文：行内第二行也含原因，body 级断言会对「弹框漏带原因」假绿。
    expect(dialog?.textContent).toContain('修复全部测试');
    expect(dialog?.textContent).toContain('上次未达成：');
    expect(dialog?.textContent).toContain('还有 2 个测试失败');
  });

  it('★ 行内水平对齐规范：外层容器 items-center 且子文本统一 leading-[20px] 垂直居中对齐', () => {
    useRemoteStore.setState({
      runtimeBySession: {
        s1: runtimeWithGoal({
          objective: '对齐测试', status: 'active', tokensUsed: 0, timeUsedSeconds: 10,
          roundsStarted: 1, maxGoalRounds: 256,
        }),
      },
    });
    const host = renderPill('s1');
    // 外层容器采用 items-center 垂直居中，与 ChangesStatusPill / LiveScreenPill 等 mobile rails 保持同构
    const row = host.querySelector('.flex.gap-1\\.5');
    expect(row).toBeTruthy();
    expect(row?.className).toContain('items-center');
    expect(row?.className).not.toContain('items-baseline');

    // 文本项均具有统一的 leading-[20px] 保证行高一致
    const textSpans = row?.querySelectorAll('span.leading-\\[20px\\]');
    expect(textSpans?.length).toBeGreaterThanOrEqual(3); // status, round, time

    const titleBtn = row?.querySelector('button.leading-\\[20px\\]');
    expect(titleBtn).toBeTruthy();
  });
});
