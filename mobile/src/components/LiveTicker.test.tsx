/**
 * @vitest-environment jsdom
 *
 * LiveTicker 行为锁定：只展示当前未封闭回合的动态（turn_end/user 边界截断）；
 * 工具行 = toolLabel 动词+对象、thinking 流式 = 思考中、text 流式 = 行尾摘录；
 * stream 通道在落盘流式段缺席时补活正文行；无活动整卡不渲染；折叠收成单行。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import React from 'react';

import { LiveTicker } from './LiveTicker';
import { useI18nStore } from '../i18n';
import type { RemoteMessage } from '../rpc/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

type StreamProp = { turnId: number; text: string; ended?: boolean } | null;

function msg(partial: { id: string; kind: RemoteMessage['kind'] } & Record<string, unknown>): RemoteMessage {
  return { turnId: 1, createdAt: 1, ...partial } as unknown as RemoteMessage;
}

function renderTicker(items: RemoteMessage[], stream: StreamProp = null): void {
  act(() => {
    root.render(React.createElement(LiveTicker, { messages: items, stream }));
  });
}

describe('LiveTicker', () => {
  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('无活动（回合已封闭）整卡不渲染', () => {
    renderTicker([
      msg({ id: 'u1', kind: 'user', text: 'hi' }),
      msg({ id: 't1', kind: 'tool_call', toolKind: 'read', toolName: 'read', title: 'Read a.ts', locations: ['a.ts'], status: 'completed' }),
      msg({ id: 'e1', kind: 'turn_end' }),
    ]);
    expect(host.firstChild).toBeNull();
  });

  it('当前回合：工具动词+对象、思考中、回复摘录逐行呈现', () => {
    renderTicker([
      msg({ id: 'u1', kind: 'user', text: 'go' }),
      msg({ id: 'th1', kind: 'thinking', text: '…', streaming: true }),
      msg({ id: 't1', kind: 'tool_call', toolKind: 'edit', toolName: 'edit', title: 'Edit src/main.ts', locations: ['src/main.ts'], status: 'in_progress' }),
      msg({ id: 'x1', kind: 'text', text: '第一段\n正在写入配置文件', streaming: true }),
    ]);
    const txt = host.textContent ?? '';
    expect(txt).toContain('执行动态');
    expect(txt).toContain('思考中…');
    expect(txt).toContain('Edited main.ts');
    expect(txt).toContain('正在写入配置文件');
  });

  it('turn_end/user 边界截断：旧回合动作不显示', () => {
    renderTicker([
      msg({ id: 't0', kind: 'tool_call', toolKind: 'execute', toolName: 'bash', title: 'Ran ls', status: 'completed' }),
      msg({ id: 'e1', kind: 'turn_end' }),
      msg({ id: 'u2', kind: 'user', text: 'again' }),
      msg({ id: 't2', kind: 'tool_call', toolKind: 'search', toolName: 'grep', title: 'foo', status: 'in_progress' }),
    ]);
    const txt = host.textContent ?? '';
    expect(txt).toContain('Grepped foo');
    expect(txt).not.toContain('Ran ls');
  });

  it('落盘无流式正文时 stream 通道补活行；ended 后不补', () => {
    renderTicker([msg({ id: 'u1', kind: 'user', text: 'go' })], { turnId: 1, text: '甲\n乙丙丁' });
    expect(host.textContent).toContain('乙丙丁');
    renderTicker([msg({ id: 'u1', kind: 'user', text: 'go' })], { turnId: 1, text: '甲\n乙丙丁', ended: true });
    expect(host.firstChild).toBeNull();
  });

  it('结论驻留：回合结束后展示最终回复结尾（静态、剥 markdown 结构符）；新 user 出现即清空', () => {
    const finalTurn: RemoteMessage[] = [
      msg({ id: 'u1', kind: 'user', text: '查一下' }),
      msg({ id: 't1', kind: 'tool_call', toolKind: 'search', toolName: 'grep', title: 'foo', status: 'completed' }),
      msg({ id: 'x1', kind: 'text', text: '## 结论\n\n- 房价约 750~880 元/晚\n- **国庆**实付 1280~1680 元\n建议 10 月 2 日中午后出行' }),
      msg({ id: 'e1', kind: 'turn_end' }),
    ];
    renderTicker(finalTurn);
    const txt = host.textContent ?? '';
    // 结尾 ≤3 行静态展示（行首 #/-/加粗已剥离）。
    expect(txt).toContain('房价约 750~880 元/晚');
    expect(txt).toContain('国庆实付 1280~1680 元');
    expect(txt).toContain('建议 10 月 2 日中午后出行');
    expect(txt).not.toContain('##');
    expect(txt).not.toContain('Grepped foo'); // 已封闭回合的工具行不混进来
    // 新 user 消息出现 → 驻留结论让位（无进行中内容即整卡隐藏）。
    renderTicker([...finalTurn, msg({ id: 'u2', kind: 'user', text: '继续' })]);
    expect(host.firstChild).toBeNull();
  });

  it('MCP 工具行降噪：mcp__ 标识与 xd:// URI 不外显', () => {
    renderTicker([
      msg({ id: 'u1', kind: 'user', text: 'go' }),
      msg({ id: 't1', kind: 'tool_call', toolKind: 'other', toolName: 'mcp__cyberslots_computer__wait', title: 'xd://mcp__cyberslots_computer_wait', status: 'in_progress' }),
      msg({ id: 't2', kind: 'tool_call', toolKind: 'other', toolName: 'mcp__cyberslots_browser__click', title: 'xd://mcp__cyberslots_browser_click', locations: ['xd://mcp__cyberslots_browser_click'], status: 'completed' }),
    ]);
    const txt = host.textContent ?? '';
    expect(txt).not.toContain('mcp__');
    expect(txt).not.toContain('xd://');
    expect(txt).toContain('Wait');
    expect(txt).toContain('Browsed');
  });

  it('思考收尾同口径：实时正文已写出（未落盘的正文尾巴 = 收尾证据）时不再报「思考中…」', () => {
    renderTicker(
      [msg({ id: 'u1', kind: 'user', text: 'go' }), msg({ id: 'th1', kind: 'thinking', text: '推理', streaming: true })],
      { turnId: 1, text: '正文开头' },
    );
    const txt = host.textContent ?? '';
    expect(txt).toContain('正文开头');
    expect(txt).not.toContain('思考中…');
  });

  it('同回合后段思考（实时正文与落盘全等）：仍报「思考中…」，不误收尾', () => {
    renderTicker(
      [
        msg({ id: 'u1', kind: 'user', text: 'go' }),
        msg({ id: 'x1', kind: 'text', text: '已有正文' }),
        msg({ id: 'th2', kind: 'thinking', text: '后段推理', streaming: true }),
      ],
      { turnId: 1, text: '已有正文' },
    );
    expect(host.textContent ?? '').toContain('思考中…');
  });

  it('折叠后只留最新一行', () => {
    renderTicker([
      msg({ id: 'u1', kind: 'user', text: 'go' }),
      msg({ id: 't1', kind: 'tool_call', toolKind: 'read', toolName: 'read', title: 'Read a.ts', locations: ['a.ts'], status: 'completed' }),
      msg({ id: 't2', kind: 'tool_call', toolKind: 'edit', toolName: 'edit', title: 'Edit b.ts', locations: ['b.ts'], status: 'in_progress' }),
    ]);
    expect(host.textContent).toContain('Read a.ts');
    const btn = host.querySelector('button[aria-label="收起执行动态"]')!;
    act(() => btn.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(host.textContent).not.toContain('Read a.ts');
    expect(host.textContent).toContain('Edited b.ts');
  });
});
