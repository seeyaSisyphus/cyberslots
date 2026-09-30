// @vitest-environment jsdom
/**
 * RaceResultCard 赛马结果卡片测试：
 * - 赛马结束后回流到主对话的消息渲染为可折叠结果卡片；
 * - 支持解析消息文本中的【最终方案】正文并渲染；
 * - 包含审计/交付徽标、最终方案正文折叠展开、以及查看完整赛马按钮。
 */

import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MessageBubble } from './MessageBubble';
import { useI18nStore } from '../i18n';
import type { RemoteMessage } from '../rpc/protocol';



const globalTarget = globalThis as typeof globalThis & { ResizeObserver: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };

describe('RaceResultCard · 赛马结果卡片与最终方案查看测试', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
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

    // 3. 查看完整赛马按钮
    expect(text).toContain('查看完整赛马');

    // 4. 点击展开查看最终方案正文
    const toggleBtn = container.querySelector('button');
    expect(toggleBtn).not.toBeNull();
    await act(async () => {
      toggleBtn?.click();
    });

    expect(container.textContent).toContain('核心架构设计说明');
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

    // 点击展开验证最终方案正文提取
    const toggleBtn = container.querySelector('button');
    await act(async () => {
      toggleBtn?.click();
    });

    expect(container.textContent).toContain('最终方案正文内容');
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
    expect(text).toContain('审计未通过，交付为人工放行');

    // 过短方案警告：展开后呈现
    await act(async () => {
      container.querySelector('button')?.click();
    });
    expect(container.textContent).toContain('最终方案内容过短');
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
    expect(text).toContain('审计未通过，交付为人工放行');
  });
});
