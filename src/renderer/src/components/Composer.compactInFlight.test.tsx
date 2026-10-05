// @vitest-environment jsdom
/**
 * 上下文用量浮层「开始压缩」的在途态契约（桌面 Composer 的 ContextRing）。
 *
 * 事故（2026-10-01 用户实测）：「点击压缩没反应，界面没显示压缩中，还能继续点击压缩」。
 * 主进程日志（`%APPDATA%/CyberSlots/logs/main-2026-10-01.jsonl`）**如实**只证明两件事：
 *   ① `21:59:58.895` 第一次 `context compaction requested`（dsh）**无配套失败记录**；
 *   ② `22:00:09.646` 第二次请求，`22:00:09.655` 被拒："Compaction is unavailable
 *      because this process has an active compaction, or the agent is not idle."
 * 由 ②「已有压缩在途」可推知 ① **当时仍在跑**（`DSH_COMPACT_TIMEOUT_MS = 600_000`）；
 * ① 最终成败日志未记（dsh 成功路径不写日志）——**不要写成「第一次成功了」**。
 *
 * 根因：同语义的压缩入口共四处（`ContextOverflowRail` / `mobile ContextOverflowPill` /
 * 本组件 `ContextRing` / `CtxFullDialog`），前三处中的前两处早有「压缩在途闩」，
 * 而 `ContextRing` 与 `CtxFullDialog` 漏配（`CtxFullDialog` 曾靠「点完就关弹窗」
 * 规避双击，等于零反馈）。另：dsh 的 `compact()` 走 `commands/execute` 的阻塞式
 * `/compact`，**不起回合** → `busy` 恒 false，UI 的 busy 分支挡不住。
 *
 * 本用例把「在途期间按钮禁用 + 文案变「压缩中…」+ 面板不关闭 + 不会二次触发」钉死。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import { ContextRing } from './Composer';

const SID = 's-ctx-compact';

const roots: Root[] = [];

function mount(ui: JSX.Element): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(ui);
  });
  return { container, root };
}

/** 展开用量浮层（点触发钮）。 */
function openPanel(container: HTMLElement): void {
  const trigger = container.querySelector('button');
  act(() => {
    trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

/** 面板里的压缩按钮（文案 = compactStart / ctxOverflowCompacting 的那个）。 */
function compactButton(): HTMLButtonElement {
  const btns = [...document.querySelectorAll('button')].filter(
    (b) => /开始压缩|Compact$|压缩中|Compacting/.test(b.textContent ?? ''),
  );
  expect(btns.length, '用量浮层里应有压缩按钮').toBeGreaterThan(0);
  return btns.at(-1) as HTMLButtonElement;
}

beforeEach(() => {
  useChatStore.setState({
    settings: { language: 'zh' } as never,
    sessions: [
      {
        id: SID,
        title: 't',
        cwd: 'D:\\t',
        chatMode: 'work',
        engine: 'dsh',
        status: 'idle',
        capabilities: { goal: false, steer: false, fork: false, compact: true },
        createdAt: 0,
        updatedAt: 0,
      } as never,
    ],
    ui: { [SID]: { usage: { used: 800, size: 1000 }, messages: [], models: { current: 'm', available: [] }, modes: { current: 'default', available: [], planMode: false }, commands: [] } },
  });
});

afterEach(() => {
  for (const r of roots.splice(0)) act(() => r.unmount());
  document.body.innerHTML = '';
});

describe('ContextRing 压缩入口 · 在途态', () => {
  it('★ 压缩在途：按钮禁用 + 文案变「压缩中…」+ 面板保持打开 + 二次点击不再触发', async () => {
    let resolveCompact!: () => void;
    const pending = new Promise<void>((r) => {
      resolveCompact = r;
    });
    const compactSession = vi.fn(() => pending);
    useChatStore.setState({ compactSession } as never);

    const { container } = mount(<ContextRing sessionId={SID} />);
    openPanel(container);

    const btn = compactButton();
    expect(btn.textContent).toContain('开始压缩');
    expect(btn.disabled).toBe(false);

    // 第一次点击 → 进入在途态（此时 promise 未决）。
    act(() => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(compactSession).toHaveBeenCalledTimes(1);
    const during = compactButton();
    expect(during.disabled, '在途期间按钮必须禁用（事故：恒可点）').toBe(true);
    expect(during.textContent, '在途期间必须显示「压缩中…」').toContain('压缩中');
    // 面板**不关闭** —— 关掉等于又回到「没有任何反馈」的原始症状。
    // 用面板标题（ctxTitle）在文档中来坐实「浮层仍开着」，而不是靠 isConnected
    //（那近乎恒真：面板若关了，上面的 compactButton() 会先抛错，这行到不了）。
    expect(document.body.textContent, '压缩期间浮层必须仍开着（承载在途态）').toContain('上下文');

    // 二次点击（即便被 disabled 挡不住，如键盘/程序化触发）也不得再发一次。
    act(() => {
      during.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(compactSession, '在途期间二次触发必须被拦').toHaveBeenCalledTimes(1);

    // 结算 → 恢复可点。
    await act(async () => {
      resolveCompact();
      await pending;
    });
    const after = compactButton();
    expect(after.disabled).toBe(false);
    expect(after.textContent).toContain('开始压缩');
  });

  it('★ 回合进行中（busy）：不给按钮，改给「任务进行中」提示（原语义不变）', () => {
    useChatStore.setState({
      sessions: [
        {
          id: SID,
          title: 't',
          cwd: 'D:\\t',
          chatMode: 'work',
          engine: 'dsh',
          status: 'running',
          capabilities: { goal: false, steer: false, fork: false, compact: true },
          createdAt: 0,
          updatedAt: 0,
        } as never,
      ],
    } as never);
    const { container } = mount(<ContextRing sessionId={SID} />);
    openPanel(container);
    expect(document.body.textContent ?? '').toContain('任务进行中');
    // 坐实走的是 busy 分支（而不是因为别的原因没渲染按钮）：压缩按钮必须不存在。
    const compactBtns = [...document.querySelectorAll('button')].filter((b) =>
      /开始压缩|压缩中/.test(b.textContent ?? ''),
    );
    expect(compactBtns, 'busy 时不应出现压缩按钮').toHaveLength(0);
  });
});
