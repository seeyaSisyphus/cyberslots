/**
 * @vitest-environment jsdom
 *
 * 手机端 ListAgents 归位为工具行（契约 351）—— 流级接线回归锚点。
 *
 * 不再直接 render `ToolStandalone`：本文件用 `StreamItems.buildRenderItems` 把真实
 * `RemoteMessage[]` 走完整管线（buildStream 分组 → foldFinishedTurns → 渲染项），
 * 再用 `RenderItemNode` 渲染，这样分组/摘要/×N/折叠语义全部被覆盖。
 *
 * 「能红」自检（契约 203，均实测）：
 *  · 还原 `ToolStandalone` 的 `if (isTeamRosterTool(msg)) return <TeamRosterCard …/>`
 *    → **background ListAgents** 用例（不入组、走 ToolStandalone）里 `Listed …` 行消失、
 *    卡片标题出现，转红；而普通 ListAgents 走活动组分支，不经 ToolStandalone ——
 *    这也是为什么必须有那条 background 用例来锚定分派删除；
 *  · 删 `ActivityGroup` 的纯快照单行分支 → `×2` 行变成 `2 agent queries` 摘要，转红；
 *  · 删 `ToolLine` 的 `toolLabel({ ...msg, detail: rawDetail })` →
 *    deferred 用例取回后仍只有 `Listed`、没有计数，转红；
 *  · 删 `ToolLine` 取回失败分支 → `toolBodyUnavailable` 占位消失（静默 no-op），转红。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { RenderItemNode, buildRenderItems, type StreamRenderContext } from './StreamItems';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { SessionIdContext } from './sessionScope';
import type { RemoteMessage } from '../rpc/protocol';

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

/** 真实花名册样本（2026-10-03 本机会话实测，见 @shared/turnFold 的 parseAgentRoster 注）。 */
const REAL_ROSTER =
  'This session is cyberslots-f9 [42ba04] — the name other sessions use to message it.\n\n' +
  'Subagents (1):\n' +
  '  a6315e02e249b1966  ·  racer-opus  ·  running  ·  started 6m ago\n\n' +
  'Peer sessions (3):\n' +
  '  cyberslots-ab [c863fd]  ·  interactive  ·  busy  ·  started 7m ago\n' +
  '  cyberslots-c2 [4606e7]  ·  interactive  ·  idle  ·  started 3m ago\n' +
  '  cyberslots-0b [de783b]  ·  interactive  ·  busy  ·  started 6m ago';

let seq = 0;
const nextId = (prefix: string): string => `${prefix}-${++seq}`;

const listAgents = (over: Partial<ToolCallMsg> = {}): ToolCallMsg => ({
  kind: 'tool_call',
  id: nextId('la'),
  turnId: 1,
  title: 'ListAgents',
  toolKind: 'other',
  toolName: 'ListAgents',
  status: 'completed',
  createdAt: ++seq,
  detail: REAL_ROSTER,
  ...over,
});

const readTool = (over: Partial<ToolCallMsg> = {}): ToolCallMsg => ({
  kind: 'tool_call',
  id: nextId('r'),
  turnId: 1,
  title: 'read src/main/index.ts',
  toolKind: 'read',
  toolName: 'read',
  status: 'completed',
  createdAt: ++seq,
  locations: ['src/main/index.ts'],
  ...over,
});

const executeTool = (over: Partial<ToolCallMsg> = {}): ToolCallMsg => ({
  kind: 'tool_call',
  id: nextId('x'),
  turnId: 1,
  title: 'bash npm test',
  toolKind: 'execute',
  toolName: 'bash',
  status: 'completed',
  createdAt: ++seq,
  ...over,
});

const thinking = (over: Partial<Extract<RemoteMessage, { kind: 'thinking' }>> = {}): RemoteMessage => ({
  kind: 'thinking',
  id: nextId('th'),
  turnId: 1,
  text: '先查一下协作网络',
  streaming: false,
  createdAt: ++seq,
  durationMs: 1000,
  ...over,
});

const turnEnd = (turnId = 1): RemoteMessage => ({
  kind: 'turn_end',
  id: nextId('te'),
  turnId,
  stopReason: 'end_turn',
  createdAt: ++seq,
});

let host: HTMLDivElement;
let root: Root;
let loadMessageBody: MockInstance<(sessionId: string, messageId: string) => Promise<boolean>>;
let bodies: Record<string, { detail?: string }>;

const ctx: StreamRenderContext = { canUndo: false, busy: false };

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  bodies = {};
  useRemoteStore.setState({ messageBodies: {} });
  loadMessageBody = vi
    .spyOn(useRemoteStore.getState(), 'loadMessageBody')
    .mockImplementation(async (sessionId: string, messageId: string) => {
      const body = bodies[messageId];
      if (!body) return false;
      useRemoteStore.setState({ messageBodies: { [`${sessionId}:${messageId}`]: body } });
      return true;
    });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  loadMessageBody.mockRestore();
});

async function renderMessages(messages: RemoteMessage[]): Promise<void> {
  const items = buildRenderItems(messages);
  await act(async () => {
    root.render(
      <SessionIdContext.Provider value="s1">
        <div>
          {items.map((it) => (
            <div key={it.type === 'tools' ? it.id : it.type === 'worked' ? it.key : it.msg.id}>
              <RenderItemNode it={it} ctx={ctx} />
            </div>
          ))}
        </div>
      </SessionIdContext.Provider>,
    );
  });
}

const click = async (el: Element): Promise<void> => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
};

/** 行内 span 之间的视觉 gap 不体现在 textContent 里（`Listed` 与对象位分开渲染）——
 *  按「字母→数字」补一个空格后再断言**可见文案**，不改实现。 */
const rowText = (el: Element | null | undefined): string =>
  (el?.textContent ?? '').replace(/([A-Za-z])(\d)/g, '$1 $2');

const buttonWithText = (text: string): HTMLButtonElement | undefined =>
  [...host.querySelectorAll('button')].find((b) => rowText(b).includes(text));

describe('手机端 ListAgents 工具行（流级）', () => {
  it('单条 ListAgents 是一条带计数的工具行，展开看引擎原文花名册（不再是卡）', async () => {
    await renderMessages([listAgents()]);

    const text = rowText(host);
    expect(text).toContain('Listed 1 agent · 3 peers');
    // 旧卡片标题/空态不得出现
    expect(text).not.toContain('协作网络');
    expect(text).not.toContain('暂无成员');

    const row = buttonWithText('Listed 1 agent · 3 peers');
    expect(row, '行必须是可展开的 button').toBeTruthy();
    await click(row!);

    expect(host.textContent).toContain('cyberslots-f9');
    expect(host.textContent).toContain('racer-opus');
    expect(host.textContent).toContain('cyberslots-ab');
    expect(host.textContent).toContain('a6315e02e249b1966');
  });

  it('background ListAgents 不入组：走独立工具行分派（还原卡片早退即红）', async () => {
    // 普通 ListAgents 走活动组分支（不经 ToolStandalone）；background 形态不入组，
    // 才会落到 ToolStandalone。这条用例专门锚定「删掉卡片早退」这一改动。
    await renderMessages([listAgents({ background: true })]);

    const text = rowText(host);
    expect(text).toContain('Listed 1 agent · 3 peers');
    expect(text).not.toContain('协作网络');
    expect(text).not.toContain('暂无成员');
  });

  it('紧邻思考的单条 ListAgents：思考行照常显示，工具行仍带计数（不被 1 agent query 摘要吞掉）', async () => {
    await renderMessages([thinking(), listAgents()]);

    const text = rowText(host);
    expect(text).toContain('Thought');
    expect(text).toContain('Listed 1 agent · 3 peers');
    expect(text).not.toContain('1 agent query');
  });

  it('混合活动组：折叠只报 Used 3 tools，展开出完整分类并见 ListAgents 行', async () => {
    await renderMessages([readTool(), listAgents(), executeTool()]);

    // 多类别折叠报总览动作（端内不拼接分类）。
    expect(rowText(host)).toContain('Used 3 tools');
    expect(rowText(host)).not.toContain('Ran 1 command');
    const summary = buttonWithText('Used 3 tools');
    expect(summary).toBeTruthy();
    await click(summary!);
    expect(rowText(host)).toContain('1 command · 1 file read · 1 agent query');
    expect(rowText(host)).toContain('Listed 1 agent · 3 peers');
  });

  it('进行中活动窗：尾部相邻快照折叠成一行并渲染 ×N（ToolRow repeat 已下沉到窗口行）', async () => {
    await renderMessages([
      listAgents({ id: 'la-live-1', createdAt: 300 }),
      listAgents({ id: 'la-live-2', createdAt: 301 }),
      executeTool({ id: 'x-live', status: 'in_progress', createdAt: 302 }),
    ]);

    const text = rowText(host);
    expect(text).toContain('Running');
    // 活动窗只渲染折叠行（不是逐条 raw entry）：尾部快照一行 ×2。
    expect(text).toContain('×2');
    expect(text).toContain('Listed 1 agent · 3 peers');
    expect(text).not.toContain('2 agent queries');
  });

  it('连续两个相同终态快照：组行直接 Listed … ×2，展开后逐条可看（无 N agent queries 摘要）', async () => {
    const a = listAgents({ id: 'la-same-1', createdAt: 100 });
    const b = listAgents({ id: 'la-same-2', createdAt: 101 });
    await renderMessages([a, b]);

    const text = rowText(host);
    expect(text).toContain('×2');
    expect(text).toContain('Listed 1 agent · 3 peers');
    expect(text).not.toContain('2 agent queries');

    // 展开 SnapshotRun：两条被折叠的 ToolLine 逐一出现（各自仍是可展开行）。
    const runRow = buttonWithText('×2');
    expect(runRow).toBeTruthy();
    await click(runRow!);
    const nested = [...host.querySelectorAll('button')].filter(
      (b) => rowText(b).includes('Listed 1 agent · 3 peers') && !rowText(b).includes('×2'),
    );
    expect(nested).toHaveLength(2);

    // 逐条展开各自的原文（每条 ToolLine 自带展开态与正文）。
    await click(nested[0]!);
    await click(nested[1]!);
    expect(host.querySelectorAll('pre')).toHaveLength(2);
    expect(host.textContent).toContain('racer-opus');
  });

  it('两条 detailDeferred：未取回时不误折叠；取回后行上出现计数，且不产生 ×2', async () => {
    bodies['la-def-1'] = { detail: REAL_ROSTER };
    bodies['la-def-2'] = { detail: REAL_ROSTER };
    await renderMessages([
      listAgents({ id: 'la-def-1', detail: undefined, detailDeferred: true, createdAt: 200 }),
      listAgents({ id: 'la-def-2', detail: undefined, detailDeferred: true, createdAt: 201 }),
    ]);

    // 正文未随帧 → 签名 undefined → 两行独立（不折叠），行上出述职动词。
    expect(host.textContent).toContain('Queried 2 agents');
    expect(host.textContent).not.toContain('×2');
    const summary = buttonWithText('Queried 2 agents');
    await click(summary!);

    const rowsBefore = [...host.querySelectorAll('button')].filter((b) => (b.textContent ?? '').trim() === 'Listed');
    expect(rowsBefore).toHaveLength(2);

    await click(rowsBefore[0]!);
    expect(loadMessageBody).toHaveBeenCalledWith('s1', 'la-def-1');
    // 取回后标签用 rawDetail 重算 → 计数出现（删该行此断言必红）。
    expect(rowText(host)).toContain('Listed 1 agent · 3 peers');

    await click(rowsBefore[1]!);
    expect(loadMessageBody).toHaveBeenCalledWith('s1', 'la-def-2');
    // 已知边界（少折、不误折）：rows 由 entries 引用 memo 决定；`detailDeferred` 的正文
    // 取回后落在 messageBodies，不会改写 entries，故本次渲染不重算签名、不出现 ×2。
    // 想折需把已取回 body 并入签名输入（代价：parseAgentRoster 进入会随条目变化的派生路径）。
    expect(host.textContent).not.toContain('×2');
  });

  it('取回失败：行尾出 toolBodyUnavailable 占位，再次点按重试成功后展开原文（不静默 no-op）', async () => {
    await renderMessages([listAgents({ id: 'la-fail', detail: undefined, detailDeferred: true })]);

    expect(host.textContent).not.toContain('正文取回失败');
    const row = buttonWithText('Listed');
    expect(row).toBeTruthy();
    // 第一次取回失败（bodies 为空 → mock 返回 false）。
    await click(row!);
    expect(loadMessageBody).toHaveBeenCalledWith('s1', 'la-fail');
    expect(host.textContent).toContain('正文取回失败');

    // 补上正文后再次点按同一行 → 重试成功并展开。
    bodies['la-fail'] = { detail: REAL_ROSTER };
    await click(row!);
    expect(rowText(host)).toContain('Listed 1 agent · 3 peers');
    expect(host.textContent).toContain('racer-opus');
  });

  it('background 工具不入组：行保持独立，且不阻塞同回合 read 组折进 Worked for', async () => {
    await renderMessages([
      executeTool({ id: 'bg-1', status: 'in_progress', background: true }),
      readTool({ id: 'r-1' }),
      turnEnd(),
    ]);

    const text = host.textContent ?? '';
    expect(text).toContain('in background');
    const worked = buttonWithText('Worked');
    expect(worked, '同回合过程块必须折进 Worked for').toBeTruthy();
    await click(worked!);
    // read 已折入 Worked for（展开可见）；background 行仍在顶层可见。
    expect(host.textContent).toContain('Read 1 file');
  });
});
