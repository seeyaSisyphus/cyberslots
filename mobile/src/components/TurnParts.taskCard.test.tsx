/**
 * @vitest-environment jsdom
 *
 * 手机端子代理卡（TaskCard）折叠/展开契约 + 过程流渲染测试。
 *
 * 契约（本对话新增功能）：
 *  ① 折叠态不得泄漏过程内容（transcript）与收卡摘要（detail）—— 卡面与旧版一致；
 *  ② 有转录时标题行出现放大入口；无转录（旧数据）不出现；
 *  ③ 展开态：出现过程流（思考/正文），且旧 events 摘要行让位；
 *  ④ 旧数据无转录时回落旧 events 渲染（零回归）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ToolStandalone } from './TurnParts';
import type { RemoteMessage } from '../rpc/protocol';

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

const BASE = {
  kind: 'tool_call' as const,
  id: 'm1',
  turnId: 1,
  title: '审计代码',
  toolName: 'task',
  toolKind: 'task',
  createdAt: Date.now(),
};

/** 有转录的进行中卡（过程流含工具结果与正文）。 */
const RUNNING: ToolCallMsg = {
  ...BASE,
  status: 'in_progress',
  task: {
    progress: {
      line: 'PROGRESS_LINE',
      transcript: [
        { seq: 1, kind: 'think', text: 'THINK_MARKER', ts: 1 },
        { seq: 2, kind: 'text', text: 'TEXT_MARKER', ts: 2 },
        { seq: 3, kind: 'tool_call', text: 'Read', input: '{"file":"a.ts"}', toolCallId: 'c1', toolKind: 'read', ts: 3 },
        { seq: 4, kind: 'tool_result', output: 'RESULT_MARKER', toolCallId: 'c1', ok: true, ts: 4 },
      ],
    },
  },
};

/** 有转录 + 收卡摘要的终态卡。 */
const DONE: ToolCallMsg = {
  ...BASE,
  id: 'm2',
  status: 'completed',
  detail: 'SUMMARY_MARKER',
  task: {
    progress: {
      line: '',
      transcript: [
        { seq: 1, kind: 'text', text: 'TEXT_MARKER', ts: 1 },
        { seq: 2, kind: 'tool_call', text: 'Read', toolCallId: 'c1', ts: 2 },
      ],
    },
  },
};

/** 旧数据：无转录，只有 events 摘要行。 */
const LEGACY: ToolCallMsg = {
  ...BASE,
  id: 'm3',
  status: 'completed',
  detail: 'SUMMARY_MARKER',
  task: { progress: { line: '', events: [{ kind: 'tool_call', title: 'EVENT_MARKER' }] } },
};

let host: HTMLDivElement;
let root: Root;

async function render(msg: ToolCallMsg): Promise<HTMLElement> {
  await act(async () => {
    root.render(<ToolStandalone msg={msg} />);
  });
  return host;
}

/** 点击卡面（展开/收起整卡）。 */
async function toggleCard(el: HTMLElement): Promise<void> {
  const btn = el.querySelector('button');
  await act(async () => {
    btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('手机端子代理卡：折叠态与旧版一致', () => {
  it('折叠态只有标题与进度行 —— 过程流与摘要都不泄漏', async () => {
    const el = await render(RUNNING);
    const text = el.textContent ?? '';
    expect(text).toContain('审计代码');
    expect(text).toContain('PROGRESS_LINE');
    // 过程内容与结果不得泄漏到折叠态。
    expect(text).not.toContain('THINK_MARKER');
    expect(text).not.toContain('TEXT_MARKER');
    expect(text).not.toContain('RESULT_MARKER');
  });

  it('终态折叠态不显示收卡摘要（仅展开可见）', async () => {
    const el = await render(DONE);
    expect(el.textContent ?? '').not.toContain('SUMMARY_MARKER');
  });

  it('放大入口仅有转录时出现（旧数据零变化）', async () => {
    const withTx = await render(RUNNING);
    expect(withTx.querySelector('[aria-label]')).toBeTruthy();
    act(() => root.unmount());

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const legacy = await render(LEGACY);
    expect(legacy.querySelector('[aria-label]')).toBeNull();
  });
});

describe('手机端子代理卡：展开态渲染过程流', () => {
  it('展开后有转录 → 渲染过程流，且旧 events 摘要行让位', async () => {
    const el = await render(RUNNING);
    await toggleCard(el);
    const text = el.textContent ?? '';
    expect(text).toContain('TEXT_MARKER');
    // 旧 events 行不再出现（同一份数据的高保真版接管）。
    expect(text).not.toContain('EVENT_MARKER');
  });

  it('展开后终态显示收卡摘要', async () => {
    const el = await render(DONE);
    await toggleCard(el);
    expect(el.textContent ?? '').toContain('SUMMARY_MARKER');
  });

  it('旧数据无转录 → 回落 events 渲染（零回归）', async () => {
    const el = await render(LEGACY);
    await toggleCard(el);
    const text = el.textContent ?? '';
    expect(text).toContain('EVENT_MARKER');
    expect(text).toContain('SUMMARY_MARKER');
  });
});
