// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AppSettings, SessionMeta, WorkspaceInfo } from '@shared/types';
import { useChatStore, type SessionUiState } from '../../store/chatStore';
import SessionCard from './SessionCard';

const roots: Root[] = [];
const initialState = useChatStore.getState();

const mockMeta = (overrides: Partial<SessionMeta> = {}): SessionMeta => ({
  id: 's-origin-1',
  engine: 'kimi',
  title: '测试会话',
  createdAt: 1000,
  updatedAt: 2000,
  status: 'running',
  cwd: 'D:\\ai-agent\\cyberslots',
  chatMode: 'work',
  modelId: 'kimi-k1.5',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  ...overrides,
});

async function mountCard(meta: SessionMeta): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    useChatStore.setState({
      ui: { [meta.id]: { hydrated: true, messages: [] } as unknown as SessionUiState },
    });
    root.render(<SessionCard meta={meta} column="running" selected={false} hydrate={false} />);
  });
  return container;
}

describe('SessionCard 归属行 (origin) 几何定位与 Tip 内容分流', () => {
  beforeEach(() => {
    useChatStore.setState(initialState, true);
  });

  afterEach(() => {
    while (roots.length > 0) {
      roots.pop()?.unmount();
    }
    document.body.innerHTML = '';
  });

  it('普通项目会话：Tip 包裹 w-fit 触发区域，杜绝全宽 div 算错中心点', async () => {
    const container = await mountCard(mockMeta({ cwd: 'D:\\ai-agent\\cyberslots' }));

    // 归属行容器存在且仅包裹 w-fit 的文字与图标
    const trigger = container.querySelector('div.w-fit');
    expect(trigger).not.toBeNull();
    expect(trigger?.className).toContain('items-baseline');
    expect(trigger?.textContent).toContain('cyberslots');
  });

  it('多项目工作区会话：hover 时 Tip 承载 WorkspaceFoldersTip 结构化展开各个项目', async () => {
    const ws: WorkspaceInfo = {
      id: 'ws-1',
      name: 'CyberSlots Monorepo',
      folders: ['D:\\ai-agent\\monorepo\\frontend', 'D:\\ai-agent\\monorepo\\backend', 'D:\\ai-agent\\monorepo\\docs'],
      createdAt: 1000,
    };
    const currentSettings = useChatStore.getState().settings;
    useChatStore.setState({
      settings: {
        ...currentSettings,
        workspaces: [ws],
      } as unknown as AppSettings,
    });

    const container = await mountCard(
      mockMeta({
        workspaceId: 'ws-1',
        cwd: 'D:\\ai-agent\\monorepo\\frontend',
      }),
    );
    const trigger = container.querySelector('div.w-fit');
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain('CyberSlots Monorepo');
    // 触发 hover (React onPointerEnter 由 pointerover 冒泡合成)
    await act(async () => {
      trigger!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
      trigger!.dispatchEvent(new Event('pointerenter', { bubbles: true }));
    });

    // 等待 Tip 延迟
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 450);
      await promise;
    });

    // 检查 portal 到 body 上的 WorkspaceFoldersTip 展开内容
    expect(document.body.textContent).toContain('frontend');
    expect(document.body.textContent).toContain('backend');
    expect(document.body.textContent).toContain('docs');
    expect(document.body.textContent).toContain('D:\\ai-agent\\monorepo\\frontend');
    expect(document.body.textContent).toContain('默认');
  });
});
