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
  it('有输出：展开后 Command 与 Output 分立，各自带有标头、复制按钮与独立内容', async () => {
    const el = await render(shellMsg({ command: RAW, text: 'typecheck ok' }));
    expect(el.textContent).not.toContain('pwsh.exe'); // 折叠态只显示清洗后的标签
    await expand(el);
    expect(el.textContent).toContain('Command');
    expect(el.textContent).toContain('Output');
    expect(el.textContent).toContain(RAW); // 原文可查（含 shell 包装）
    expect(el.textContent).toContain('typecheck ok');

    // 检查是否有分别针对 Command 与 Output 的图标复制按钮（无文字，且 Command 无内层实线框）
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
    const el = await render(shellMsg({ command: RAW }));
    await expand(el);
    expect(el.textContent).toContain('Command');
    expect(el.textContent).not.toContain('Output');
    expect(el.textContent).toContain(RAW);
  });

  it('只有输出、无命令：只渲染 Output 区块，不出现 Command 标头', async () => {
    const el = await render(shellMsg({ text: 'just output' }));
    await expand(el);
    expect(el.textContent).toContain('Output');
    expect(el.textContent).not.toContain('Command');
    expect(el.textContent).toContain('just output');
  });

  it('非零退出码：Output 标头旁醒目渲染 Exit 状态', async () => {
    const el = await render(shellMsg({ command: RAW, text: 'compile error', exitCode: 1 }));
    await expand(el);
    expect(el.textContent).toContain('Output');
    expect(el.textContent).toContain('Exit 1');
    expect(el.textContent).toContain('compile error');
  });

  it('契约 270：卡面 title span 走单行 truncate 轴向解耦，严禁同元素混用 overflow-* 覆盖纵向放行（U6）', async () => {
    const el = await render(shellMsg({ command: 'echo googleapis' }));
    const titleSpan = el.querySelector('button span.truncate');
    expect(titleSpan).toBeTruthy();
    expect(titleSpan?.className).toContain('truncate');
    expect(titleSpan?.className).not.toMatch(/\boverflow(-[xy])?-(hidden|clip|auto|scroll)\b/);
  });

  it('重启兜底收尾的后台命令卡不再显示运行中，展开后说明结果未知', async () => {
    const activeMsg = {
      ...shellMsg({ command: RAW, background: true, bgFallbackSettled: true }),
      status: 'in_progress',
    } as unknown as UnifiedMessage;
    const el = await render(activeMsg);
    expect(el.querySelector('[data-badge="shell-bg"]')).toBeNull();
    expect(el.querySelector('.engine-orbit-ring')).toBeNull();
    expect(el.textContent).toContain('状态未知');
    await expand(el);
    expect(el.textContent).toContain('已按回合结束兜底收尾');
  });

  it('无命令与输出的兜底卡也能展开查看完整未知说明', async () => {
    const activeMsg = {
      ...shellMsg({ bgFallbackSettled: true }),
      status: 'in_progress',
    } as unknown as UnifiedMessage;
    const el = await render(activeMsg);
    expect(el.textContent).toContain('状态未知');
    await expand(el);
    expect(el.textContent).toContain('已按回合结束兜底收尾');
  });

  it('重启 Monitor 显示状态未知并停止 spinner；真实 Monitor 保持监控中', async () => {
    const recovered = {
      ...shellMsg({
        monitor: { kind: 'command', target: 'npm run dev', timeoutMs: 300_000 },
        bgFallbackSettled: true,
      }),
      toolName: 'Monitor',
      status: 'in_progress',
    } as unknown as UnifiedMessage;
    const el = await render(recovered);
    expect(el.textContent).toContain('状态未知');
    expect(el.querySelector('svg[aria-label="loading"]')).toBeNull();
    await expand(el);
    expect(el.textContent).toContain('已按回合结束兜底收尾');

    const live = await render({
      ...shellMsg({ monitor: { kind: 'command', target: 'npm run dev', timeoutMs: 300_000, elapsedMs: 4_321 } }),
      toolName: 'Monitor',
      status: 'in_progress',
    } as unknown as UnifiedMessage);
    expect(live.textContent).toContain('监控中');
    expect(live.textContent).toContain('4.3s');
    expect(live.textContent).not.toContain('状态未知');
    expect(live.querySelector('path.brand-sparkle')).not.toBeNull();
  });

  it('契约 51：进行态 ShellCard 严禁挂 card-sweep，防止内层扫描线与外层底边框叠加变粗', async () => {
    const activeMsg = {
      ...shellMsg({ command: RAW }),
      status: 'in_progress',
    } as unknown as UnifiedMessage;
    const el = await render(activeMsg);
    expect(el.querySelector('.card-sweep')).toBeNull();
  });

  it('契约 2：后台与派发微标采用轻背景/内描边 tag，严禁实线边框大框套小框', async () => {
    const activeMsg = {
      ...shellMsg({ command: RAW, background: true, receipt: true }),
      status: 'in_progress',
    } as unknown as UnifiedMessage;
    const el = await render(activeMsg);
    const chips = el.querySelectorAll('[data-badge="shell-bg"], [data-badge="shell-receipt"]');
    expect(chips.length).toBe(2);
    for (const chip of chips) {
      expect(chip.className).not.toMatch(/\bborder\b/);
    }
    expect(chips[0]?.className).toContain('bg-accent/10');
    expect(chips[0]?.className).toContain('ring-inset');
    expect(chips[1]?.className).toContain('bg-bg-hover');
  });

  it('契约 356：进行态去 Running… 同义文字，由 BrandSpinner 图形动效承载', async () => {
    const activeMsg = {
      ...shellMsg({ command: RAW, elapsedMs: 4000 }),
      status: 'in_progress',
    } as unknown as UnifiedMessage;
    const el = await render(activeMsg);
    expect(el.textContent).not.toContain('Running…');
    expect(el.textContent).toContain('4s');
    const spinner = el.querySelector('path.brand-sparkle');
    expect(spinner, '进行态必须由 BrandSpinner 承载').not.toBeNull();
  });
});
