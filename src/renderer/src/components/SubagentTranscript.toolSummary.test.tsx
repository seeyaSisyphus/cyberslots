/**
 * @vitest-environment jsdom
 *
 * 桌面端子代理过程流「工具组摘要行」文案契约：
 *  ① 与主对话 ToolGroup **同源**（@shared/toolPresentation 的 summarizeActivity /
 *     formatActivitySummary）——按类别计数：Ran N command(s) / Explored N file(s) ·
 *     M search(es) · K agent query/queries；
 *  ② 只数工具卡（组内思考行不计入），命令与读文件现在同属一个活动组（不再分家）；
 *  ③ 不随界面语言变化：中文环境下同样是英文（回归锚点 —— 此前走
 *     subagentExplored/subagentRan i18n 会显示「探索了 N 项」，与正文不一致）。
 *
 * 「能红」：把本文件的摘要改回旧的「explore 拆 files/searches / shell 单独一组」本地
 * 实现（或旧的 explore/shell 两套分家判定）→ 混组用例只出现 `Ran 1 command` 而
 * 没有 `1 file`（红）。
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

async function render(entries: SubagentTranscriptEntry[]): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<SubagentTranscriptBody entries={entries} closed={false} />);
  });
  return host;
}

describe('桌面端子代理过程流工具组摘要', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  it('explore 组：拆 files/searches 且复数正确；组内思考行不计入', async () => {
    const entries: SubagentTranscriptEntry[] = [
      { seq: 1, kind: 'think', text: '先摸底', ts: 1 },
      ...pair(2, 'Read', 'read', 'c1'),
      ...pair(4, 'Grep', 'search', 'c2'),
    ];
    const host = await render(entries);
    expect(host.textContent).toContain('Explored 1 file · 1 search');
    // 中文 i18n 文案不得出现（与正文一致的英文标注）。
    expect(host.textContent).not.toContain('探索了');
    expect(host.textContent).not.toContain('运行了');
  });

  it('shell 组：Ran N command(s)，单复数随数量走', async () => {
    const one = await render(pair(1, 'Bash', 'execute', 'c1'));
    expect(one.textContent).toContain('Ran 1 command');
    expect(one.textContent).not.toContain('Ran 1 commands');

    const two = await render([...pair(1, 'Bash', 'execute', 'c1'), ...pair(3, 'Bash', 'execute', 'c2')]);
    expect(two.textContent).toContain('Ran 2 commands');
  });

  it('命令 + 读文件现在同属一个活动组：摘要按类别计数 `Ran 1 command · 1 file`', async () => {
    // 旧实现把 shell / explore 拆成两个组 → 会出现两条摘要（Ran / Explored）。
    // 改回本地摘要（或恢复 explore/shell 分家）时本用例红。
    const host = await render([...pair(1, 'Read', 'read', 'c1'), ...pair(3, 'Bash', 'execute', 'c2')]);
    expect(host.textContent).toContain('Ran 1 command · 1 file');
    expect(host.textContent).not.toContain('Explored');
  });
});
