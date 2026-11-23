/**
 * @vitest-environment jsdom
 *
 * 会话工作区编辑草稿：移除 / 切 active / 管理页添加在应用前不得发 IPC；
 * 最终一次提交完整 members + activeCwd；ambiguous 重试不得丢 active。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { AppSettings, SessionMeta, WorkspaceInfo } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import SessionWorkspaceDialog from './SessionWorkspaceDialog';

const SID = 'session-workspace-draft';
const A = 'D:\\repo\\alpha';
const B = 'D:\\repo\\beta';
const C = 'D:\\repo\\gamma';
const D = 'D:\\repo\\delta';
const WS_AB: WorkspaceInfo = { id: 'ws-ab', name: '甲乙工作区', folders: [A, B], createdAt: 1 };

function makeMeta(members: string[] = [A, B, C], activeCwd = A): SessionMeta {
  return {
    id: SID,
    engine: 'kimi',
    title: '工作区草稿测试',
    cwd: activeCwd,
    workspaceRoots: members,
    status: 'idle',
    chatMode: 'work',
    modelId: 'k1',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: 1,
  } as SessionMeta;
}

const buttons = (): HTMLButtonElement[] => [...document.body.querySelectorAll('button')];
const findButton = (text: string): HTMLButtonElement | undefined => buttons().find((b) => b.textContent?.includes(text));
const findRow = (name: string): HTMLDivElement | undefined =>
  [...document.body.querySelectorAll<HTMLDivElement>('div.group.flex.items-center')].find((row) => row.textContent?.includes(name));

async function click(button: HTMLButtonElement | undefined): Promise<void> {
  expect(button, '目标按钮应存在').toBeTruthy();
  await act(async () => {
    button!.click();
    await Promise.resolve();
  });
}

describe('SessionWorkspaceDialog 工作区编辑草稿', () => {
  let host: HTMLDivElement;
  let root: Root | null;
  let onClose: Mock<() => void>;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = null;
    onClose = vi.fn<() => void>();
  });

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    host.remove();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  async function mount(
    update: ReturnType<typeof vi.fn>,
    meta = makeMeta(),
    initialView: 'add' | 'manage' = 'manage',
  ): Promise<void> {
    useChatStore.setState({
      sessions: [meta],
      settings: {
        language: 'zh',
        folderPickerMode: 'builtin',
        workspaces: [WS_AB, { id: 'ws-d', name: 'delta', folders: [D], createdAt: 2 }],
      } as unknown as AppSettings,
      sending: {},
      dispatching: {},
      sessionWorkspaceUpdate: update as never,
    });
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <SessionWorkspaceDialog
          sessionId={SID}
          meta={meta}
          workspace={undefined}
          open
          initialView={initialView}
          onClose={onClose}
        />,
      );
    });
  }

  it('移除、切 active、管理页添加全程零 IPC，最终一次提交完整终态', async () => {
    const update = vi.fn(async () => undefined);
    await mount(update);

    const rowB = findRow('beta');
    await click(rowB?.querySelectorAll('button')[1]);
    await click(findRow('gamma')?.querySelectorAll('button')[0]);
    await click(findButton('添加项目'));
    await click(findButton('delta'));
    await click(findButton('加入待应用清单'));

    expect(update).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('待应用：新增 1 · 移除 1');
    expect(document.body.textContent).toContain('active 待切到 gamma');

    await click(findButton('应用并重启'));

    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(SID, [A, C, D], { workspaceId: undefined, activeCwd: C });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ambiguous 选择工作区后按原 members + activeCwd 重试并关闭', async () => {
    const update = vi.fn()
      .mockImplementationOnce(async () => ({ ambiguous: [WS_AB] }))
      .mockImplementationOnce(async () => undefined);
    await mount(update, makeMeta([A, B], A));

    await click(findRow('beta')?.querySelectorAll('button')[0]);
    await click(findButton('应用并重启'));
    expect(update).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('选择要加入的工作区');
    expect(onClose).not.toHaveBeenCalled();

    await click(findButton('甲乙工作区'));

    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenNthCalledWith(1, SID, [A, B], { workspaceId: undefined, activeCwd: B });
    expect(update).toHaveBeenNthCalledWith(2, SID, [A, B], { workspaceId: WS_AB.id, activeCwd: B });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('active 切走再切回为净无变化，应用禁用且取消零提交', async () => {
    const update = vi.fn(async () => undefined);
    await mount(update, makeMeta([A, B], A));

    await click(findRow('beta')?.querySelectorAll('button')[0]);
    expect(findButton('应用并重启')?.disabled).toBe(false);
    await click(findRow('alpha')?.querySelectorAll('button')[0]);
    expect(findButton('应用并重启')?.disabled).toBe(true);

    await click(findButton('取消'));
    expect(update).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('单项目直接添加保留一次确认提交', async () => {
    const update = vi.fn(async () => undefined);
    await mount(update, makeMeta([A], A), 'add');

    await click(findButton('beta'));
    await click(findButton('添加 1 个项目'));

    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(SID, [A, B], { workspaceId: undefined, activeCwd: A });
  });

  it('草稿期间工作区被外部更新：提示重新打开并禁止旧草稿覆盖', async () => {
    const update = vi.fn(async () => undefined);
    const initial = makeMeta([A, B], A);
    await mount(update, initial);
    await click(findRow('beta')?.querySelectorAll('button')[0]);

    const external = makeMeta([A, B], B);
    await act(async () => {
      useChatStore.setState({ sessions: [external] });
      root!.render(
        <SessionWorkspaceDialog
          sessionId={SID}
          meta={external}
          workspace={undefined}
          open
          initialView="manage"
          onClose={onClose}
        />,
      );
    });

    expect(document.body.textContent).toContain('工作区已在其他位置更新');
    expect(findButton('应用并重启')?.disabled).toBe(true);
    expect(update).not.toHaveBeenCalled();
  });
});
