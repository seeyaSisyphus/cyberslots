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
  it('有输出：展开后 Command 与 Output 分立，各自带有标头与复制功能', async () => {
    const el = await render(msg({ command: RAW, detail: 'typecheck ok' }));
    expect(el.textContent).not.toContain('pwsh.exe'); // 折叠态只显示清洗后的标签
    await expand(el);
    expect(el.textContent).toContain('Command');
    expect(el.textContent).toContain('Output');
    expect(el.textContent).toContain(RAW);
    expect(el.textContent).toContain('typecheck ok');

    // 检查是否有针对 Command 与 Output 的图标按钮（无「复制代码」文字，且无内层实线框）
    const copyBtns = el.querySelectorAll('button[aria-label]');
    expect(copyBtns.length).toBeGreaterThanOrEqual(2);
    for (const btn of copyBtns) {
      expect(btn.textContent?.trim()).toBe('');
    }
    expect(el.textContent).not.toContain('复制代码');
    expect(el.textContent).not.toContain('Copy code');
    const preEls = el.querySelectorAll('pre');
    expect(preEls.length).toBe(2);
    for (const pre of preEls) {
      expect(pre.className).toContain('scroll-quiet');
    }
    // Command 代码块去内嵌实线框（只留 bg-bg/85 轻量底衬，无 border/border-line）
    expect(preEls[0]?.parentElement?.className).toContain('bg-bg/85');
    expect(preEls[0]?.parentElement?.className).not.toMatch(/(?:^|\s)border(?:\s|$|-)/);
  });

  it('只有命令、暂无输出：只渲染 Command 区块，不出现 Output 标头', async () => {
    const el = await render(msg({ command: RAW }));
    await expand(el);
    expect(el.textContent).toContain('Command');
    expect(el.textContent).not.toContain('Output');
    expect(el.textContent).toContain(RAW);
  });

  it('只有输出、无命令：只渲染 Output 区块，不出现 Command 标头', async () => {
    const el = await render(msg({ detail: 'just output' }));
    await expand(el);
    expect(el.textContent).toContain('Output');
    expect(el.textContent).not.toContain('Command');
    expect(el.textContent).toContain('just output');
  });

  it('非零退出码：Output 标头旁醒目渲染 Exit 状态', async () => {
    const el = await render(msg({ command: RAW, detail: 'compile error', exitCode: 1 }));
    await expand(el);
    expect(el.textContent).toContain('Output');
    expect(el.textContent).toContain('Exit 1');
    expect(el.textContent).toContain('compile error');
  });

  it('契约 270：卡面 title span 走单行 truncate 轴向解耦，严禁同元素混用 overflow-* 覆盖纵向放行（U6）', async () => {
    const el = await render(msg({ title: '添加googleapis.com走Proxy规则并测试' }));
    const titleSpan = el.querySelector('button span.truncate');
    expect(titleSpan).toBeTruthy();
    expect(titleSpan?.className).toContain('truncate');
    expect(titleSpan?.className).not.toMatch(/\boverflow(-[xy])?-(hidden|clip|auto|scroll)\b/);
  });
});
