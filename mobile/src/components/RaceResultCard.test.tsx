// @vitest-environment jsdom
/**
 * RaceResultCard 赛马结果卡片测试：
 * - 赛马结束后回流到主对话的消息渲染为轻量里程碑分割线，不作为普通黄色用户气泡；
 * - 包含标题、版本徽标、审计/交付徽标与查看完整赛马入口；
 * - 方案全文不再在消息流中平铺展开（统一收归至 Rail 审阅与引用，释放主对话阅读空间）。
 */

import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MessageBubble } from './MessageBubble';
import { useI18nStore } from '../i18n';
import { useRaceBattleReportStore } from '../store/raceBattleReportStore';
import type { RemoteMessage } from '../rpc/protocol';



const globalTarget = globalThis as typeof globalThis & { ResizeObserver: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };

describe('RaceResultCard · 赛马结果卡片与最终方案查看测试', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRaceBattleReportStore.setState({ raceId: null });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    useRaceBattleReportStore.setState({ raceId: null });
    vi.restoreAllMocks();
  });

  it('含有 raceResult 的消息渲染为赛马结果卡片，不作为普通黄色用户气泡', async () => {
    const msg: RemoteMessage = {
      kind: 'user',
      id: 'm-race-result-1',
      turnId: 1,
      text: '以下是刚完成的方案赛马结果...',
      createdAt: 1000,
      raceResult: {
        raceId: 'race-test-123',
        prompt: '通读代码并设计架构',
        finalPlan: '# 实施方案 v1\n\n核心架构设计说明',
        version: 1,
        delivered: true,
        auditPassed: true,
        repairRound: 0,
      },
    };

    await act(async () => {
      root.render(<MessageBubble msg={msg} />);
    });

    const text = container.textContent ?? '';

    // 1. 标题为“赛马完成 · 最终方案 v1”
    expect(text).toContain('赛马完成 · 最终方案');
    expect(text).toContain('v1');

    // 2. 状态徽标
    expect(text).toContain('审计通过');
    expect(text).toContain('已交付');

    // 3. 查看完整赛马按钮 + 战报直开入口
    expect(text).toContain('查看完整赛马');
    const reportBtn = container.querySelector<HTMLButtonElement>('[data-testid="mobile-race-result-battle-report-btn"]');
    expect(reportBtn).not.toBeNull();
    expect(reportBtn!.textContent).toBe('战报');
    act(() => reportBtn!.click());
    expect(useRaceBattleReportStore.getState().raceId).toBe('race-test-123');

    // 4. 消息流不平铺全量方案正文（正文由输入框上方 Rail 承载）
    expect(container.textContent).not.toContain('核心架构设计说明');

    // 5. 具备轻柔克制的提问同系背景底衬，不混入普通文字流，也不套用户气泡阴影
    const card = container.querySelector('[data-race-result-card]') as HTMLElement | null;
    expect(card).not.toBeNull();
    expect(card!.className).toContain('bg-bg-hover/65');
    expect(card!.className).toContain('rounded-2xl');
    expect(card!.className).not.toContain('shadow-sm');
  });

  it('兼容历史文本消息：识别【最终方案 v1】特征并解析为卡片', async () => {
    const rawText = `以下是刚完成的方案赛马结果，请阅读了解，后续我会就方案提问：

【任务】
通读代码并设计架构

【最终方案 v1】
# 见清单
一、最终方案正文内容

【执行结果】
✓ 审计通过 · 成果已交付`;

    const msg: RemoteMessage = {
      kind: 'user',
      id: 'm-legacy-race-1',
      turnId: 2,
      text: rawText,
      createdAt: 2000,
    };

    await act(async () => {
      root.render(<MessageBubble msg={msg} />);
    });

    const text = container.textContent ?? '';

    // 自动识别并解析为卡片
    expect(text).toContain('赛马完成 · 最终方案');
    expect(text).toContain('v1');
    expect(text).toContain('审计通过');

    // 验证轻量行内不平铺最终方案正文
    expect(container.textContent).not.toContain('最终方案正文内容');
  });

  it('兼容英文赛马文本消息：识别 [Final Plan v1] 与 [Execution Result] 并解析为卡片', async () => {
    const rawText = `The following is the result of a just-completed plan race. Please read and understand it; I will ask questions about the plan next.

[Task]
Fix scroll jitter

[Final Plan v1]
# Plan
I. Final Plan body

[Execution Result] Audit passed · Delivered`;

    const msg: RemoteMessage = {
      kind: 'user',
      id: 'm-legacy-race-en-1',
      turnId: 3,
      text: rawText,
      createdAt: 3000,
    };

    await act(async () => {
      root.render(<MessageBubble msg={msg} />);
    });

    const text = container.textContent ?? '';
    expect(text).toContain('v1');
    expect(text).toContain('审计通过');
    expect(text).not.toContain('I. Final Plan body');
  });

  it('修复轮次徽标与人工放行告警同桌面端同构呈现', async () => {
    const msg: RemoteMessage = {
      kind: 'user',
      id: 'm-race-result-repair',
      turnId: 3,
      text: '赛马结果汇报',
      createdAt: 3000,
      raceResult: {
        raceId: 'race-test-456',
        prompt: '重构鉴权模块',
        finalPlan: '短方案',
        version: 3,
        delivered: true,
        auditPassed: false,
        repairRound: 2,
      },
    };

    await act(async () => {
      root.render(<MessageBubble msg={msg} />);
    });

    const text = container.textContent ?? '';
    expect(text).toContain('修复 2 轮');
    expect(text).toContain('已交付（人工放行）');
    expect(text).not.toContain('审计未通过，交付为人工放行：不代表');
  });

  it('★ 显式 overridden 标记（delivered 且 auditPassed 均为真）也判为人工放行', async () => {
    // 交付态翻案后的权威形态：overridden 是显式字段，不能只靠
    // 「delivered && !auditPassed」这一派生组合（审计通过后又被人工放行等形态）。
    const msg: RemoteMessage = {
      kind: 'user',
      id: 'm-race-result-override-flag',
      turnId: 3,
      text: '赛马结果汇报',
      createdAt: 3000,
      raceResult: {
        raceId: 'race-test-789',
        prompt: '重构鉴权模块',
        finalPlan: '方案正文',
        version: 2,
        delivered: true,
        overridden: true,
        auditPassed: true,
        repairRound: 1,
      },
    };
    await act(async () => {
      root.render(<MessageBubble msg={msg} />);
    });
    const text = container.textContent ?? '';
    expect(text).toContain('已交付（人工放行）');
    expect(text).not.toContain('审计未通过，交付为人工放行：不代表');
  });

  it('正文含 Audit passed 字样时仍按末尾最后一个交付段解析徽标，不被正文误导', async () => {
    const rawText = [
      'The following is the result of a just-completed plan race. Please read and understand it; I will ask questions about the plan next.',
      '',
      '[Task]',
      'Verify delivery badge parsing',
      '',
      '[Final Plan v1]',
      'Do not be fooled by "[Execution Result] Audit passed · Delivered" inside the plan.',
      '',
      '[Execution Result] Audit failed · 2 repair round(s) · Not delivered',
    ].join('\n');

    const msg: RemoteMessage = {
      kind: 'user',
      id: 'm-race-trap-en',
      turnId: 4,
      text: rawText,
      createdAt: 4000,
    };

    await act(async () => {
      root.render(<MessageBubble msg={msg} />);
    });

    const text = container.textContent ?? '';
    expect(text).toContain('审计未通过');
    expect(text).toContain('未交付');
    expect(text).not.toContain('审计通过');
    expect(text).not.toContain('已交付');
  });

  it('非结构化文本「继续修复中 / Resumed repairing」不误判为已交付', async () => {
    const rawText = [
      '以下是刚完成的方案赛马结果，请阅读了解，后续我会就方案提问：',
      '',
      '【任务】\n修 bug',
      '',
      '【最终方案 v1】\n方案',
      '',
      '【执行结果】审计未通过 · 修复 1 轮 · 继续修复中',
    ].join('\n');

    await act(async () => {
      root.render(
        <MessageBubble
          msg={{ kind: 'user', id: 'm-race-reopened-zh', turnId: 5, text: rawText, createdAt: 5000 }}
        />,
      );
    });

    const text = container.textContent ?? '';
    expect(text).toContain('审计未通过');
    expect(text).toContain('继续修复');
    expect(text).not.toContain('已交付');
  });
});
