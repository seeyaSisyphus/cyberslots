/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { toolLabel, type ToolGroupItemOf } from '@shared/turnFold';
import type { RemoteMessage } from '../rpc/protocol';

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;
type ToolGroupItem = ToolGroupItemOf<RemoteMessage>;
import { ActivityGroup } from './ActivityGroup';
import { ToolStandalone, ToolLine } from './TurnParts';
describe('TurnParts edit 工具渲染与长路径处理', () => {
  it('toolLabel 针对长物理路径能安全提取纯文件名与动词', () => {
    const editMsg: ToolCallMsg = {
      kind: 'tool_call',
      id: 'tc1',
      turnId: 1,
      title: 'edit D:/ai-agent/cyberslots/src/main/remote/remoteService.ts',
      toolKind: 'edit',
      toolName: 'edit',
      status: 'completed',
      createdAt: 1000,
      locations: ['D:/ai-agent/cyberslots/src/main/remote/remoteService.ts'],
    };
    const label = toolLabel(editMsg);
    expect(label.verb).toBe('Edited');
    expect(label.object).toBe('remoteService.ts');
  });

  it('ToolStandalone 在 toolKind === "edit" 时渲染 EditCard 卡片并展示纯文件名与增删统计', async () => {
    const editMsg: ToolCallMsg = {
      kind: 'tool_call',
      id: 'tc2',
      turnId: 1,
      title: 'edit D:/ai-agent/cyberslots/mobile/src/rpc/protocol.ts',
      toolKind: 'edit',
      toolName: 'edit',
      status: 'completed',
      createdAt: 1000,
      locations: ['D:/ai-agent/cyberslots/mobile/src/rpc/protocol.ts'],
      changeKind: 'modify',
      additions: 12,
      deletions: 3,
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ToolStandalone msg={editMsg} />);
    });

    // 应当显示文件名 protocol.ts 而不是整段长路径
    expect(host.textContent).toContain('protocol.ts');
    expect(host.textContent).not.toContain('D:/ai-agent');
    // 应当显示 +12 和 −3 统计以及 M 徽章
    expect(host.textContent).toContain('+12');
    expect(host.textContent).toContain('−3');
    expect(host.textContent).toContain('M');

    // M 字母并入右侧统计网格：作为 +12/−3 的前置 1ch 列（三槽同一网格），
    // 不再是文件名的兄弟节点 —— 字母位置不随文件名长度漂移，跨卡纵向对齐。
    const grid = host.querySelector('.inline-grid.tabular-nums') as HTMLElement;
    const cells = Array.from(grid.children) as HTMLElement[];
    expect(cells.length).toBe(3);
    expect(cells[0]!.textContent).toBe('M');
    expect(cells[0]!.className).toContain('text-center');
    expect(grid.style.gridTemplateColumns).toMatch(/^1ch \d+ch \d+ch$/);
    const nameSpan = Array.from(host.querySelectorAll('span')).find((s) => s.textContent === 'protocol.ts');
    expect(nameSpan).toBeDefined();
    expect(nameSpan!.nextElementSibling?.className).toContain('flex-1');
    // 统计网格就是卡头行的最后一个元素（贴右侧内边距），字母随之落到行尾统计簇。
    expect(host.querySelector('button')!.lastElementChild).toBe(grid);

    await act(async () => root.unmount());
    host.remove();
  });

  it('引擎未上报 changeKind 时，统计簇仍保留 1ch 字母槽位（invisible + aria-hidden）保三槽列位对齐', async () => {
    const noKindMsg: ToolCallMsg = {
      kind: 'tool_call',
      id: 'tc2b',
      turnId: 1,
      title: 'edit D:/ai-agent/cyberslots/mobile/src/rpc/legacy.ts',
      toolKind: 'edit',
      toolName: 'edit',
      status: 'completed',
      createdAt: 1000,
      locations: ['D:/ai-agent/cyberslots/mobile/src/rpc/legacy.ts'],
      additions: 5,
      deletions: 1,
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ToolStandalone msg={noKindMsg} />);
    });

    const grid = host.querySelector('.inline-grid.tabular-nums') as HTMLElement;
    const slot = grid.firstElementChild as HTMLElement;
    // 槽位仍在 DOM 中占位（不因未上报而塌陷），与有字母的卡保持同一列宽。
    expect(grid.children.length).toBe(3);
    expect(grid.style.gridTemplateColumns).toMatch(/^1ch \d+ch \d+ch$/);
    expect(slot.className).toContain('invisible');
    expect(slot.getAttribute('aria-hidden')).toBe('true');
    expect(grid.textContent).toContain('+5');

    await act(async () => root.unmount());
    host.remove();
  });

  it('ToolStandalone 在 toolKind === "edit" 处于进行态时显示 Generating 流光动词', async () => {
    const activeMsg: ToolCallMsg = {
      kind: 'tool_call',
      id: 'tc3',
      turnId: 1,
      title: 'edit D:/ai-agent/cyberslots/src/index.ts',
      toolKind: 'edit',
      status: 'in_progress',
      createdAt: 1000,
      locations: ['D:/ai-agent/cyberslots/src/index.ts'],
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ToolStandalone msg={activeMsg} />);
    });

    expect(host.textContent).toContain('index.ts');
    expect(host.textContent).toContain('Generating');
    expect(host.textContent).not.toContain('Generating…');
    // 进行态渲染 12px BrandSpinner，且移除生硬重叠的 card-sweep 底部扫描线，fill 恒为主体色 var(--accent)
    const spinner = host.querySelector('svg[aria-label="loading"]');
    expect(spinner).not.toBeNull();
    expect(spinner?.getAttribute('fill')).toBe('var(--accent)');
    expect(host.querySelector('.card-sweep')).toBeNull();
    const cardOuter = host.firstElementChild as HTMLElement;
    expect(cardOuter.className).toContain('border-accent/25');
    await act(async () => root.unmount());
    host.remove();
  });

  it('Kimi delta 占位帧首屏即 Generating 编辑卡，started 与 result 原地补全', async () => {
    const deltaMsg: ToolCallMsg = {
      kind: 'tool_call',
      id: 'tc-kimi-edit',
      turnId: 1,
      title: 'Edit',
      toolKind: 'other',
      toolName: 'Edit',
      status: 'in_progress',
      createdAt: 1000,
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ToolStandalone msg={deltaMsg} />);
    });
    expect(host.textContent).toContain('Edit');
    expect(host.textContent).toContain('Generating');
    expect(host.textContent).not.toContain('Generating…');
    expect(host.textContent).not.toContain('Edited');
    expect(host.firstElementChild?.className).toContain('border-accent/25');

    const startedMsg: ToolCallMsg = {
      ...deltaMsg,
      title: 'edit /tmp/capability.anchors.test.ts',
      toolKind: 'edit',
      locations: ['/tmp/capability.anchors.test.ts'],
      diff: { path: '/tmp/capability.anchors.test.ts', oldText: 'a', newText: 'b' },
      additions: 1,
      deletions: 1,
    };
    await act(async () => {
      root.render(<ToolStandalone msg={startedMsg} />);
    });
    expect(host.textContent).toContain('capability.anchors.test.ts');
    expect(host.textContent).toContain('Generating');
    expect(host.textContent).not.toContain('Generating…');
    expect(host.textContent).not.toContain('Edited');

    await act(async () => {
      root.render(<ToolStandalone msg={{ ...startedMsg, status: 'completed' }} />);
    });
    expect(host.textContent).toContain('capability.anchors.test.ts');
    expect(host.textContent).toContain('+1');
    expect(host.textContent).toContain('−1');
    expect(host.textContent).not.toContain('Generating');

    await act(async () => root.unmount());
    host.remove();
  });

  it('EditCard 无独立展开折叠按钮：卡头不渲染折叠箭头，点击卡面即展开卡内 diff（整卡即开关）', async () => {
    const toggleMsg: ToolCallMsg = {
      kind: 'tool_call',
      id: 'tc3-toggle',
      turnId: 1,
      title: 'edit D:/projects/demo-web/src/components/chat/components/MessageStream.vue',
      toolKind: 'edit',
      toolName: 'edit',
      status: 'completed',
      createdAt: 1000,
      locations: ['D:/projects/demo-web/src/components/chat/components/MessageStream.vue'],
      patch: '@@ -1,2 +1,2 @@\n-oldLine\n+newLine\n',
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ToolStandalone msg={toggleMsg} />);
    });

    // 1. 卡头不渲染折叠箭头（chevR / chevD 的 path）
    expect(host.querySelector('path[d="m9 6 6 6-6 6"]')).toBeNull();
    expect(host.querySelector('path[d="m6 9 6 6 6-6"]')).toBeNull();
    // 2. 初始折叠：卡内 patch 内容未挂载
    expect(host.textContent).not.toContain('+newLine');
    // 3. 整卡即开关：点击卡面任意位置展开卡内 diff
    const header = host.querySelector('button') as HTMLButtonElement | null;
    expect(header).not.toBeNull();
    await act(async () => {
      header!.click();
    });
    expect(host.textContent).toContain('+newLine');

    await act(async () => root.unmount());
    host.remove();
  });

  it('ToolStandalone 在 EditCard 处于 failed 态时边框保持中性 border-line，仅右侧渲染 Failed 红色状态文字', async () => {
    const failedMsg: ToolCallMsg = {
      kind: 'tool_call',
      id: 'tc3-failed',
      turnId: 1,
      title: 'edit D:/ai-agent/cyberslots/src/components/ArchivedView.tsx',
      toolKind: 'edit',
      status: 'failed',
      createdAt: 1000,
      locations: ['D:/ai-agent/cyberslots/src/components/ArchivedView.tsx'],
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ToolStandalone msg={failedMsg} />);
    });

    expect(host.textContent).toContain('ArchivedView.tsx');
    expect(host.textContent).toContain('Failed');

    const cardOuter = host.firstElementChild as HTMLElement;
    // 边框必须保持普通中性 border-line，严禁使用刺眼的 border-err
    expect(cardOuter.className).toContain('border-line');
    expect(cardOuter.className).not.toContain('border-err');

    await act(async () => root.unmount());
    host.remove();
  });


  it('ToolLine 针对普通工具的长路径不会撑爆单行', async () => {
    const longReadMsg: ToolCallMsg = {
      kind: 'tool_call',
      id: 'tc4',
      turnId: 1,
      title: 'read D:/very/deeply/nested/directory/structure/file.txt',
      toolKind: 'read',
      status: 'completed',
      createdAt: 1000,
      locations: ['D:/very/deeply/nested/directory/structure/file.txt'],
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ToolLine msg={longReadMsg} />);
    });

    expect(host.textContent).toContain('Read');
    expect(host.textContent).toContain('file.txt');

    await act(async () => root.unmount());
    host.remove();
  });

  it('ToolLine 针对超长搜索文本时动词保持 shrink-0 绝不截断，对象负责 min-w-0 truncate', async () => {
    const searchMsg: ToolCallMsg = {
      kind: 'tool_call',
      id: 'tc5',
      turnId: 1,
      title: 'Finding mobile archived page components and session cards',
      toolKind: 'search',
      status: 'completed',
      createdAt: 1000,
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ToolLine msg={searchMsg} />);
    });

    expect(host.textContent).toContain('Searched');
    expect(host.textContent).toContain('Finding mobile archived page components and session cards');

    // 检查动词 span 与对象 span 的 class 分工
    const spans = host.querySelectorAll('button > span');
    // spans[0] 是 RowIconSlot, spans[1] 是 verb span, spans[2] 是 object span
    const verbSpan = spans[1] as HTMLElement;
    const objectSpan = spans[2] as HTMLElement;
    expect(verbSpan.textContent).toBe('Searched');
    expect(verbSpan.className).toContain('shrink-0');
    expect(verbSpan.className).not.toContain('truncate');
    expect(verbSpan.className).not.toContain('min-w-0');

    expect(objectSpan.textContent).toBe('Finding mobile archived page components and session cards');
    expect(objectSpan.className).toContain('min-w-0');
    expect(objectSpan.className).toContain('truncate');

    await act(async () => root.unmount());
    host.remove();
  });

  it('ToolLine 在无独立对象时动词 span 承担 min-w-0 truncate 防止撑爆单行', async () => {
    const rawMsg: ToolCallMsg = {
      kind: 'tool_call',
      id: 'tc6',
      turnId: 1,
      title: 'custom_very_long_command_or_unknown_action_without_target_object_that_might_overflow',
      toolKind: 'tool',
      status: 'completed',
      createdAt: 1000,
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ToolLine msg={rawMsg} />);
    });

    const spans = host.querySelectorAll('button > span');
    const verbSpan = spans[1] as HTMLElement;
    expect(verbSpan.className).toContain('min-w-0');
    expect(verbSpan.className).toContain('truncate');
    expect(verbSpan.className).not.toContain('shrink-0');

    await act(async () => root.unmount());
    host.remove();
  });
  it('ToolLine 处于 active 态时渲染的 BrandSpinner 具备 var(--accent) 主体色', async () => {
    const activeToolMsg: ToolCallMsg = {
      kind: 'tool_call',
      id: 'tc-active-tool',
      turnId: 1,
      title: 'read src/main.ts',
      toolKind: 'read',
      status: 'in_progress',
      createdAt: 1000,
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ToolLine msg={activeToolMsg} />);
    });

    const spinner = host.querySelector('svg[aria-label="loading"]');
    expect(spinner).not.toBeNull();
    expect(spinner?.getAttribute('fill')).toBe('var(--accent)');

    await act(async () => root.unmount());
    host.remove();
  });

  it('ActivityGroup 处于 active 态时渲染的 Running/Exploring 头部 BrandSpinner 具备 var(--accent) 主体色', async () => {
    const activeShellMsg: ToolCallMsg = {
      kind: 'tool_call',
      id: 'tc-shell-1',
      turnId: 1,
      title: 'bash npm test',
      toolKind: 'execute',
      status: 'in_progress',
      createdAt: 1000,
    };
    const groupItem: ToolGroupItem = {
      type: 'tools',
      id: 'grp-shell-1',
      entries: [activeShellMsg],
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ActivityGroup group={groupItem} />);
    });

    expect(host.textContent).toContain('Running');
    const spinner = host.querySelector('svg[aria-label="loading"]');
    expect(spinner).not.toBeNull();
    expect(spinner?.getAttribute('fill')).toBe('var(--accent)');

    await act(async () => root.unmount());
    host.remove();
  });

  it('ActivityGroup 与 ToolLine 渲染 matches 时紧贴目标显示 · N（无 ml-auto 右侧悬空）且裸工具名不重复', async () => {
    const globMsg: ToolCallMsg = {
      kind: 'tool_call',
      id: 'tc-glob-1',
      turnId: 1,
      title: 'glob',
      toolKind: 'search',
      toolName: 'glob',
      status: 'completed',
      matches: 0,
      createdAt: 1000,
    };
    const activeBashMsg: ToolCallMsg = {
      kind: 'tool_call',
      id: 'tc-bash-1',
      turnId: 1,
      title: 'bash',
      toolKind: 'execute',
      toolName: 'bash',
      status: 'in_progress',
      createdAt: 1001,
    };
    const groupItem: ToolGroupItem = {
      type: 'tools',
      id: 'grp-glob-1',
      entries: [globMsg, activeBashMsg],
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <>
          <ActivityGroup group={groupItem} />
          <ToolLine msg={globMsg} />
        </>,
      );
    });

    expect(host.textContent).toContain('Globbed');
    expect(host.textContent).not.toContain('Globbedglob');
    expect(host.textContent).toContain('· 0');
    const matchSpans = Array.from(host.querySelectorAll('span')).filter((s) => s.textContent === '· 0');
    expect(matchSpans.length).toBe(2);
    for (const span of matchSpans) {
      expect(span.className).not.toContain('ml-auto');
    }

    await act(async () => root.unmount());
    host.remove();
  });

  it('EditCard 支持 diffDeferred：折叠态按预计算统计显示 +N/-N，点击先经 loadMessageBody 拉回全文再展开', async () => {
    const { useRemoteStore } = await import('../store/remoteStore');
    const { SessionIdContext } = await import('./sessionScope');
    const loadSpy = vi
      .spyOn(useRemoteStore.getState(), 'loadMessageBody')
      .mockImplementation(async (sid, mid) => {
        useRemoteStore.setState((s) => ({
          messageBodies: {
            ...s.messageBodies,
            [`${sid}:${mid}`]: {
              diff: { path: 'src/huge.ts', oldText: 'const a = 1;\n', newText: 'const a = 2;\nconst b = 3;\n' },
            },
          },
        }));
        return true;
      });

    const deferredEdit: ToolCallMsg = {
      kind: 'tool_call',
      id: 'tc-def-diff',
      turnId: 1,
      title: 'Edit src/huge.ts',
      toolKind: 'edit',
      toolName: 'edit',
      status: 'completed',
      additions: 2,
      deletions: 1,
      diff: { path: 'src/huge.ts' },
      diffDeferred: true,
      createdAt: 1000,
    };

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <SessionIdContext.Provider value="sess-diff-def">
            <ToolStandalone msg={deferredEdit} />
          </SessionIdContext.Provider>,
        );
      });
      expect(host.textContent).toContain('huge.ts');
      expect(host.textContent).toContain('+2');
      expect(host.textContent).toContain('−1');
      expect(host.textContent).not.toContain('const b = 3;');

      const btn = host.querySelector('button')!;
      await act(async () => {
        btn.click();
      });
      expect(loadSpy).toHaveBeenCalledWith('sess-diff-def', 'tc-def-diff');
      expect(host.textContent).toContain('const b = 3;');
    } finally {
      loadSpy.mockRestore();
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
