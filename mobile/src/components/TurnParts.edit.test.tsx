/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import type { ToolCallMsg } from './turnFold';
import { toolLabel } from './turnFold';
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

    await act(async () => root.unmount());
    host.remove();
  });

  it('ToolStandalone 在 toolKind === "edit" 处于进行态时显示 Generating… 流光动词', async () => {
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
    expect(host.textContent).toContain('Generating…');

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
});
