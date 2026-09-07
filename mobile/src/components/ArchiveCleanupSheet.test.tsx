// @vitest-environment jsdom
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

import { ArchiveCleanupSheet } from './ArchiveCleanupSheet';
import { useI18nStore } from '../i18n';
import type { SessionSummary } from '../rpc/protocol';

describe('ArchiveCleanupSheet 移动端清理归档抽屉', () => {
  let container: HTMLDivElement;
  const now = Date.now();

  const makeSession = (overrides: Partial<SessionSummary>): SessionSummary => ({
    id: 's-test',
    title: '测试会话',
    engine: 'codex',
    updatedAt: now,
    status: 'idle',
    cwd: '/test/cyberslots',
    chatMode: 'chat',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    ...overrides,
  });

  const mockSessions: SessionSummary[] = [
    makeSession({
      id: 's-old-1',
      title: '60天前的老会话',
      engine: 'codex',
      updatedAt: now - 60 * 86_400_000,
    }),
    makeSession({
      id: 's-old-2',
      title: '40天前的老会话',
      engine: 'kimi',
      updatedAt: now - 40 * 86_400_000,
    }),
    makeSession({
      id: 's-new-1',
      title: '3天前的新会话',
      engine: 'opencode',
      updatedAt: now - 3 * 86_400_000,
    }),
  ];

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    document.body.removeChild(container);
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('正确渲染按天清理选项、匹配计数，并响应预设切换', async () => {
    const onDaysChange = vi.fn();
    const onPreview = vi.fn();
    const onRunCleanup = vi.fn();
    const onClearAll = vi.fn();

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <ArchiveCleanupSheet
          open={true}
          onClose={vi.fn()}
          sessions={mockSessions}
          days={30}
          onDaysChange={onDaysChange}
          onPreview={onPreview}
          onRunCleanup={onRunCleanup}
          onClearAll={onClearAll}
        />,
      );
    });

    // 标题与文案
    expect(document.body.textContent).toContain('按天清理');
    // 30 天前应该匹配到 2 个（60 天和 40 天的）
    expect(document.body.textContent).toContain('2 个会话符合条件');

    // 检查预设按钮
    const day7Btn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('7'),
    );
    expect(day7Btn).toBeDefined();

    await act(async () => {
      day7Btn!.click();
    });
    expect(onDaysChange).toHaveBeenCalledWith(7);

    // 检查预览按钮与清理按钮
    const previewBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('预览这 2 个会话'),
    );
    expect(previewBtn).toBeDefined();

    await act(async () => {
      previewBtn!.click();
    });
    expect(onPreview).toHaveBeenCalledTimes(1);

    const cleanupBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('立即清理这 2 个会话'),
    );
    expect(cleanupBtn).toBeDefined();

    await act(async () => {
      cleanupBtn!.click();
    });
    expect(onRunCleanup).toHaveBeenCalledTimes(1);

    // 检查清空全部按钮
    const clearAllBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('清空全部'),
    );
    expect(clearAllBtn).toBeDefined();

    await act(async () => {
      clearAllBtn!.click();
    });
    expect(onClearAll).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
  });
});
