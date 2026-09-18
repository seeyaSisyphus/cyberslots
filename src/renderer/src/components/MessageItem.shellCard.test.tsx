/**
 * @vitest-environment jsdom
 *
 * 桌面端命令卡（ShellCard）展开区契约：
 *  ① 卡面 title 是**展示标签**（剥了 shell 包装），展开区显示**原始命令行**（Command 段）
 *     与输出 —— 剥包装只影响标签，不影响「到底怎么执行的」可查性；
 *  ② 只有命令、还没有输出时卡仍可展开（进行中卡也能查原文）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import MessageItem from './MessageItem';
import type { UnifiedMessage } from '../../../shared/types';

const RAW = '"C:\\Users\\user\\AppData\\Local\\Programs\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "cd D:\\ai-agent\\cyberslots; npm run typecheck"';

function shellMsg(content: Record<string, unknown>): UnifiedMessage {
  return {
    kind: 'tool_call',
    id: 'm-sh-1',
    turnId: 1,
    toolCallId: 'tc-sh',
    title: 'npm run typecheck', // 清洗后的展示标签
    toolKind: 'execute',
    status: 'completed',
    createdAt: 1,
    content,
  } as unknown as UnifiedMessage;
}

let host: HTMLDivElement;
let root: Root;

async function render(msg: UnifiedMessage): Promise<HTMLElement> {
  await act(async () => {
    root.render(<MessageItem msg={msg} sessionId="test-session" />);
  });
  return host;
}

/** 点击卡面展开。 */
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

describe('桌面端命令卡展开区', () => {
  it('有输出：展开后 Command 段给出原始命令行，输出照旧', async () => {
    const el = await render(shellMsg({ command: RAW, text: 'typecheck ok' }));
    expect(el.textContent).not.toContain('pwsh.exe'); // 折叠态只显示清洗后的标签
    await expand(el);
    expect(el.textContent).toContain('Command');
    expect(el.textContent).toContain(RAW); // 原文可查（含 shell 包装）
    expect(el.textContent).toContain('typecheck ok');
  });

  it('只有命令、暂无输出：卡仍可展开看原文', async () => {
    const el = await render(shellMsg({ command: RAW }));
    await expand(el);
    expect(el.textContent).toContain(RAW);
  });
});
