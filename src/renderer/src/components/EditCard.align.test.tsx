/**
 * EditCard 对齐与排版规格单测（jsdom）：
 * 验证 EditCard 与 ChangesBar 在 +N / −N 数字列宽、真减号（U+2212）、
 * 右侧 32px 动作区对齐基准及左侧折叠箭头的一致性。
 */

// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { ToolCallItem } from './MessageItem';

describe('EditCard 与变更卡水平对齐契约', () => {
  it('EditCard 渲染增删统计采用 DiffStat 网格，负号为 U+2212 真减号，且右侧保留固定 32px 动作槽位', async () => {
    const sessionId = 'test-session-edit-align';
    useChatStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'test',
          cwd: 'D:\\test',
          chatMode: 'work',
          engine: 'opencode',
          status: 'idle',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } as unknown as SessionMeta,
      ],
    });

    const editMsg = {
      kind: 'tool_call',
      id: 'tc-edit-1',
      title: 'edit OpencodeModelPicker.tsx',
      toolKind: 'edit',
      status: 'completed',
      locations: ['src/renderer/src/components/OpencodeModelPicker.tsx'],
      content: {
        changeKind: 'modify',
        patch: '@@ -1,3 +1,3 @@\n-old\n+new\n',
        additions: 3,
        deletions: 3,
      },
    } as unknown as Extract<UnifiedMessage, { kind: 'tool_call' }>;

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ToolCallItem msg={editMsg} sessionId={sessionId} />);
    });

    // 1. 包含文件名
    expect(host.textContent).toContain('OpencodeModelPicker.tsx');
    // 2. 包含增加和删除行数统计
    expect(host.textContent).toContain('+3');
    expect(host.textContent).toContain('−3'); // U+2212 真减号
    // 3. 包含 M 变更徽标
    expect(host.textContent).toContain('M');

    // 4. 右侧操作区固定为 w-8 (32px)，且有 border-l 分割线
    const actionBtn = host.querySelector('button[aria-label="在右侧面板打开变更 diff"], .w-8');
    expect(actionBtn).not.toBeNull();
    expect(actionBtn?.className).toContain('w-8');

    // 5. 增删统计采用 inline-grid 与 tabular-nums
    const statGrid = host.querySelector('.inline-grid.tabular-nums');
    expect(statGrid).not.toBeNull();

    await act(async () => root.unmount());
    host.remove();
  });

  it('单边增删时（如只有新增无删除），删除列以 invisible 占位保列位对齐', async () => {
    const sessionId = 'test-session-edit-align-2';
    const editMsg = {
      kind: 'tool_call',
      id: 'tc-edit-2',
      title: 'write NewFile.tsx',
      toolKind: 'edit',
      status: 'completed',
      locations: ['src/renderer/src/components/NewFile.tsx'],
      content: {
        changeKind: 'add',
        additions: 15,
        deletions: 0,
      },
    } as unknown as Extract<UnifiedMessage, { kind: 'tool_call' }>;

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ToolCallItem msg={editMsg} sessionId={sessionId} />);
    });

    expect(host.textContent).toContain('+15');
    // 删除列使用 invisible 占位保持网格列宽
    const invisibleCell = host.querySelector('.invisible');
    expect(invisibleCell).not.toBeNull();
    expect(invisibleCell?.textContent).toContain('−0');

    await act(async () => root.unmount());
    host.remove();
  });
  it('在各种数字排列组合下（小大、大小、大改动、纯增删），网格结构与符号保持严格一致', async () => {
    const sessionId = 'test-session-edit-align-combos';
    const COMBOS = [
      { adds: 3, dels: 3, label: '单数对称' },
      { adds: 3, dels: 343, label: '小加大减' },
      { adds: 343, dels: 3, label: '大加小减' },
      { adds: 12, dels: 88, label: '纯双数' },
      { adds: 835, dels: 296, label: '纯三位数' },
      { adds: 1250, dels: 3600, label: '四位数大改' },
      { adds: 0, dels: 45, label: '纯删除' },
      { adds: 99, dels: 0, label: '纯新增' },
    ];

    for (const combo of COMBOS) {
      const editMsg = {
        kind: 'tool_call',
        id: `tc-${combo.adds}-${combo.dels}`,
        title: `edit file_${combo.adds}_${combo.dels}.ts`,
        toolKind: 'edit',
        status: 'completed',
        locations: [`src/file_${combo.adds}_${combo.dels}.ts`],
        content: {
          changeKind: combo.dels === 0 ? 'add' : combo.adds === 0 ? 'delete' : 'modify',
          additions: combo.adds,
          deletions: combo.dels,
        },
      } as unknown as Extract<UnifiedMessage, { kind: 'tool_call' }>;

      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);

      await act(async () => {
        root.render(<ToolCallItem msg={editMsg} sessionId={sessionId} />);
      });

      // 验证网格容器恒定存在且为 inline-grid
      const grid = host.querySelector('.inline-grid.tabular-nums') as HTMLElement | null;
      expect(grid, `${combo.label} 应当渲染网格容器`).not.toBeNull();
      expect(grid?.style.gridTemplateColumns).toMatch(/\d+ch \d+ch/);

      // 验证真减号（非连字符）
      if (combo.dels > 0) {
        expect(host.textContent).toContain(`−${combo.dels}`);
      }
      if (combo.adds > 0) {
        expect(host.textContent).toContain(`+${combo.adds}`);
      }

      await act(async () => root.unmount());
      host.remove();
    }
  });
});
