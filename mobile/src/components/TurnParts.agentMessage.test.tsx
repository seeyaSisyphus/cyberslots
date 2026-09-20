// @vitest-environment jsdom
/**
 * 手机端「代理间消息」工具行的人话化回归（与桌面 `ToolLine.agentMessage.test.tsx` 同款）。
 *
 * 手机端的承载字段与桌面不同：投影把结果正文压平成了 `detail`（见 `rpc/protocol.ts`），
 * 故人话化必须同样认 `detail` —— 这条用例就是钉住该口径的双端一致性。
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import type { RemoteMessage } from '../rpc/protocol';
import { ToolStandalone } from './TurnParts';

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

const REAL_RESULT =
  '{"success":true,"message":"Resuming agent a32c245","resumedAgentId":"a32c245ddeaa58fd4","pin":{"id":"a32c245ddeaa58fd4","name":"a32c245ddeaa58fd4","ref":"737d2d"}}';

function sendMessageCard(): ToolCallMsg {
  return {
    kind: 'tool_call',
    id: 'tc-agent-m1',
    turnId: 1,
    title: 'SendMessage',
    toolKind: 'other',
    toolName: 'SendMessage',
    status: 'completed',
    createdAt: 1789881378522,
    detail: REAL_RESULT,
  } as unknown as ToolCallMsg;
}

let host: HTMLDivElement | undefined;
afterEach(() => {
  host?.remove();
  host = undefined;
});

describe('手机端 ToolLine：代理间消息（SendMessage）', () => {
  it('★ 卡面读作「Resumed 737d2d」（短引用，不是 16 位 uuid）', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={sendMessageCard()} />);
    });
    expect(host.textContent).toContain('Resumed');
    expect(host.textContent).toContain('737d2d');
    expect(host.textContent).not.toContain('a32c245ddeaa58fd4');
    await act(async () => root.unmount());
  });

  it('★ 展开区给人话（引擎那句话 + 目标），不再吐原始 JSON', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={sendMessageCard()} />);
    });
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

  it('解析不出的结果：原文照常进展开区（不吞原文），动词回落为工具名', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const odd = { ...sendMessageCard(), detail: 'plain text result' } as ToolCallMsg;
    await act(async () => {
      root.render(<ToolStandalone msg={odd} />);
    });
    // 行标签仍给人话动词（不带对象），明细回退原文
    expect(host.textContent).toContain('Messaged');
    const btn = host.querySelector('button')!;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(host.textContent).toContain('plain text result');
    await act(async () => root.unmount());
  });
});
