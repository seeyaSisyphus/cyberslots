/**
 * @vitest-environment jsdom
 *
 * 手机端 Agent Team 花名册卡（TeamRosterCard）接线 + defer 取回回归锚点
 * （契约 24 / 76 / 225）。
 *
 * 背景：claude 的 `ListAgents` 结果是纯文本花名册；手机端投影把正文压进 `detail`，
 * 且**终态 + 超 `REMOTE_BODY_INLINE_MAX` 时整条 `detail` 不下发**（只带
 * `detailDeferred`）。若不接 `useMessageBody` 取回，卡片会渲染成空花名册且无从加载
 * （违反契约 225）。
 *
 * 「能红」自检（契约 203，两条均已实测）：
 *  · 删 `ToolStandalone` 的 `if (isTeamRosterTool(msg)) return <TeamRosterCard …/>;` → 花名册字段消失，用例转红；
 *  · 删 `TeamRosterCard.onHead` 的 `ensure()` 取回分支 → 「点按取回」用例转红
 *    （该用例走**真实点击** + `loadMessageBody` 替身，而非直接注入 store）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { ToolStandalone } from './TurnParts';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { SessionIdContext } from './sessionScope';
import type { RemoteMessage } from '../rpc/protocol';

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

const REAL_ROSTER =
  'This session is cyberslots-f9 [42ba04] — the name other sessions use to message it.\n\n' +
  'Subagents (1):\n' +
  '  a6315e02e249b1966  ·  racer-opus  ·  running  ·  started 6m ago\n\n' +
  'Peer sessions (3):\n' +
  '  cyberslots-ab [c863fd]  ·  interactive  ·  busy  ·  started 7m ago\n' +
  '  cyberslots-c2 [4606e7]  ·  interactive  ·  idle  ·  started 3m ago\n' +
  '  cyberslots-0b [de783b]  ·  interactive  ·  busy  ·  started 6m ago';

const ROSTER: ToolCallMsg = {
  kind: 'tool_call',
  id: 'm-roster',
  turnId: 1,
  title: 'ListAgents',
  toolKind: 'other',
  toolName: 'ListAgents',
  status: 'completed',
  createdAt: 1,
  detail: REAL_ROSTER,
};

/** 终态 + 超阈值：detail 不下发，只带 deferred 标记（主进程 shouldDeferBody 口径）。 */
const DEFERRED: ToolCallMsg = {
  kind: 'tool_call',
  id: 'm-roster-deferred',
  turnId: 1,
  title: 'ListAgents',
  toolKind: 'other',
  toolName: 'ListAgents',
  status: 'completed',
  createdAt: 1,
  detailDeferred: true,
};

describe('手机端 Agent Team 花名册卡', () => {
  let host: HTMLDivElement;
  let root: Root;
  /** 按需拉取的替身：成功时把花名册正文写进真实 store（走真实缓存读取路径）。 */
  let loadMessageBody: MockInstance<(sessionId: string, messageId: string) => Promise<boolean>>;
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ messageBodies: {} });
    loadMessageBody = vi
      .spyOn(useRemoteStore.getState(), 'loadMessageBody')
      .mockImplementation(async (sessionId: string, messageId: string) => {
        useRemoteStore.setState({ messageBodies: { [`${sessionId}:${messageId}`]: { detail: REAL_ROSTER } } });
        return true;
      });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    host.remove();
    loadMessageBody.mockRestore();
  });

  const render = async (msg: ToolCallMsg): Promise<HTMLElement> => {
    await act(async () => {
      root.render(
        <SessionIdContext.Provider value="s1">
          <ToolStandalone msg={msg} />
        </SessionIdContext.Provider>,
      );
    });
    return host;
  };

  it('toolName=ListAgents 渲染 TeamRosterCard（花名册结构化可见），不落到通用工具行', async () => {
    const el = await render(ROSTER);
    const text = el.textContent ?? '';
    expect(text).toContain('cyberslots-f9');
    expect(text).toContain('racer-opus');
    expect(text).toContain('cyberslots-ab');
    expect(text).toContain('a6315e02e249b1966');
    expect(text).not.toContain('Listed');
  });

  it('不挂星轨（花名册是快照；契约 29/300）', async () => {
    const el = await render(ROSTER);
    expect(el.querySelector('.engine-orbit-ring')).toBeNull();
    expect(el.querySelector('.brand-sparkle')).toBeNull();
  });

  it('★ detailDeferred：正文未随帧显示占位（非空花名册）；点按卡头经 useMessageBody 取回后渲染花名册', async () => {
    const el = await render(DEFERRED);
    // 未取回：占位文案，绝不渲染成「暂无成员」空态
    expect(el.textContent).toContain('花名册未随帧');
    expect(el.textContent).not.toContain('racer-opus');
    expect(loadMessageBody).not.toHaveBeenCalled();

    // 真实点击卡头 → 触发 ensure() → loadMessageBody 取回
    const head = el.querySelector('button');
    expect(head, '卡头必须是 button').not.toBeNull();
    await act(async () => {
      head?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 取回通路被真实调用，且取回后花名册结构化字段可见（删 ensure() 分支此断言必红）
    expect(loadMessageBody).toHaveBeenCalledWith('s1', 'm-roster-deferred');
    expect(el.textContent).toContain('racer-opus');
    expect(el.textContent).toContain('cyberslots-f9');
  });

  it('英文 locale 下年龄用 i18n（不硬编码中文「前」）', async () => {
    useI18nStore.setState({ locale: 'en' });
    const el = await render(ROSTER);
    expect(el.textContent).toContain('6m ago');
    expect(el.textContent).not.toContain('前');
  });
});
