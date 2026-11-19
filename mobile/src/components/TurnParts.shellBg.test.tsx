/**
 * @vitest-environment jsdom
 *
 * 手机端命令卡的后台/派发回执任务卡设计（与桌面 ShellCard 同构）：
 *  - background（进行中在引擎侧后台跑）→ 双行任务卡 + 淡金「后台 / Background」微标，结束后清标不留痕；
 *  - receipt（卡上文本是派发受理回执而非执行结果）→ 中性「已派发 / Dispatched」微标；
 *  - Antigravity / Claude 后台回执样板剥除（提取短任务号 + 日志路径，不复读 Task Description / UUID）；
 *  - 展开区去内嵌实线框（契约 2）且复制按钮仅保留图标（无文字）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ToolStandalone } from './TurnParts';
import { useI18nStore } from '../i18n';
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

beforeAll(() => {
  useI18nStore.setState({ locale: 'zh' });
});

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('手机端后台命令任务卡与回执清洗', () => {
  it('进行中 background + receipt → 双行卡头展示「后台」金标与「已派发」微标', async () => {
    const el = await render(msg({ status: 'in_progress', background: true, receipt: true }));
    const bgBadge = el.querySelector('[data-badge="shell-bg"]');
    const receiptBadge = el.querySelector('[data-badge="shell-receipt"]');
    expect(bgBadge?.getAttribute('data-badge-kind')).toBe('bg-running');
    expect(bgBadge?.textContent).toBe('后台');
    expect(receiptBadge?.textContent).toBe('已派发');
  });

  it('结束后 background 自动清标不留痕（契约 212）', async () => {
    const el = await render(msg({ status: 'completed', background: true }));
    expect(el.querySelector('[data-badge="shell-bg"]')).toBeNull();
    expect(el.querySelector('.engine-orbit-ring')).toBeNull();
    expect(el.textContent).not.toContain('后台');
  });

  it('重启兜底收尾的后台命令卡不再显示运行中，展开后说明结果未知', async () => {
    const el = await render(msg({ status: 'in_progress', background: true, bgFallbackSettled: true }));
    expect(el.querySelector('[data-badge="shell-bg"]')).toBeNull();
    expect(el.querySelector('.engine-orbit-ring')).toBeNull();
    expect(el.textContent).toContain('状态未知');
    await expand(el);
    expect(el.textContent).toContain('已按回合结束兜底收尾');
  });

  it('重启 Monitor 显示状态未知并停止 spinner；真实 Monitor 保持监控中', async () => {
    const monitor = {
      kind: 'command' as const,
      target: 'npm run dev',
      timeoutMs: 300_000,
    };
    const recovered = await render(msg({ status: 'in_progress', toolName: 'Monitor', monitor, bgFallbackSettled: true }));
    expect(recovered.textContent).toContain('状态未知');
    expect(recovered.querySelector('svg[aria-label="loading"]')).toBeNull();
    await expand(recovered);
    expect(recovered.textContent).toContain('已按回合结束兜底收尾');

    const live = await render(msg({ status: 'in_progress', toolName: 'Monitor', monitor: { ...monitor, elapsedMs: 4_321 } }));
    expect(live.textContent).toContain('监控中');
    expect(live.textContent).toContain('4.3s');
    expect(live.textContent).not.toContain('状态未知');
    expect(live.querySelector('svg[aria-label="loading"]')).not.toBeNull();
  });

  it('兜底的 other 工具行显示状态未知，空正文也可展开说明', async () => {
    const el = await render(msg({ toolKind: 'other', status: 'in_progress', bgFallbackSettled: true }));
    expect(el.textContent).toContain('状态未知');
    expect(el.querySelector('svg[aria-label="loading"]')).toBeNull();
    await expand(el);
    expect(el.textContent).toContain('已按回合结束兜底收尾');
  });

  it('无标记 → 普通单行命令卡，不渲染后台与派发微标', async () => {
    const el = await render(msg({}));
    expect(el.querySelector('[data-badge="shell-bg"]')).toBeNull();
    expect(el.querySelector('[data-badge="shell-receipt"]')).toBeNull();
  });

  it('清洗 Antigravity 后台回执噪声：提取短任务号与日志路径，展开区不复读 Created At / UUID / Task Description', async () => {
    const rawReceipt = [
      'Created At: 2026-11-14T23:25:33+08:00',
      'Tool is running as a background task with task id: 476f1918-7ff2-408a-95e7-8f9f285282c6/task-221',
      'Task logs are available at: file:///tmp/task-221.log',
      'Task Description: echo "=== tsc ==="',
      'npm run typecheck',
    ].join('\n');
    const el = await render(
      msg({
        status: 'in_progress',
        background: true,
        title: 'echo "=== tsc ==="',
        command: 'echo "=== tsc ==="\nnpm run typecheck',
        detail: rawReceipt,
      }),
    );
    expect(el.textContent).toContain('#task-221');
    expect(el.textContent).not.toContain('476f1918-7ff2-408a-95e7-8f9f285282c6');

    await expand(el);
    expect(el.textContent).toContain('已在后台运行，完成后自动汇报');
    expect(el.textContent).toContain('/tmp/task-221.log');
    expect(el.textContent).not.toContain('Created At:');
    expect(el.textContent).not.toContain('Task Description:');
    expect(el.textContent).not.toContain('Tool is running as a background task');
    expect(el.textContent).not.toContain('Output');
    expect(el.textContent).toContain('Command');
    // 复制按钮仅图标，不显示「复制代码」文字
    expect(el.textContent).not.toContain('复制代码');
  });

  it('契约 51：进行态 ShellCard 严禁挂 card-sweep，防止内层扫描线与外层底边框叠加变粗', async () => {
    const el = await render(msg({ status: 'in_progress', background: true }));
    expect(el.querySelector('.card-sweep')).toBeNull();
  });

  it('契约 2：后台与派发微标采用轻背景 tag（box-shadow 内描边，严禁实线 border 嵌套）', async () => {
    const el = await render(msg({ status: 'in_progress', background: true, receipt: true }));
    const chips = el.querySelectorAll('[data-badge="shell-bg"], [data-badge="shell-receipt"]');
    expect(chips.length).toBe(2);
    for (const chip of chips) {
      expect((chip as HTMLElement).style.border).toBe('');
      expect(chip.className).not.toMatch(/\bborder\b/);
    }
    expect(chips[0]?.className).toContain('bg-accent/10');
    expect(chips[0]?.className).toContain('ring-inset');
    expect(chips[1]?.className).toContain('bg-bg-hover');
  });

  it('契约 356：后台任务进行态去 Running… 同义文字，由左侧图标星芒环绕（AgentOrbitRing）承载，不叠右下 BrandSpinner', async () => {
    const el = await render(msg({ status: 'in_progress', background: true, elapsedMs: 3500 }));
    expect(el.textContent).not.toContain('Running…');
    expect(el.textContent).toContain('3.5s');
    const iconCircle = el.querySelector('span[aria-hidden].rounded-full');
    expect(iconCircle, '后台任务卡左侧必须有 24px 圆槽图标').not.toBeNull();
    expect(iconCircle?.className).toContain('relative');
    expect(iconCircle?.querySelector('.engine-orbit-ring'), '进行态必须挂载星芒环绕').not.toBeNull();
    expect(iconCircle?.querySelectorAll('.brand-sparkle').length).toBe(3);
    expect(el.querySelector('svg[aria-label="loading"]'), '后台卡右下角不得再叠 BrandSpinner').toBeNull();
  });

  it('普通前景命令进行态保留行内 BrandSpinner，不挂左侧星芒环绕', async () => {
    const el = await render(msg({ status: 'in_progress' }));
    expect(el.querySelector('.engine-orbit-ring')).toBeNull();
    expect(el.querySelector('svg[aria-label="loading"]')).not.toBeNull();
  });
});
