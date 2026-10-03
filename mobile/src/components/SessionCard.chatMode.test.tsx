/**
 * @vitest-environment jsdom
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { SessionCard } from './SessionCard';
import type { SessionSummary } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

describe('SessionCard 普通对话与项目会话元数据行展示', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useRemoteStore.setState({
      activeSwipeId: null,
      runtimeBySession: {},
    });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    host.remove();
  });

  it('普通 chat 会话（chatMode="chat"）：显示 "chat"，不暴露自动生成的 scratch UUID 目录名', async () => {
    const chatSession: SessionSummary = {
      id: 's-chat-1',
      title: '赤坎古镇家庭出游规划',
      engine: 'codex',
      status: 'idle',
      cwd: 'C:\\Users\\user\\AppData\\Roaming\\CyberSlots\\scratch\\abda2dbb-388f-420d-a30d-0a6032375653',
      updatedAt: Date.now() - 60000,
      chatMode: 'chat',
      modelId: 'default',
      permissionMode: 'auto',
      planMode: false,
      pinned: false,
    };

    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<SessionCard session={chatSession} onOpen={() => {}} />);
    });

    // 应该包含 "chat" 文本
    expect(host.textContent).toContain('chat');
    // 绝不包含 scratch UUID 目录名
    expect(host.textContent).not.toContain('abda2dbb-388f-420d-a30d-0a6032375653');
  });

  it('项目会话（chatMode="work"）：显示实际项目名与工作区目录', async () => {
    const workSession: SessionSummary = {
      id: 's-work-1',
      title: '重构侧边栏组件',
      engine: 'kimi',
      status: 'idle',
      cwd: 'D:\\ai-agent\\cyberslots',
      updatedAt: Date.now() - 60000,
      chatMode: 'work',
      modelId: 'default',
      permissionMode: 'auto',
      planMode: false,
      pinned: false,
    };

    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<SessionCard session={workSession} onOpen={() => {}} />);
    });

    // 应该包含项目名 "cyberslots"
    expect(host.textContent).toContain('cyberslots');
  });
});
