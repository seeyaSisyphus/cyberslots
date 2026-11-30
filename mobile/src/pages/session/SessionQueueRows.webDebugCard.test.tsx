// @vitest-environment jsdom
/**
 * 移动端队列行与折叠摘要对 webDebugCard 的渲染与快照保真回归测试。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { WebDebugCard } from '@shared/types';
import { QueueRailPill } from '../../components/QueueRailPill';
import { buildQueuedSnapshotList, type QueuedMessage } from '../../store/remoteStoreEvents';
import { formatMobileQueueRowLabel } from './SessionQueueRows';

const roots: Root[] = [];

afterEach(async () => {
  for (const r of roots.splice(0)) {
    await act(async () => {
      r.unmount();
    });
  }
  document.body.innerHTML = '';
});

describe('移动端队列 webDebugCard 投影与展示', () => {
  it('buildQueuedSnapshotList 完整保留桌面下发的 webDebugCard', () => {
    const card: WebDebugCard = { kind: 'network', url: 'https://demo-app.example.com', n: 22, prompt: '查接口' };
    const list = buildQueuedSnapshotList([], [{ id: 'q1', text: '[raw network report]', webDebugCard: card }]);
    expect(list).toHaveLength(1);
    expect(list[0]!.webDebugCard).toEqual(card);
  });

  it('QueueRailPill 折叠态与展开态均渲染 webDebugCard 摘要而非原始报告正文', async () => {
    const card: WebDebugCard = { kind: 'network', url: 'https://demo-app.example.com', n: 22, prompt: '查接口' };
    const item: QueuedMessage = {
      id: 'q1',
      text: 'RAW_NETWORK_DUMP_SHOULD_NOT_APPEAR',
      createdAt: 1,
      webDebugCard: card,
      synced: true,
    };

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    const baseProps = {
      leaving: false,
      queueBump: 0,
      onToggleExpand: vi.fn(),
      shownQueue: [item],
      displayQueue: [item],
      leavingIds: new Set<string>(),
      curQueueIds: new Set(['q1']),
      dispatchedIdsRef: { current: new Set<string>() },
      steeringId: null,
      cancellingId: null,
      steerCancelCapable: false,
      dragIndex: null,
      dragDy: 0,
      rowRefs: { current: [] },
      onGripTouchStart: vi.fn(),
      onQueueTouchMove: vi.fn(),
      onQueueTouchEnd: vi.fn(),
      onQueueTouchCancel: vi.fn(),
      onCancelQueuedItem: vi.fn(),
      onSteerQueuedItem: vi.fn(),
      onEditQueuedItem: vi.fn(),
      onDeleteQueuedItem: vi.fn(),
    };

    // 折叠态摘要（jsdom 默认语言为 en）
    await act(async () => {
      root.render(<QueueRailPill {...baseProps} queueExpanded={false} />);
    });
    expect(host.textContent).toContain('Network · 22 item(s) · 查接口');
    expect(host.textContent).not.toContain('RAW_NETWORK_DUMP_SHOULD_NOT_APPEAR');

    // 展开态行内：4 类调试卡摘要均正确展示，调试卡隐藏编辑钮、普通排队项保留编辑钮
    const items: QueuedMessage[] = [
      item,
      { id: 'q-con', text: 'RAW_CON', createdAt: 2, webDebugCard: { kind: 'console', url: 'https://a.test', n: 3 }, synced: true },
      { id: 'q-sto', text: 'RAW_STO', createdAt: 3, webDebugCard: { kind: 'storage', url: 'https://a.test', n: 4 }, synced: true },
      { id: 'q-mix', text: 'RAW_MIX', createdAt: 4, webDebugCard: { kind: 'mixed', url: 'https://a.test', n: 6, prompt: '混合' }, synced: true },
      { id: 'q-plain', text: 'normal prompt', createdAt: 5, synced: true },
    ];
    await act(async () => {
      root.render(<QueueRailPill {...baseProps} shownQueue={items} displayQueue={items} curQueueIds={new Set(items.map((x) => x.id))} queueExpanded={true} />);
    });
    expect(host.textContent).toContain('Network · 22 item(s) · 查接口');
    expect(host.textContent).toContain('Console · 3 item(s)');
    expect(host.textContent).toContain('Storage · 4 item(s)');
    expect(host.textContent).toContain('Console+Network · 6 item(s) · 混合');
    expect(host.textContent).not.toContain('RAW_NETWORK_DUMP_SHOULD_NOT_APPEAR');
    expect(host.textContent).not.toContain('RAW_CON');
    expect(host.querySelectorAll('button[aria-label="Edit"]')).toHaveLength(1);

    // 纯函数锚点（中英文同源）
    expect(
      formatMobileQueueRowLabel(item, (k, p) =>
        k === 'dbgNetwork' ? '网络' : k === 'dbgMagicTitle' ? `${p?.kind} · ${p?.n} 条` : k,
      ),
    ).toBe('网络 · 22 条 · 查接口');
  });
});
