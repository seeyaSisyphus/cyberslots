/**
 * @vitest-environment jsdom
 *
 * 手机端命令卡的后台/派发回执微标签（与桌面 ShellCard 同构）：
 *  - background（引擎侧后台跑，真终态由后续事件驱动）→ in background；
 *  - receipt（卡上文本是派发受理回执而非执行结果）→ dispatched；
 *  - 两者都可缺省，普通命令卡不受影响。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ToolStandalone } from './TurnParts';
import type { RemoteMessage } from '../rpc/protocol';

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

const msg = (extra: Partial<ToolCallMsg>): ToolCallMsg =>
  ({
    kind: 'tool_call',
    id: 'm-bg',
    turnId: 1,
    title: 'npx vitest run',
    toolKind: 'execute',
    status: 'completed',
    createdAt: 1,
    ...extra,
  }) as ToolCallMsg;

let host: HTMLDivElement;
let root: Root;

async function render(m: ToolCallMsg): Promise<string> {
  await act(async () => {
    root.render(<ToolStandalone msg={m} />);
  });
  return host.textContent ?? '';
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

describe('手机端命令卡后台/派发回执标签', () => {
  it('background + receipt → 两个微标签都在', async () => {
    const text = await render(msg({ background: true, receipt: true } as Partial<ToolCallMsg>));
    expect(text).toContain('in background');
    expect(text).toContain('dispatched');
  });

  it('只有 background → 只出 in background', async () => {
    const text = await render(msg({ background: true } as Partial<ToolCallMsg>));
    expect(text).toContain('in background');
    expect(text).not.toContain('dispatched');
  });

  it('无标记 → 都不出（普通命令卡不受影响）', async () => {
    const text = await render(msg({}));
    expect(text).not.toContain('in background');
    expect(text).not.toContain('dispatched');
  });
});
