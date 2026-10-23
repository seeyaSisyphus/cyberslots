// @vitest-environment jsdom
/**
 * shared-ui SubagentStatsView DOM/行为契约（跨端唯一实现的搬移保真锚点）：
 * - 标签文案只来自注入的 `labels.usage`（共享层禁 useT），数值行逐字保留
 *   `flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-ink-faint`；
 * - 桌面端纯文本（`123 tok2.3s7 tools`），移动端 `showIcons=true` 逐字为
 *   `⚡ 123 tok⏱️ 2.3s🔧 7 tools`（与移动端旧实现/anchor 测试同字面）；
 * - 标签字号由端内注入（桌面 `text-[10px]` / 移动 `text-[9.5px]`），共享层不写死；
 * - 三个字段各自 `!= null` 才渲染（缺省不补假数据；0 是合法值）；
 * - 数值行不挂 `border-b`（2026-09-27 分隔线收敛：stats 与转录共用入口线）。
 *
 * 能红自检（契约 203）：
 *  - 把 `showIcons` 的 ⚡/⏱️/🔧 前缀删掉 → #2 红；
 *  - 把标签类名写死 `text-[10px]` 并忽略 `labelClassName` → #4 红；
 *  - 把 `totalToolUseCount != null` 改成恒真/恒假 → #3 红。
 */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { SubagentStatsView, type SubagentStatsData } from './SubagentStatsView';

const LABELS = { usage: 'USAGE_LABEL' };

let host: HTMLDivElement | null = null;
let root: Root | null = null;

/** 挂载（同一用例内多次挂载会先卸载上一次，避免 createRoot 泄漏）。 */
async function mount(node: ReactNode): Promise<void> {
  await cleanup();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(node);
  });
}

/** 调用方断言后必须 unmount + remove（测试基建自检要求）。 */
async function cleanup(): Promise<void> {
  if (root) {
    const mounted = root;
    root = null;
    await act(async () => mounted.unmount());
  }
  if (host) {
    host.remove();
    host = null;
  }
}

afterEach(cleanup);

/** 两个根节点：标签行 + 数值行（旧实现同款 Fragment 结构）。 */
function parts(): { label: HTMLDivElement; row: HTMLDivElement } {
  const label = host!.children[0] as HTMLDivElement;
  const row = host!.children[1] as HTMLDivElement;
  return { label, row };
}

const FULL: SubagentStatsData = { totalTokens: 123, totalDurationMs: 2300, totalToolUseCount: 7 };

describe('SubagentStatsView（跨端唯一实现）', () => {
  it('桌面口径：纯文本数值行、标签来自 labels、不挂 border-b', async () => {
    await mount(<SubagentStatsView stats={FULL} labels={LABELS} labelClassName="text-[10px]" />);
    const { label, row } = parts();
    expect(label.textContent).toBe('USAGE_LABEL');
    expect(row.textContent).toBe('123 tok2.3s7 tools');
    expect(host!.textContent).not.toContain('⚡');
    expect(host!.textContent).not.toContain('⏱️');
    expect(host!.textContent).not.toContain('🔧');
    // 基础类名逐字保留（外层样式由调用方给，本件只出内容）。
    expect(label.className).toContain('mb-1.5');
    expect(label.className).toContain('font-semibold');
    expect(label.className).toContain('uppercase');
    expect(label.className).toContain('tracking-wider');
    expect(label.className).toContain('text-ink-faint');
    expect(label.className).toContain('text-[10px]');
    expect(row.className).toContain('flex');
    expect(row.className).toContain('flex-wrap');
    expect(row.className).toContain('items-center');
    expect(row.className).toContain('gap-2');
    expect(row.className).toContain('font-mono');
    expect(row.className).toContain('text-[10.5px]');
    expect(row.className).toContain('text-ink-faint');
    expect(row.className).not.toContain('border-b');
  });

  it('移动口径：showIcons=true 时数值前缀逐字为 ⚡/⏱️/🔧', async () => {
    await mount(
      <SubagentStatsView stats={FULL} labels={LABELS} showIcons labelClassName="text-[9.5px]" />,
    );
    const { label, row } = parts();
    expect(row.textContent).toBe('⚡ 123 tok⏱️ 2.3s🔧 7 tools');
    expect(label.className).toContain('text-[9.5px]');
    expect(label.className).not.toContain('text-[10px]');
  });

  it('三个字段各自 != null 才渲染：缺省不补假数据，0 是合法值', async () => {
    await mount(<SubagentStatsView stats={{}} labels={LABELS} />);
    expect(parts().row.textContent).toBe('');
    expect(parts().label.textContent).toBe('USAGE_LABEL');

    await mount(<SubagentStatsView stats={{ totalTokens: 123 }} labels={LABELS} />);
    expect(parts().row.textContent).toBe('123 tok');

    await mount(<SubagentStatsView stats={{ totalDurationMs: 2300 }} labels={LABELS} />);
    expect(parts().row.textContent).toBe('2.3s');

    await mount(<SubagentStatsView stats={{ totalToolUseCount: 7 }} labels={LABELS} />);
    expect(parts().row.textContent).toBe('7 tools');

    await mount(<SubagentStatsView stats={{ totalTokens: 0 }} labels={LABELS} />);
    expect(parts().row.textContent).toBe('0 tok');
  });

  it('labelClassName / rowClassName 追加在基础类名之后（端内注入面）', async () => {
    await mount(
      <SubagentStatsView stats={FULL} labels={LABELS} labelClassName="text-[9.5px]" rowClassName="extra-row" />,
    );
    const { label, row } = parts();
    expect(label.className.endsWith('text-[9.5px]')).toBe(true);
    expect(row.className.endsWith('extra-row')).toBe(true);
  });

  it('数值格式化沿用 @shared/format 口径（tok 千分位 / 耗时 60s 分档）', async () => {
    await mount(
      <SubagentStatsView
        stats={{ totalTokens: 132400, totalDurationMs: 1560300, totalToolUseCount: 85 }}
        labels={LABELS}
      />,
    );
    expect(parts().row.textContent).toBe('132.4k tok26m 0s85 tools');
  });
});
