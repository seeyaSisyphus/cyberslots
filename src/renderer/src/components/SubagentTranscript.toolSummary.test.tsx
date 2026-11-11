/**
 * @vitest-environment jsdom
 *
 * 桌面端子代理过程流「工具组摘要行」文案契约：
 *  ① 与主对话 ToolGroup **同源**（@shared/toolPresentation 的 summarizeActivity /
 *     formatActivitySummary）——折叠态单类别保留动作述职短语（Ran N command(s) /
 *     Read N file(s) / Explored N search(es) / Queried N agent(s)），多类别统一汇报
 *     动作总览 `Used N tools`；展开态由 shared 给出完整分类
 *     （`N file(s) read` / `N other tool(s)` …），端内不重写；
 *  ② 多类别折叠时不得提前出现分类明细（`data-activity-breakdown` 仅在展开后渲染，
 *     自然换行、不 truncate）；
 *  ③ 只数工具卡（组内思考行不计入），命令与读文件现在同属一个活动组（不再分家）；
 *  ④ 不随界面语言变化：中文环境下同样是英文（回归锚点 —— 此前走
 *     subagentExplored/subagentRan i18n 会显示「探索了 N 项」，与正文不一致）。
 *
 * 「能红」：把本文件的摘要改回旧的「explore 拆 files/searches / shell 单独一组」本地
 * 实现（或旧的 explore/shell 两套分家判定）→ 混组用例只出现 `1 command` 而
 * 没有 `1 file read`（红）；把 breakdown 移到折叠态渲染或挂 `truncate` → 样式用例红。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { SubagentTranscriptBody } from './SubagentTranscript';
import type { SubagentTranscriptEntry } from '@shared/types';

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

/** 成对的「调用 + 结果」条目（结果落地 = 工具卡终态，组收拢为摘要行）。 */
function pair(seq: number, title: string, toolKind: string, toolCallId: string): SubagentTranscriptEntry[] {
  return [
    { seq, kind: 'tool_call', text: title, input: '{}', toolCallId, toolKind, ts: seq },
    { seq: seq + 1, kind: 'tool_result', output: 'ok', toolCallId, ok: true, ts: seq + 1 },
  ];
}

/** 追加一条正文尾巴：让工具组成为「历史组」而不是运行中的尾组 —— 本文件钉的是
 *  摘要行文案；运行中的尾组现在是活动窗（见 SubagentTranscript.liveWindow 用例）。 */
function withTailText(entries: SubagentTranscriptEntry[]): SubagentTranscriptEntry[] {
  const seq = (entries.at(-1)?.seq ?? 0) + 1;
  return [...entries, { seq, kind: 'text', text: 'DONE', ts: seq }];
}

async function render(entries: SubagentTranscriptEntry[]): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<SubagentTranscriptBody entries={withTailText(entries)} closed={false} />);
  });
  return host;
}

/** 点击含指定文案的按钮（摘要头 / 组内行）。 */
async function clickText(host: HTMLElement, text: string): Promise<void> {
  const btn = [...host.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(text));
  if (!btn) throw new Error(`找不到按钮：${text}`);
  await act(async () => {
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('桌面端子代理过程流工具组摘要', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  it('多类别：折叠报 Used N tools，展开后才出完整分类（files read / searches / other tools）', async () => {
    const entries: SubagentTranscriptEntry[] = [
      { seq: 1, kind: 'think', text: '先摸底', ts: 1 },
      ...pair(2, 'Read', 'read', 'c1'),
      ...pair(4, 'Grep', 'search', 'c2'),
      ...pair(6, 'mcp__x__y', 'other', 'c3'),
    ];
    const host = await render(entries);
    // 折叠态：真实调用数（思考行不计入），不提前泄露分类。
    expect(host.textContent).toContain('Used 3 tools');
    expect(host.textContent).not.toContain('1 file read');
    expect(host.querySelector('[data-activity-breakdown]')).toBeNull();
    // 中文 i18n 文案不得出现（与正文一致的英文标注）。
    expect(host.textContent).not.toContain('探索了');
    expect(host.textContent).not.toContain('运行了');

    await clickText(host, 'Used 3 tools');
    const breakdown = host.querySelector<HTMLElement>('[data-activity-breakdown]');
    expect(breakdown, '展开后缺少分类明细行').toBeTruthy();
    expect(breakdown!.textContent).toBe('1 file read · 1 search · 1 other tool');
    // 窄容器自然换行、不截断（旧实现单行 truncate → 断言红）。
    expect(breakdown!.className).toContain('whitespace-normal');
    expect(breakdown!.className).toContain('pl-[22px]');
    expect(breakdown!.className).not.toContain('truncate');
  });

  it('shell 组：单类别 Ran N command(s)，展开不重复同义分类行', async () => {
    const one = await render(pair(1, 'Bash', 'execute', 'c1'));
    expect(one.textContent).toContain('Ran 1 command');
    expect(one.textContent).not.toContain('Ran 1 commands');
    await clickText(one, 'Ran 1 command');
    // 先证明 Collapsible 确实打开（否则“无 breakdown”可能只是 no-op 假绿）。
    const pane = [...one.querySelectorAll<HTMLElement>('div')].find((el) => el.style.gridTemplateRows === '1fr');
    expect(pane, 'Collapsible 未打开').toBeTruthy();
    expect(one.querySelector('[data-activity-breakdown]')).toBeNull();

    const two = await render([...pair(1, 'Bash', 'execute', 'c1'), ...pair(3, 'Bash', 'execute', 'c2')]);
    expect(two.textContent).toContain('Ran 2 commands');
  });

  it('命令 + 读文件同属一个活动组：折叠 `Used 2 tools`，展开 `1 command · 1 file read`', async () => {
    // 旧实现把 shell / explore 拆成两个组 → 会出现两条摘要（Ran / Explored）。
    // 改回本地摘要（或恢复 explore/shell 分家）时本用例红。
    const host = await render([...pair(1, 'Read', 'read', 'c1'), ...pair(3, 'Bash', 'execute', 'c2')]);
    expect(host.textContent).toContain('Used 2 tools');
    expect(host.textContent).not.toContain('Ran 1 command');
    await clickText(host, 'Used 2 tools');
    expect(host.textContent).toContain('1 command · 1 file read');
    expect(host.textContent).not.toContain('Explored');
  });
});
