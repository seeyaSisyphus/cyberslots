// @vitest-environment jsdom
/**
 * 桌面临「代理间消息」工具行的人话化回归（与手机端 `TurnParts.agentMessage.test.tsx` 同款）。
 *
 * 事故面（2026-09-21 用户报障）：claude 的 `SendMessage`（给已在跑的代理递消息 / 唤醒它）
 * 结果是一行 JSON，旧口径下卡面只显示工具原名 + 原始 JSON —— 读不出对谁做了什么，
 * 还容易被误当 Task/Agent 的**子代理派发卡**。
 *
 * 语料取自真实会话落盘（`%APPDATA%/CyberSlots/messages/<id>.json`）。
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import { ToolLine } from './MessageItem';

const REAL_RESULT =
  '{"success":true,"message":"Resuming agent a32c245","resumedAgentId":"a32c245ddeaa58fd4","pin":{"id":"a32c245ddeaa58fd4","name":"a32c245ddeaa58fd4","ref":"737d2d"}}';

function sendMessageCard(): Extract<UnifiedMessage, { kind: 'tool_call' }> {
  return {
    kind: 'tool_call',
    id: 'tc-agent-1',
    turnId: 1,
    title: 'SendMessage',
    toolKind: 'other',
    toolName: 'SendMessage',
    status: 'completed',
    createdAt: 1789881378522,
    content: { text: REAL_RESULT },
  } as unknown as Extract<UnifiedMessage, { kind: 'tool_call' }>;
}

let host: HTMLDivElement | undefined;
afterEach(() => {
  host?.remove();
  host = undefined;
});

describe('桌面 ToolLine：代理间消息（SendMessage）', () => {
  it('★ 卡面读作「Resumed 737d2d」，不再只显示工具原名', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<ToolLine msg={sendMessageCard()} />);
    });
    expect(host.textContent).toContain('Resumed');
    expect(host.textContent).toContain('737d2d'); // CLI 的 6 位短引用（不是 16 位 uuid）
    expect(host.textContent).not.toContain('a32c245ddeaa58fd4');
    await act(async () => root.unmount());
  });

  it('★ 展开区给人话（引擎那句话 + 目标），不再吐原始 JSON', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<ToolLine msg={sendMessageCard()} />);
    });
    // 默认折叠：原始 JSON 不以任何形式出现在未展开的卡面
    expect(host.textContent).not.toContain('resumedAgentId');
    const btn = host.querySelector('button')!;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(host.textContent).toContain('Resuming agent a32c245');
    expect(host.textContent).toContain('a32c245ddeaa58fd4 (737d2d)');
    expect(host.textContent).not.toContain('resumedAgentId');
    await act(async () => root.unmount());
  });

  it('非代理消息工具不受影响：原文照常进展开区（回归护栏）', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const bashish = {
      kind: 'tool_call',
      id: 'tc-other-1',
      turnId: 1,
      title: 'ReportFindings',
      toolKind: 'other',
      toolName: 'ReportFindings',
      status: 'completed',
      createdAt: 1,
      content: { text: '{"summary":"ok"}' },
    } as unknown as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    await act(async () => {
      root.render(<ToolLine msg={bashish} />);
    });
    const btn = host.querySelector('button')!;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(host.textContent).toContain('{"summary":"ok"}');
    await act(async () => root.unmount());
  });

  it('兜底的 other 工具行显示状态未知，空正文也可展开说明', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const recovered = {
      ...sendMessageCard(),
      status: 'in_progress',
      content: { bgFallbackSettled: true },
    } as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    await act(async () => {
      root.render(<ToolLine msg={recovered} />);
    });
    expect(host.textContent).toContain('状态未知');
    expect(host.querySelector('svg[aria-label="loading"]')).toBeNull();
    await act(async () => {
      host!.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(host.textContent).toContain('已按回合结束兜底收尾');
    await act(async () => root.unmount());
  });
});
