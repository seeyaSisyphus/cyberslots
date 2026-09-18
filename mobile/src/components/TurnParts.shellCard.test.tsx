/**
 * @vitest-environment jsdom
 *
 * 手机端命令卡（ShellCard）展开区契约（与桌面同口径）：
 *  ① 卡面 title 是展示标签（剥了 shell 包装），展开区显示原始命令行（Command 段）与输出；
 *  ② 只有命令、暂无输出时卡仍可展开看原文。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ToolStandalone } from './TurnParts';
import type { RemoteMessage } from '../rpc/protocol';

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

const RAW = '"C:\\Users\\user\\AppData\\Local\\Programs\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "cd D:\\ai-agent\\cyberslots; npm run typecheck"';

const msg = (extra: Partial<ToolCallMsg>): ToolCallMsg =>
  ({
    kind: 'tool_call',
    id: 'm-sh',
    turnId: 1,
    title: 'npm run typecheck', // 清洗后的展示标签
    toolKind: 'execute',
    status: 'completed',
    createdAt: 1,
    ...extra,
  }) as ToolCallMsg;

let host: HTMLDivElement;
let root: Root;

async function render(m: ToolCallMsg): Promise<HTMLElement> {
  await act(async () => {
    root.render(<ToolStandalone msg={m} />);
  });
  return host;
}

async function expand(el: HTMLElement): Promise<void> {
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

describe('手机端命令卡展开区', () => {
  it('有输出：展开后 Command 段给出原始命令行，输出照旧', async () => {
    const el = await render(msg({ command: RAW, detail: 'typecheck ok' }));
    expect(el.textContent).not.toContain('pwsh.exe'); // 折叠态只显示清洗后的标签
    await expand(el);
    expect(el.textContent).toContain('Command');
    expect(el.textContent).toContain(RAW);
    expect(el.textContent).toContain('typecheck ok');
  });

  it('只有命令、暂无输出：卡仍可展开看原文', async () => {
    const el = await render(msg({ command: RAW }));
    await expand(el);
    expect(el.textContent).toContain(RAW);
  });
});
