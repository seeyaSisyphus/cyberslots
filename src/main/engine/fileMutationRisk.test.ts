import { describe, expect, it } from 'vitest';

import { mayMutateWorkspaceFiles } from './fileMutationRisk';

describe('mayMutateWorkspaceFiles', () => {
  it('纯浏览器/搜索/任务清单工具不开启无事件归因', () => {
    for (const toolName of [
      'mcp__cyberslots-browser__list_pages',
      'mcp__cyberslots-browser__select_page',
      'mcp__cyberslots-browser__navigate_page',
      'mcp__cyberslots-browser__snapshot',
      'mcp__cyberslots-browser__click',
      'mcp__cyberslots-browser__evaluate_script',
      'mcp__cyberslots-browser__find',
      'Read',
      'Grep',
      'WebFetch',
      'TaskCreate',
      'TaskUpdate',
    ]) {
      expect(mayMutateWorkspaceFiles({ toolKind: 'other', toolName, title: toolName }), toolName).toBe(false);
    }
  });

  it('shell/execute/edit/子代理工具开启无事件归因', () => {
    expect(mayMutateWorkspaceFiles({ toolKind: 'execute', toolName: 'Bash' })).toBe(true);
    expect(mayMutateWorkspaceFiles({ toolKind: undefined, toolName: 'mcp__shell__bash' })).toBe(true);
    expect(mayMutateWorkspaceFiles({ toolKind: 'edit', toolName: 'Edit' })).toBe(true);
    expect(mayMutateWorkspaceFiles({ toolKind: 'task', toolName: 'Task' })).toBe(true);
    expect(mayMutateWorkspaceFiles({ toolKind: undefined, toolName: 'write_file' })).toBe(true);
    expect(mayMutateWorkspaceFiles({ toolKind: 'other', toolName: 'mcp__filesystem__apply_patch' })).toBe(true);
  });

  it('标题化编辑动作同样开启归因（旧适配器可能缺 toolKind）', () => {
    expect(mayMutateWorkspaceFiles({ toolKind: 'other', toolName: 'x', title: '修改 src/a.ts' })).toBe(true);
    expect(mayMutateWorkspaceFiles({ toolKind: 'other', toolName: 'x', title: 'Writing file' })).toBe(true);
    expect(mayMutateWorkspaceFiles({ toolKind: 'other', toolName: 'x', title: '删除文件' })).toBe(true);
  });

  it('读类标题不误判为可写工具', () => {
    expect(mayMutateWorkspaceFiles({ toolKind: 'other', toolName: 'x', title: '读取快照' })).toBe(false);
    expect(mayMutateWorkspaceFiles({ toolKind: 'read', toolName: 'Read', title: '读文件' })).toBe(false);
  });
});
