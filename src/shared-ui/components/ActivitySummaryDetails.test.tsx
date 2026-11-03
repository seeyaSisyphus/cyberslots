// @vitest-environment jsdom
/**
 * shared-ui ActivitySummaryDetails DOM 契约（双端展开块唯一真源）：
 * - 收起态：引擎摘要恰 1 份、无 breakdown、折叠内容不进 DOM；
 * - 展开态：breakdown → groupSummary → children 的 DOM 顺序，groupSummary 仍恰 1 份；
 * - 无 groupSummary 不留空槽；groupSummaryClassName 覆盖默认类名；
 * - 默认 breakdown 行 pl-[22px]、自然换行、不 truncate。
 *
 * 折叠容器由测试注入（可控 open），与真实 Collapsible 的「收起卸载」同口径。
 */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { ActivitySummaryDetails } from './ActivitySummaryDetails';

interface Mounted {
  host: HTMLDivElement;
  root: Root;
}

const roots: Root[] = [];

/** 挂载受控容器；afterEach 统一 unmount（测试基建自检要求）。 */
async function mount(node: ReactNode): Promise<Mounted> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(node);
  });
  return { host, root };
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => root.unmount());
  }
  document.body.innerHTML = '';
});

/** 可控折叠容器：open=false 时不渲染 body，与真实 Collapsible 收起卸载同口径。 */
function pane(open: boolean) {
  return (body: ReactNode): ReactNode => (open ? <section data-testid="pane">{body}</section> : null);
}

const BREAKDOWN = '1 command · 1 file read';
const ENGINE_SUMMARY = '引擎摘要原文';
const RAIL_MARK = 'rail-children';

function details(open: boolean, opts: { groupSummary?: string; groupSummaryClassName?: string } = {}): JSX.Element {
  return (
    <ActivitySummaryDetails
      open={open}
      breakdown={BREAKDOWN}
      groupSummary={opts.groupSummary}
      groupSummaryClassName={opts.groupSummaryClassName}
      collapsible={pane(open)}
    >
      <div data-testid="rail">{RAIL_MARK}</div>
    </ActivitySummaryDetails>
  );
}

describe('shared-ui ActivitySummaryDetails DOM 契约', () => {
  it('收起态：groupSummary 恰 1 份、无 breakdown，折叠内容不渲染', async () => {
    const { host } = await mount(details(false, { groupSummary: ENGINE_SUMMARY }));

    const summaries = host.querySelectorAll('[data-tool-group-summary]');
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.textContent).toBe(ENGINE_SUMMARY);
    expect(host.querySelector('[data-activity-breakdown]')).toBeNull();
    expect(host.querySelector('[data-testid="rail"]')).toBeNull();
  });

  it('展开态：groupSummary 仍 1 份，DOM 顺序 breakdown → groupSummary → children', async () => {
    const { host } = await mount(details(true, { groupSummary: ENGINE_SUMMARY }));

    const summaries = host.querySelectorAll('[data-tool-group-summary]');
    expect(summaries).toHaveLength(1);
    const summary = summaries[0]!;
    expect(summary.textContent).toBe(ENGINE_SUMMARY);
    const breakdown = host.querySelector('[data-activity-breakdown]');
    const rail = host.querySelector('[data-testid="rail"]');
    expect(breakdown).toBeTruthy();
    expect(rail).toBeTruthy();
    expect(breakdown!.textContent).toBe(BREAKDOWN);
    expect(rail!.textContent).toBe(RAIL_MARK);

    // 顺序：breakdown 在 groupSummary 之前，groupSummary 在 children 之前。
    expect(breakdown!.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(summary.compareDocumentPosition(rail!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // 默认 breakdown 类名：同轴缩进 + 自然换行，不截断。
    expect(breakdown!.className).toContain('pl-[22px]');
    expect(breakdown!.className).toContain('whitespace-normal');
    expect(breakdown!.className).toContain('text-ink-faint');
    expect(breakdown!.className).not.toContain('truncate');
  });

  it('无 groupSummary：两种状态都不留空槽', async () => {
    const closed = await mount(details(false));
    expect(closed.host.querySelector('[data-tool-group-summary]')).toBeNull();

    const open = await mount(details(true));
    expect(open.host.querySelector('[data-tool-group-summary]')).toBeNull();
    expect(open.host.querySelectorAll('[data-activity-breakdown]')).toHaveLength(1);
  });

  it('groupSummaryClassName 覆盖默认引擎摘要类名（缺省仍是桌面原口径）', async () => {
    const custom = await mount(details(false, { groupSummary: ENGINE_SUMMARY, groupSummaryClassName: 'custom-summary-class' }));
    expect(custom.host.querySelector('[data-tool-group-summary]')!.className).toBe('custom-summary-class');

    const fallback = await mount(details(false, { groupSummary: ENGINE_SUMMARY }));
    const cls = fallback.host.querySelector('[data-tool-group-summary]')!.className;
    expect(cls).toContain('truncate');
    expect(cls).toContain('pl-[22px]');
    expect(cls).toContain('text-ink-faint');
  });
});
