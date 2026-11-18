/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi, beforeAll } from 'vitest';
import { useI18nStore } from '../../i18n';
import { WorkspaceFilesSheet } from './WorkspaceFilesSheet';
import { client, useRemoteStore } from '../../store/remoteStore';
import type { SafeSessionMeta } from '../../rpc/protocol';

// 组件/服务文案已接入 i18n：jsdom 的 navigator.language 是 en-US，先把词典钉在中文再断言中文文案。
beforeAll(() => {
  useI18nStore.setState({ locale: 'zh' });
});

describe('WorkspaceFilesSheet 移动端工作区文件与变更弹层', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useRemoteStore.setState({
      sessions: [],
    });
  });

  it('文件与变更弹窗不可通过向下滑动或点击遮罩关闭，仅可通过点击 X 按钮关闭', async () => {
    const onClose = vi.fn();
    const meta: SafeSessionMeta = {
      id: 'session-1',
      title: '测试会话',
      engine: 'codex',
      chatMode: 'work',
      modelId: 'gpt-4',
      permissionMode: 'default',
      planMode: false,
      pinned: false,
      status: 'idle',
      cwd: '/workspace/project',
      workspaceRoots: ['/workspace/project'],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'fs.tree') {
        return { nodes: [{ name: 'src', path: '/workspace/project/src', dir: true }], truncated: false };
      }
      if (method === 'fs.gitStatus') {
        return { status: {}, ignored: [], truncated: false };
      }
      if (method === 'session.changes') {
        return [];
      }
      return {};
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open={true}
          sessionId="session-1"
          meta={meta}
          refreshKey={1}
          onClose={onClose}
        />,
      );
    });

    // 弹层已渲染
    expect(document.body.textContent).toContain('文件');
    expect(document.body.textContent).toContain('变更');

    // 1. 测试点击背景遮罩（overlay）不会触发 onClose（因为 dismissable={false}）
    const overlay = document.querySelector('.fixed.inset-0.z-40') as HTMLDivElement;
    expect(overlay).toBeTruthy();
    await act(async () => {
      overlay.click();
    });
    expect(onClose).not.toHaveBeenCalled();

    // 2. 测试向下滑动手势（onTouchStart / onTouchMove / onTouchEnd）不会触发 onClose
    const card = overlay.querySelector('div') as HTMLDivElement;
    expect(card).toBeTruthy();
    await act(async () => {
      const touchStart = new CustomEvent('touchstart', { bubbles: true });
      Object.defineProperty(touchStart, 'touches', { value: [{ clientY: 100 }] });
      card.dispatchEvent(touchStart);

      const touchMove = new CustomEvent('touchmove', { bubbles: true });
      Object.defineProperty(touchMove, 'touches', { value: [{ clientY: 300 }] });
      card.dispatchEvent(touchMove);

      const touchEnd = new CustomEvent('touchend', { bubbles: true });
      card.dispatchEvent(touchEnd);
    });
    expect(onClose).not.toHaveBeenCalled();

    // 3. 测试点击 X 关闭按钮可以正常关闭
    const closeBtn = document.querySelector('button[aria-label="关闭"]') as HTMLButtonElement;
    expect(closeBtn).toBeTruthy();
    await act(async () => {
      closeBtn.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    host.remove();
  });

  it('无工作目录空状态下同样支持点击 X 按钮关闭', async () => {
    const onClose = vi.fn();
    const meta: SafeSessionMeta = {
      id: 'session-2',
      title: '纯聊天会话',
      engine: 'codex',
      chatMode: 'chat',
      modelId: 'gpt-4',
      permissionMode: 'default',
      planMode: false,
      pinned: false,
      status: 'idle',
      cwd: '',
      workspaceRoots: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open={true}
          sessionId="session-2"
          meta={meta}
          refreshKey={1}
          onClose={onClose}
        />,
      );
    });

    expect(document.body.textContent).toContain('当前会话没有绑定工作目录');

    // 点击 X 按钮关闭
    const closeBtn = document.querySelector('button[aria-label="关闭"]') as HTMLButtonElement;
    expect(closeBtn).toBeTruthy();
    await act(async () => {
      closeBtn.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    host.remove();
  });

  it('传入 initialTab="changes" 时首屏直接展示变更列表 Tab', async () => {
    const onClose = vi.fn();
    const meta: SafeSessionMeta = {
      id: 'session-3',
      title: '测试变更 Tab',
      engine: 'codex',
      chatMode: 'work',
      modelId: 'gpt-4',
      permissionMode: 'default',
      planMode: false,
      pinned: false,
      status: 'idle',
      cwd: '/workspace/project',
      workspaceRoots: ['/workspace/project'],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'session.changesList') {
        return [
          { path: '/workspace/project/src/index.ts', name: 'index.ts', status: 'modified', adds: 5, dels: 1, tracked: true },
        ];
      }
      return {};
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open={true}
          initialTab="changes"
          sessionId="session-3"
          meta={meta}
          refreshKey={1}
          onClose={onClose}
        />,
      );
    });

    // 验证展示了变更列表内容而非文件树
    expect(document.body.textContent).toContain('index.ts');
    expect(document.body.textContent).toContain('+5');
    expect(document.body.textContent).toContain('−1');

    // 验证变更状态标记（M/A/D）持有 leading-none，与 DiffStat 行高同构（11px），消除垂直居中错位
    const statusBadge = Array.from(host.querySelectorAll('span')).find((s) => s.textContent?.trim() === 'M');
    expect(statusBadge).not.toBeUndefined();
    expect(statusBadge?.className).toContain('leading-none');
    expect(statusBadge?.className).toContain('font-mono');
    expect(statusBadge?.className).toContain('text-[11px]');

    await act(async () => root.unmount());
    host.remove();
  });

  it('文件与变更 Tab 按钮持有正确的 rounded-lg 与 padding 样式类名', async () => {
    const onClose = vi.fn();
    const meta: SafeSessionMeta = {
      id: 'session-tab-style',
      title: '测试会话',
      engine: 'codex',
      chatMode: 'work',
      modelId: 'gpt-4',
      permissionMode: 'default',
      planMode: false,
      pinned: false,
      status: 'idle',
      cwd: '/workspace/project',
      workspaceRoots: ['/workspace/project'],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    vi.spyOn(client, 'call').mockImplementation(async () => ({}));

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open={true}
          sessionId="session-tab-style"
          meta={meta}
          refreshKey={1}
          onClose={onClose}
        />,
      );
    });

    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('button'));
    const fileTab = buttons.find((b) => b.textContent?.trim() === '文件');
    const changesTab = buttons.find((b) => b.textContent?.includes('变更'));

    expect(fileTab).not.toBeUndefined();
    expect(fileTab?.className).toContain('rounded-lg');
    expect(fileTab?.className).toContain('px-3');
    expect(fileTab?.className).toContain('py-1');
    expect(fileTab?.className).toContain('text-[12px]');

    expect(changesTab).not.toBeUndefined();
    expect(changesTab?.className).toContain('rounded-lg');
    expect(changesTab?.className).toContain('px-3');
    expect(changesTab?.className).toContain('py-1');
    expect(changesTab?.className).toContain('text-[12px]');

    await act(async () => root.unmount());
    host.remove();
  });
});
