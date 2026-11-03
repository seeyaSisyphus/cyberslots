/**
 * EditCard 对齐与排版规格单测（jsdom）：
 * 验证 EditCard 与 ChangesBar 在 +N / −N 数字列宽、真减号（U+2212）
 * 及左侧折叠箭头的一致性（已按用户裁决移除右侧变更面板独立按钮）。
 */

// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import type { SessionChangeEntry } from '@shared/ipc';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { spacePx } from '../test-utils/spacing';
import { ToolCallItem } from './MessageItem';
import ChangesBar from './ChangesBar';
import { TopRails } from './Composer';

describe('EditCard 与变更卡水平对齐契约', () => {
  it('EditCard 渲染增删统计采用 DiffStat 网格，负号为 U+2212 真减号，且不再渲染右侧变更面板独立按钮', async () => {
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

    // 4. 右侧不再渲染在变更面板中打开按钮与 32px 动作槽位，采用 px-3 纯净整卡交互
    const actionBtn = host.querySelector('button[aria-label="在右侧面板打开变更 diff"], .w-8');
    expect(actionBtn).toBeNull();
    // 5. 增删统计采用 inline-grid 与 tabular-nums
    const statGrid = host.querySelector('.inline-grid.tabular-nums');
    expect(statGrid).not.toBeNull();

    await act(async () => root.unmount());
    host.remove();
  });

  it('无独立展开折叠按钮：卡面不渲染折叠箭头/按钮，点击卡头任意位置即展开卡内 diff（整卡即开关）', async () => {
    const sessionId = 'test-session-edit-wholecard-toggle';
    const editMsg = {
      kind: 'tool_call',
      id: 'tc-edit-toggle',
      title: 'edit MessageStream.vue',
      toolKind: 'edit',
      status: 'completed',
      locations: ['D:\\projects\\demo-web\\src\\components\\chat\\components\\MessageStream.vue'],
      content: {
        changeKind: 'modify',
        patch: '@@ -1,2 +1,2 @@\n-oldLine\n+newLine\n',
        additions: 1,
        deletions: 1,
      },
    } as unknown as Extract<UnifiedMessage, { kind: 'tool_call' }>;

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ToolCallItem msg={editMsg} sessionId={sessionId} />);
    });

    // 1. 折叠态卡面（含整卡卡头按钮）不渲染任何 Chevron 展开折叠箭头/按钮
    expect(host.querySelector('svg.lucide-chevron-right')).toBeNull();
    expect(host.querySelector('svg.lucide-chevron-down')).toBeNull();
    expect(host.querySelector('.rotate-90')).toBeNull();

    // 2. 初始折叠：卡内 patch 内容未挂载
    expect(host.textContent).not.toContain('+newLine');

    // 3. 整卡即开关：点击卡头任意位置展开卡内 diff
    const header = host.querySelector('button') as HTMLButtonElement | null;
    expect(header).not.toBeNull();
    await act(async () => {
      header!.click();
    });
    expect(host.textContent).toContain('+newLine');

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

  it('ChangesBar 保持 pr-8 槽位守卫，保证与 PlanWidget 等 TopRails 各类行条右侧文字边缘与关闭按钮绝对对齐贯通', async () => {
    const sessionId = 'test-session-changesbar-align';
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const entries: SessionChangeEntry[] = [
      { path: 'src/a.ts', name: 'a.ts', adds: 4, dels: 1, status: 'modified', sessions: 1 },
    ];
    await act(async () => {
      root.render(<ChangesBar sessionId={sessionId} entries={entries} />);
    });

    // 表头容器保持 pr-8，为绝对定位 X 预留槽位，与 PlanWidget 等各 rail 右侧文字边缘绝对贯通
    const headerDiv = host.querySelector('.relative.flex.items-center');
    expect(headerDiv).not.toBeNull();
    expect(headerDiv?.className).toContain('pr-8');

    // 关闭按钮锚定在 absolute right-1，与 PlanWidget 关闭按钮同轴重合
    const dismissBtn = host.querySelector('button[aria-label]');
    expect(dismissBtn).not.toBeNull();
    expect(dismissBtn?.className).toContain('absolute');
    expect(dismissBtn?.className).toContain('right-1');

    await act(async () => root.unmount());
    host.remove();
  });

  it('TopRails 外层容器采用 mx-4，与内容区 max-w-3xl px-4（736px）保持绝对同宽同轴对齐', async () => {
    const sessionId = 'test-session-toprails-width';
    window.cyberslots = {
      ...window.cyberslots,
      sessionChangesList: vi.fn().mockResolvedValue([]),
      worktreeMergePrecheck: vi.fn().mockResolvedValue({ entries: [] }),
    };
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
      queues: {
        [sessionId]: [{ id: 'q1', text: 'queued item' }],
      },
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <TopRails
          sessionId={sessionId}
          onEditGoal={() => {}}
          onEditItem={() => {}}
          onViewSelection={() => {}}
        />,
      );
    });

    const railsContainer = host.querySelector('.rounded-t-xl');
    expect(railsContainer).not.toBeNull();
    // 必须为 mx-4（左右各内缩 16px），与 768px 容器计算后完美等于内容区 736px 视觉切点
    expect(railsContainer?.className).toContain('mx-4');
    expect(railsContainer?.className).not.toContain('mx-[18px]');
    expect(railsContainer?.className).not.toContain('mx-6');

    await act(async () => root.unmount());
    host.remove();
  });

  it('ChangesBar 展开清单左缘与标题首字同列（契约 256：禁止裸继承 pl-3 向左探出）', async () => {
    const sessionId = 'test-session-changesbar-left-axis';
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
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <ChangesBar
          sessionId={sessionId}
          entries={[{ path: 'src/a.ts', name: 'a.ts', adds: 4, dels: 1, status: 'modified', sessions: 1 }]}
        />,
      );
    });

    const headerButton = host.querySelector('.relative button') as HTMLButtonElement | null;
    expect(headerButton).not.toBeNull();
    const chevron = headerButton!.querySelector('svg');
    expect(chevron).not.toBeNull();
    // 标题首字左缘 = 主行 pl（RAIL_HEADER_ROW 统一承担）+ 折叠箭头宽度 + 图标/文字间距。
    const headerRow = headerButton!.parentElement!;
    const titleInset = spacePx(headerRow.className, 'pl')
      + Number(chevron!.getAttribute('width'))
      + spacePx(headerButton!.className, 'gap');

    const list = host.querySelector('ul') as HTMLUListElement | null;
    const row = host.querySelector('li') as HTMLLIElement | null;
    expect(list).not.toBeNull();
    expect(row).not.toBeNull();
    // 清单行正文左缘 = 列表容器 pl + 行首占位（行不得裸继承容器内边距，否则会向左探出 20px）。
    const rowInset = spacePx(list!.className, 'pl') + spacePx(row!.className, 'pl');

    expect(rowInset).toBe(titleInset);
    expect(rowInset).toBe(32);

    await act(async () => root.unmount());
    host.remove();
  });
});
