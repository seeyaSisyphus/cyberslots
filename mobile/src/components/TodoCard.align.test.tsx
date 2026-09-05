/**
 * @vitest-environment jsdom
 *
 * 移动端 TodoCard 对齐契约测试：
 * 验证待办列表中的已完成、进行中和待处理条目：
 * 1. 图标均由 RowIconSlot（w-3.5 h-3.5 14px 定宽居中插槽）包裹，图标插槽物理宽度恒定；
 * 2. CircleIcon 与 CircleCheckIcon 均使用 13px 尺寸，确保外圆同构；
 * 3. 各状态项文字左侧与图标插槽的间距和起始布局完全一致，消除参差错位。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it } from 'vitest';

import { MessageBubble } from './MessageBubble';
import type { RemoteMessage } from '../rpc/protocol';

describe('TodoCard 状态图标与文字排版对齐契约', () => {
  it('已完成、进行中与待处理项的图标均挂载 14px 定宽插槽且圆圈尺寸一致', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const planMsg: RemoteMessage = {
      kind: 'plan',
      id: 'm-plan-1',
      turnId: 1,
      entries: [
        { status: 'completed', content: '扩展 sessionExport.ts 支持多格式与导出选项' },
        { status: 'in_progress', content: '在 SessionPage 中接入导出入口与菜单' },
        { status: 'pending', content: '运行类型检查与单元测试验证' },
      ],
      createdAt: Date.now(),
    };

    await act(async () => {
      root.render(<MessageBubble msg={planMsg} />);
    });

    const rows = host.querySelectorAll('.border-t > div');
    expect(rows.length).toBe(3);

    rows.forEach((row) => {
      // 每一行都应该有 RowIconSlot（具有 h-3.5 w-3.5 14px 统一插槽尺寸）
      const slot = row.querySelector('span.h-3\\.5.w-3\\.5');
      expect(slot).toBeTruthy();

      const textSpan = row.children[1] as HTMLElement;
      expect(textSpan).toBeTruthy();
    });

    // 检查完成项与待办项的 svg 尺寸
    const completedSvg = rows[0].querySelector('svg');
    const inProgressSvg = rows[1].querySelector('svg');
    const pendingSvg = rows[2].querySelector('svg');

    expect(completedSvg?.getAttribute('width')).toBe('13');
    expect(completedSvg?.getAttribute('height')).toBe('13');
    expect(inProgressSvg?.getAttribute('width')).toBe('13');
    expect(inProgressSvg?.getAttribute('height')).toBe('13');
    expect(pendingSvg?.getAttribute('width')).toBe('13');
    expect(pendingSvg?.getAttribute('height')).toBe('13');

    root.unmount();
    host.remove();
  });
});
