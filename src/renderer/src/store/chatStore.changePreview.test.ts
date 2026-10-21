// @vitest-environment jsdom
/**
 * requestChangePreview 的多根路径解析回归（契约 362 附带问题）。
 *
 * 变更面板与文件预览必须同口径：
 *   - 相对路径交给主进程按会话全部根解析（direct-first + 根基名亲和 + 后缀/同名）；
 *   - 删除文件没有磁盘实体时，回落到同步拼装路径；
 *   - 绝对路径/`..` 越界必须拒绝，不能把工作区外文件带进 changesDiff 读盘链路。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from './chatStore';

type AnyBridge = Record<string, unknown>;

function installBridge(fsResolve: (sessionId: string, rawPath: string) => Promise<string | null>): AnyBridge {
  const bridge: AnyBridge = { fsResolve: vi.fn(fsResolve) };
  (window as unknown as { cyberslots?: AnyBridge }).cyberslots = bridge;
  return bridge;
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  useChatStore.setState({
    activeSessionId: 's-multi',
    sessions: [
      {
        id: 's-multi',
        chatMode: 'work',
        cwd: 'D:/frontend/ws-a',
        workspaceRoots: [
          'D:/frontend/ws-a',
          'D:/frontend/ws-b',
          'D:/projects/app/app-api',
          'D:/projects/app/app-ui',
        ],
      } as never,
    ],
    pendingChangePreview: {},
  } as never);
});

afterEach(() => {
  delete (window as unknown as { cyberslots?: AnyBridge }).cyberslots;
});

describe('requestChangePreview — 多根工作区', () => {
  it('★ 非 active 根的裸相对路径：交给主进程按全部根解析', async () => {
    const bridge = installBridge(async () => 'D:/projects/app/app-api/config/config.uat.json');
    useChatStore.getState().requestChangePreview('s-multi', 'config/config.uat.json');
    await vi.waitFor(() => {
      expect(useChatStore.getState().pendingChangePreview['s-multi']?.path).toBe(
        'D:/projects/app/app-api/config/config.uat.json',
      );
    });
    expect(bridge.fsResolve).toHaveBeenCalledWith('s-multi', 'config/config.uat.json');
  });

  it('★ 与文件预览同优先级：主进程 direct-first 结果覆盖同步亲和兜底', async () => {
    useChatStore.setState({
      sessions: [
        {
          id: 's-multi',
          chatMode: 'work',
          cwd: 'D:/frontend/ws-a',
          workspaceRoots: [
            'D:/frontend/ws-a',
            'D:/projects/app/app-api',
            'D:/projects/app/app-ui',
          ],
        } as never,
      ],
    } as never);
    // 同步亲和兜底会拼到 app-api 根；主进程 direct-first 命中 active 根内的
    // 真实精确相对路径，changes 面板必须以主进程结果为准。
    installBridge(async () => 'D:/frontend/ws-a/app-api/entry.json');
    useChatStore.getState().requestChangePreview('s-multi', 'app-api/entry.json');
    await vi.waitFor(() => {
      expect(useChatStore.getState().pendingChangePreview['s-multi']?.path).toBe(
        'D:/frontend/ws-a/app-api/entry.json',
      );
    });
  });

  it('删除文件（主进程解析 null）回落到同步拼装路径', async () => {
    installBridge(async () => null);
    useChatStore.getState().requestChangePreview('s-multi', 'src/main/foo.ts');
    await vi.waitFor(() => {
      expect(useChatStore.getState().pendingChangePreview['s-multi']?.path).toBe(
        'D:/frontend/ws-a/src/main/foo.ts',
      );
    });
  });

  it('绝对路径在非 active 根内 → 正常打开', () => {
    useChatStore.getState().requestChangePreview('s-multi', 'D:/projects/app/app-ui/config/config.json');
    expect(useChatStore.getState().pendingChangePreview['s-multi']?.path).toBe(
      'D:/projects/app/app-ui/config/config.json',
    );
  });

  it('★ 绝对路径越界 → 不打开 changes 面板', async () => {
    useChatStore.getState().requestChangePreview('s-multi', 'D:/outside/secret.txt');
    await tick();
    expect(useChatStore.getState().pendingChangePreview['s-multi']).toBeUndefined();
  });

  it('★ 相对 `..` 越界 → 不打开 changes 面板', async () => {
    installBridge(async () => null);
    useChatStore.getState().requestChangePreview('s-multi', '../../secret.txt');
    await tick();
    expect(useChatStore.getState().pendingChangePreview['s-multi']).toBeUndefined();
  });

  it('★ 裸文件名主进程 not-found（删除/多处同名）→ 不回落猜测', async () => {
    installBridge(async () => null);
    useChatStore.getState().requestChangePreview('s-multi', 'config.json');
    await tick();
    expect(useChatStore.getState().pendingChangePreview['s-multi']).toBeUndefined();
  });

  it('★ 切会话后迟到的异步解析结果作废', async () => {
    let resolveFn!: (value: string | null) => void;
    installBridge(
      () =>
        new Promise<string | null>((resolve) => {
          resolveFn = resolve;
        }),
    );
    useChatStore.getState().requestChangePreview('s-multi', 'config/config.uat.json');
    useChatStore.setState({ activeSessionId: 's-other' } as never);
    resolveFn('D:/projects/app/app-api/config/config.uat.json');
    await tick();
    expect(useChatStore.getState().pendingChangePreview['s-multi']).toBeUndefined();
  });
});
