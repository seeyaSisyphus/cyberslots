/**
 * @vitest-environment jsdom
 *
 * WorkspaceSheet 工作区抽屉测试：
 * 1. 隔离会话：检出路径（userData\worktrees\…\cs-MMDD-xxxx）换回源仓库名/源路径展示；
 * 2. active/增删目录先存草稿，应用时仅发一次完整请求；净无变化不提交；
 * 3. 回合在途（running/awaiting）仍拦截交互并给出「会话进行中」提示；
 * 4. apply 成功后 patchSession 写回 cwd/status 并关闭，消除 refreshSessions 回流前旧态空窗。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';


vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { WorkspaceSheet } from './WorkspaceSheet';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SafeSessionMeta, SessionSummary } from '../rpc/protocol';

const SID = 'sess-ws-1';
const CHECKOUT = 'C:\\Users\\x\\AppData\\Roaming\\CyberSlots\\worktrees\\e4d32c21\\cs-0909-ryz4';
const SOURCE = 'D:\\ai-agent\\cyberslots';

function makeMeta(over: Partial<SafeSessionMeta> = {}): SafeSessionMeta {
  return {
    id: SID,
    engine: 'kimi',
    title: '隔离会话',
    cwd: CHECKOUT,
    workspaceRoots: [CHECKOUT],
    status: 'idle',
    chatMode: 'work',
    modelId: 'k1',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: Date.now(),
    ...over,
  } as SafeSessionMeta;
}

function makeStoreSession(status: SessionSummary['status']): SessionSummary {
  return { ...makeMeta({ status }), workspaceRoots: undefined } as unknown as SessionSummary;
}

describe('WorkspaceSheet 工作区抽屉', () => {
  let host: HTMLDivElement;
  let root: Root | null;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    vi.mocked(client.call).mockClear();
    useRemoteStore.setState({ sessions: [] });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = null;
  });

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    host.remove();
  });

  async function mount(meta: SafeSessionMeta): Promise<void> {
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <WorkspaceSheet open meta={meta} onClose={() => undefined} onChanged={() => undefined} />,
      );
    });
    await act(async () => {});
  }

  it('位移挂全屏轨道，卡片只保活合成层', async () => {
    await mount(makeMeta());
    const card = host.querySelector('.sheet-layer') as HTMLElement | null;
    expect(card).not.toBeNull();
    expect(card!.parentElement!.classList.contains('sheet-dock-in')).toBe(true);
    expect(card!.classList.contains('sheet-dock-in')).toBe(false);
  });

  it('隔离会话：条目显示源项目名与源路径，不暴露检出目录名', async () => {
    await mount(
      makeMeta({
        worktreeEntries: [{ path: CHECKOUT, sourceRepo: SOURCE }],
      }),
    );
    expect(host.textContent).toContain('cyberslots');
    expect(host.textContent).not.toContain('cs-0909-ryz4');
    expect(host.textContent).not.toContain('worktrees');
  });

  it('直通目录（不在 worktreeEntries 映射内）原样展示路径', async () => {
    await mount(
      makeMeta({
        cwd: 'D:\\docs',
        workspaceRoots: ['D:\\docs'],
        worktreeEntries: [{ path: CHECKOUT, sourceRepo: SOURCE }],
      }),
    );
    expect(host.textContent).toContain('docs');
  });

  it('回合在途（running）显示「会话进行中」提示并锁定操作', async () => {
    const DIR_A = 'D:\\repo\\alpha';
    const DIR_B = 'D:\\repo\\beta';
    await mount(makeMeta({ cwd: DIR_A, workspaceRoots: [DIR_A, DIR_B], status: 'running' }));
    expect(host.textContent).toContain('会话进行中，结束后才能调整');
    // 非活跃行的「切换」按钮被禁用（双目录才有切换行）
    const rows = [...host.querySelectorAll('.rounded-2xl')];
    const rowB = rows.find((r) => r.textContent?.includes('beta'));
    const switchBtn = [...(rowB?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === '切换');
    expect(switchBtn?.disabled).toBe(true);
    // 添加按钮同样被锁定
    const addBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('浏览电脑文件夹添加'));
    expect(addBtn?.disabled).toBe(true);
  });

  it('引擎热重启（starting）对用户透明：不锁面板、不弹底部提示行', async () => {
    // meta 快照 starting（例如上一轮切目录刚触发热重启、抽屉重开时拿到旧快照）
    await mount(makeMeta({ status: 'starting' }));
    // 不显示「会话进行中」；也不显示旧的「引擎启动中」横幅（已按行内副标题内化）
    expect(host.textContent).not.toContain('会话进行中');
    expect(host.textContent).not.toContain('引擎启动中，完成后即可调整');
    // 添加按钮可用（不被 starting 锁死）
    const addBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('浏览电脑文件夹添加'));
    expect(addBtn?.disabled).toBe(false);
  });

  it('切 active 先进入草稿，应用时仅发一次完整请求并写回 store', async () => {
    const DIR_A = 'D:\\repo\\alpha';
    const DIR_B = 'D:\\repo\\beta';
    useRemoteStore.setState({ sessions: [makeStoreSession('idle')] });
    const rpcSpy = vi.mocked(client.call).mockImplementation(async (method) => {
      if (method === 'session.workspaceUpdate') {
        return {
          meta: makeMeta({ cwd: DIR_B, workspaceRoots: [DIR_A, DIR_B], status: 'starting' }),
          settings: {},
        };
      }
      return {};
    });
    const onChanged = vi.fn();
    const onClose = vi.fn();
    await act(async () => {
      root = createRoot(host);
      root.render(
        <WorkspaceSheet open meta={makeMeta({ cwd: DIR_A, workspaceRoots: [DIR_A, DIR_B], status: 'idle' })} onClose={onClose} onChanged={onChanged} />,
      );
    });
    await act(async () => {});

    const rows = [...host.querySelectorAll('.rounded-2xl')];
    const rowB = rows.find((r) => r.textContent?.includes('beta'));
    const switchBtn = [...(rowB?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === '切换');
    expect(switchBtn).toBeDefined();
    await act(async () => {
      switchBtn!.click();
    });

    expect(rpcSpy).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
    expect(rowB?.textContent).toContain('待切换');

    const applyBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('应用并重启'));
    expect(applyBtn?.disabled).toBe(false);
    await act(async () => {
      applyBtn!.click();
      await Promise.resolve();
    });

    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(rpcSpy).toHaveBeenCalledWith('session.workspaceUpdate', {
      sessionId: SID,
      members: [DIR_A, DIR_B],
      activeCwd: DIR_B,
    }, 60_000);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    const stored = useRemoteStore.getState().sessions.find((s) => s.id === SID);
    expect(stored?.status).toBe('starting');
    expect(stored?.cwd).toBe(DIR_B);
    expect(rowB?.textContent).toContain('工作中');
    rpcSpy.mockRestore();
  });

  it('active 切走再切回属于净无变化：应用禁用且不发请求', async () => {
    const DIR_A = 'D:\\repo\\alpha';
    const DIR_B = 'D:\\repo\\beta';
    const rpcSpy = vi.mocked(client.call);
    await mount(makeMeta({ cwd: DIR_A, workspaceRoots: [DIR_A, DIR_B], status: 'idle' }));
    const applyBtn = () => [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('应用并重启'));
    const switchTo = (name: string) => {
      const row = [...host.querySelectorAll('.rounded-2xl')].find((r) => r.textContent?.includes(name));
      const btn = [...(row?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === '切换');
      expect(btn).toBeDefined();
      btn!.click();
    };

    await act(async () => switchTo('beta'));
    expect(applyBtn()?.disabled).toBe(false);
    await act(async () => switchTo('alpha'));
    expect(applyBtn()?.disabled).toBe(true);
    expect(rpcSpy).not.toHaveBeenCalled();
  });

  it('草稿期间另一端正改 active：应用被拦截且不发请求', async () => {
    const DIR_A = 'D:\\repo\\alpha';
    const DIR_B = 'D:\\repo\\beta';
    const showToast = vi.fn();
    useRemoteStore.setState({ showToast });
    const rpcSpy = vi.mocked(client.call);
    await mount(makeMeta({ cwd: DIR_A, workspaceRoots: [DIR_A, DIR_B], status: 'idle' }));
    const rowB = [...host.querySelectorAll('.rounded-2xl')].find((r) => r.textContent?.includes('beta'));
    const switchBtn = [...(rowB?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === '切换');
    await act(async () => switchBtn!.click());

    await act(async () => {
      useRemoteStore.setState({
        sessions: [makeMeta({ cwd: DIR_B, workspaceRoots: [DIR_A, DIR_B], status: 'idle' }) as unknown as SessionSummary],
      });
    });
    const applyBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('应用并重启'));
    await act(async () => applyBtn!.click());

    expect(rpcSpy).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith('工作区已在其他位置更新，请重新打开后再编辑');
  });
});
