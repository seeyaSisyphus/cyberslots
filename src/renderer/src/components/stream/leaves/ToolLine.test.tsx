/**
 * @vitest-environment jsdom
 *
 * ToolLine 入参预览与同文去重回归锚点：
 *  ① 未回结果前 content.text === content.input（含首尾空白）只渲染 1 个格式化 <pre>；
 *  ② 回结果且文本不同时渲染 2 个 <pre>（入参 + 结果）；
 *  ③ 空对象入参 `{}` / `{ }` 一致屏蔽，不出现多余展开入口；
 *  ④ 非 JSON 入参同文时只渲染 1 个 <pre>；
 *  ⑤ 折叠态不触发 JSON.parse（仅展开后懒解析）；
 *  ⑥ SendMessage 类入参回填不得误经 agentMessageDetail 当作结果明细渲染。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import { ToolLine } from './ToolLine';

type ToolMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => { root.unmount(); });
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

async function mountTool(msg: ToolMsg): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<ToolLine msg={msg} />);
  });
  return host;
}

function makeTool(overrides: Partial<ToolMsg> & { content?: ToolMsg['content'] }): ToolMsg {
  return {
    kind: 'tool_call',
    id: 't1',
    turnId: 0,
    toolCallId: 'tc-1',
    title: 'structured_output',
    toolKind: 'other',
    toolName: 'structured_output',
    status: 'completed',
    createdAt: 1,
    ...overrides,
  };
}

describe('ToolLine 入参预览与去重', () => {
  it('未回结果前 content.text 与 content.input 同文（含首尾空白）→ 只渲染 1 个格式化 <pre>', async () => {
    const raw = '{"verdict":"ok","n":1}';
    const host = await mountTool(makeTool({ status: 'in_progress', content: { input: raw, text: `  ${raw}\n` } }));
    await act(async () => {
      host.querySelector('button')!.click();
    });
    const pres = [...host.querySelectorAll('pre')].map((el) => el.textContent ?? '');
    expect(pres).toHaveLength(1);
    expect(pres[0]).toContain('\n  "verdict": "ok"');
  });

  it('已回结果且文本不同 → 渲染入参与结果两个 <pre>', async () => {
    const raw = '{"verdict":"ok"}';
    const host = await mountTool(makeTool({ content: { input: raw, text: 'Structured output recorded.' } }));
    await act(async () => {
      host.querySelector('button')!.click();
    });
    const pres = [...host.querySelectorAll('pre')].map((el) => el.textContent ?? '');
    expect(pres).toHaveLength(2);
    expect(pres[0]).toContain('"verdict": "ok"');
    expect(pres[1]).toBe('Structured output recorded.');
  });

  it('空对象入参 `{}` 与 `{ }` 一致屏蔽，不留空展开入口', async () => {
    for (const empty of ['{}', '{ }']) {
      const host = await mountTool(makeTool({ status: 'in_progress', content: { input: empty, text: empty } }));
      expect(host.querySelector('button')!.getAttribute('aria-expanded')).toBeNull();
    }
  });

  it('非 JSON 同文入参只渲染 1 个 <pre>', async () => {
    const host = await mountTool(makeTool({ status: 'in_progress', content: { input: 'plain text', text: 'plain text' } }));
    await act(async () => {
      host.querySelector('button')!.click();
    });
    const pres = [...host.querySelectorAll('pre')].map((el) => el.textContent ?? '');
    expect(pres).toEqual(['plain text']);
  });

  it('折叠态不渲染 <pre>；展开后显示格式化 JSON，收起过渡期内保留节点不跳变', async () => {
    const host = await mountTool(makeTool({ content: { input: '{"a":1}', text: 'ok' } }));
    expect(host.querySelectorAll('pre')).toHaveLength(0);
    await act(async () => {
      host.querySelector('button')!.click();
    });
    const expandedPres = [...host.querySelectorAll('pre')].map((el) => el.textContent ?? '');
    expect(expandedPres[0]).toContain('\n  "a": 1');
    // 点击收起瞬间 Collapsible 仍在退场过渡，入参 <pre> 必须保留（不提前卸载造成高度跳变）。
    await act(async () => {
      host.querySelector('button')!.click();
    });
    const collapsingPres = [...host.querySelectorAll('pre')].map((el) => el.textContent ?? '');
    expect(collapsingPres[0]).toContain('\n  "a": 1');
  });

  it('SendMessage 未回结果前入参回填不得误经 agentMessageDetail 当作结果明细渲染', async () => {
    const raw = JSON.stringify({ target: 'worker-1', message: 'hello world' });
    const host = await mountTool(
      makeTool({
        toolName: 'SendMessage',
        title: 'SendMessage',
        status: 'in_progress',
        content: { input: raw, text: raw },
      }),
    );
    await act(async () => {
      host.querySelector('button')!.click();
    });
    const pres = [...host.querySelectorAll('pre')].map((el) => el.textContent ?? '');
    expect(pres).toHaveLength(1);
    expect(pres[0]).toContain('"target": "worker-1"');
  });
});
