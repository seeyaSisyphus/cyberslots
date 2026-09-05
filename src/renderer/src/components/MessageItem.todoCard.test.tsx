/**
 * @vitest-environment jsdom
 *
 * 桌面端 TodoCard 状态图标与文字对齐契约单测：
 * 验证桌面端内联待办卡片中的已完成、进行中和待处理条目：
 * 1. 均由 RowIconSlot 包裹（h-3.5 w-3.5 定宽定高插槽）；
 * 2. Circle 与 CircleCheck 均采用 13px 尺寸；
 * 3. 确保跨状态切换时，图标中心与文字左侧水平对齐位置恒定一致。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it } from 'vitest';

import MessageItem from './MessageItem';
import type { UnifiedMessage } from '../../../../src/shared/types';

describe('桌面端 TodoCard 排版与图标插槽对齐', () => {
  it('所有状态条目均挂载 RowIconSlot 且圆圈尺寸统一为 13px', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const planMsg: UnifiedMessage = {
      id: 'm-plan-desktop',
      turnId: 1,
      kind: 'plan',
      entries: [
        { status: 'completed', content: '扩展 sessionExport.ts 支持多格式与导出选项' },
        { status: 'in_progress', content: '在 SessionPage 中接入导出入口与菜单' },
        { status: 'pending', content: '运行类型检查与单元测试验证' },
      ],
      createdAt: Date.now(),
    };

    await act(async () => {
      root.render(
        <MessageItem
          msg={planMsg}
          sessionId="test-session"
        />,
      );
    });

    const rows = host.querySelectorAll('.border-t > div');
    expect(rows.length).toBe(3);

    rows.forEach((row) => {
      // 每一行都必须有 RowIconSlot（h-3.5 w-3.5 插槽）
      const slot = row.querySelector('span.h-3\\.5.w-3\\.5');
      expect(slot).toBeTruthy();
    });

    // 检查图标尺寸
    const completedSvg = rows[0]?.querySelector('svg');
    const inProgressSvg = rows[1]?.querySelector('svg');
    const pendingSvg = rows[2]?.querySelector('svg');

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
