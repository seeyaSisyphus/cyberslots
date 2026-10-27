/**
 * @vitest-environment jsdom
 *
 * 桌面端「后台任务等待卡」卡头图标契约单测：
 *  ① bgWait 卡（引擎「等后台任务」调用，因带 progress 行而套用子代理卡外观）
 *     → 卡头是沙漏，且不显子代理星环（它不是在跑的 subagent）；
 *  ② 等待中沙漏翻转、等待结束静止（转/停 = 运行状态语义）；
 *  ③ 子代理卡与普通进度卡 → 仍是 Bot + 星环（旧外观零变化）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import MessageItem from './MessageItem';
import type { ToolCallContent, UnifiedMessage } from '../../../shared/types';

function toolMsg(
  content: ToolCallContent,
  extra: Partial<Extract<UnifiedMessage, { kind: 'tool_call' }>> = {},
): UnifiedMessage {
  return {
    kind: 'tool_call',
    id: 'm-wait-1',
    turnId: 1,
    toolCallId: 'tc-1',
    title: '等待后台任务：跑测试',
    toolName: 'TaskOutput',
    status: 'in_progress',
    createdAt: 1,
    content,
    ...extra,
  } as UnifiedMessage;
}

let host: HTMLDivElement;
let root: Root;

async function render(msg: UnifiedMessage): Promise<HTMLElement> {
  await act(async () => {
    root.render(<MessageItem msg={msg} sessionId="test-session" />);
  });
  return host;
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

/** 同一 it 内换一个用例渲染：卸载旧根并重挂（避免上一条 DOM 残留串扰断言）。 */
function remount(): void {
  act(() => root.unmount());
  host.remove();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
}

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('桌面端后台任务等待卡卡头', () => {
  it('bgWait 卡 → 沙漏，等待中翻转，不显子代理星环', async () => {
    const el = await render(toolMsg({ bgWait: true, progress: { line: 'Waiting 1m / 7m' } }));
    expect(el.querySelector('.lucide-hourglass')).toBeTruthy();
    expect(el.querySelector('.lucide-hourglass.hourglass-flip')).toBeTruthy(); // in_progress → 转
    expect(el.querySelector('.lucide-bot')).toBeNull();
    expect(el.querySelector('.engine-orbit-ring')).toBeNull();
    expect(el.textContent).toContain('Waiting 1m / 7m');
  });

  it('等待结束（completed/failed）→ 沙漏静止，图标仍不是 Bot', async () => {
    for (const status of ['completed', 'failed'] as const) {
      remount();
      const el = await render(toolMsg({ bgWait: true, progress: { line: 'Waited 7m' } }, { status }));
      expect(el.querySelector('.lucide-hourglass')).toBeTruthy();
      expect(el.querySelector('.hourglass-flip')).toBeNull(); // 停 = 等完了
      expect(el.querySelector('.lucide-bot')).toBeNull();
    }
  });

  it('普通进度（非等待、非子代理数据）→ 单行 ToolLine，不套子代理卡外观', async () => {
    // 2026-10 流式叶子重构：单行进度工具调用不再套「子代理卡」外壳，改由
    // stream/leaves/ToolLine 单行呈现（无卡片底衬 / 无星轨 / 无底缘金线）。
    // 卡头图标契约（沙漏 vs Bot）只对**卡片形态**成立，故这里断言的是「不误套卡片」。
    const el = await render(toolMsg({ progress: { line: '正在读源码…' } }));
    expect(el.querySelector('.lucide-hourglass')).toBeNull();
    expect(el.querySelector('.engine-orbit-ring')).toBeNull();
    expect(el.querySelector('.card-sweep')).toBeNull();
    // 单行叶子只呈现标题（进度正文在展开态才出现），据此证明「工具调用确实渲染了」。
    expect(el.textContent).toContain('等待后台任务：跑测试');
  });

  it('真子代理卡不打 bgWait：沙漏不误伤，徽标照旧', async () => {
    const el = await render(
      toolMsg({ subagent: { model: 'haiku', agentType: 'explore' } }, { toolKind: 'task', title: '子代理 explore' }),
    );
    expect(el.querySelector('.lucide-bot')).toBeTruthy();
    expect(el.textContent).toContain('haiku');
    expect(el.textContent).toContain('explore');
  });

  it('在途进度行不再自带 border-t：紧贴卡头 card-sweep 金线，叠线即同位双线（用户 2026-09-26 裁决）', async () => {
    // 只有**卡片形态**才有卡头 + 下方进度行（单行进度已改由 ToolLine 呈现，无卡头）。
    const el = await render(toolMsg({ bgWait: true, progress: { line: 'PROGRESS_MARKER' } }));
    // 卡头按钮（金线挂在它底缘）之后的第一层就是进度行 —— 两者物理相邻。
    const sweep = el.querySelector('.card-sweep');
    expect(sweep).toBeTruthy();
    const progressRow = sweep!.nextElementSibling as HTMLElement | null;
    expect(progressRow).toBeTruthy();
    expect(progressRow!.textContent).toContain('PROGRESS_MARKER');
    // 双线判据：金线之下再挂 border-t，两条 1px 线会叠在同一个像素行上（截图实证）。
    expect(progressRow!.className).not.toContain('border-t');
    // 与卡头的区分改由底衬承担（不再靠那条线）。
    expect(progressRow!.className).toContain('bg-bg-panel');
  });

  it('单行无执行行且未展开时不渲染底边流光 card-sweep，仅在有执行行或展开分行时显示', async () => {
    // 1. 单行进行中卡（无 progress.line 且未展开）
    const el = await render(
      toolMsg({ background: true, taskPrompt: 'AUDIT_PROMPT' }, { status: 'in_progress', toolKind: 'task' }),
    );
    expect(el.querySelector('.card-sweep')).toBeNull();

    // 2. 点击展开后分行：卡头底缘出现 card-sweep 流光作为分界线
    const headerBtn = el.querySelector('button');
    expect(headerBtn).toBeTruthy();
    await act(async () => {
      headerBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(el.querySelector('.card-sweep')).toBeTruthy();

    // 3. 再次点击折叠收起：恢复单行，card-sweep 再次消失
    await act(async () => {
      headerBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(el.querySelector('.card-sweep')).toBeNull();

    // 4. 卡片形态有 progress.line 时即使未展开，因存在执行状态小行分行，card-sweep 正常渲染
    const withProgress = await render(toolMsg({ bgWait: true, progress: { line: 'PROGRESS_MARKER' } }));
    expect(withProgress.querySelector('.card-sweep')).toBeTruthy();
  });
});
