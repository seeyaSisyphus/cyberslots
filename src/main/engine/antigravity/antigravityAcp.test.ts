/**
 * antigravityAcp 单测 —— 纯映射里最容易改坏的两处（此前只被适配器间接覆盖）。
 *
 *   · `reconcileAntigravityToolHistory`：旧历史里被误判成 `task` 的命令卡必须降级为
 *     `execute`（并去掉重复正文）；**已有子代理/任务书/后台字段的卡绝不动**。
 *   · `resolveAntigravityModelId`：目录以 canonical 基名为身份，variant（`-high`）归一；
 *     base 缺失时回落 previous；available 不足以证明是 variant 时原样返回。
 */
import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import { acpSubagentIsDetached, acpToolContent, acpToolKind, isInvokeSubagent, parseAntigravityChildToolCallId, reconcileAntigravityToolHistory, resolveAntigravityModelId } from './antigravityAcp';
import { extractAcpPermissionBody } from './dialect/wireParse';

const tool = (over: Record<string, unknown>): UnifiedMessage =>
  ({
    kind: 'tool_call',
    id: 't1',
    turnId: 1,
    toolCallId: 'c1',
    title: 'bash',
    toolKind: 'task',
    status: 'completed',
    createdAt: 1,
    ...over,
  }) as UnifiedMessage;

describe('reconcileAntigravityToolHistory', () => {
  it('★ 误判的 task 命令卡 → execute（正文重复段被去掉）', () => {
    const input = [
      tool({ toolName: 'ls -la', content: { command: 'ls -la', text: 'ls -la\nls -la' } }),
    ];
    const [out] = reconcileAntigravityToolHistory(input);
    expect((out as { toolKind?: string }).toolKind).toBe('execute');
    expect((out as { content?: { text?: string } }).content?.text).toBe('ls -la');
  });

  it('★ 真子代理卡不动（有 taskPrompt / subagent / progress / receipt 任一）', () => {
    for (const extra of [
      { taskPrompt: 'do it' },
      { subagent: { ids: ['a'] } },
      { progress: { line: 'working' } },
      { receipt: true },
      { bgTracking: 'detached' },
    ]) {
      const input = [tool({ toolName: 'cmd', content: { command: 'cmd', ...extra } })];
      expect(reconcileAntigravityToolHistory(input)[0]).toBe(input[0]);
    }
  });

  it('无变化时返回原数组引用（避免每次读历史都重建）', () => {
    const input = [tool({ toolKind: 'execute', content: { command: 'ls' } })];
    expect(reconcileAntigravityToolHistory(input)).toBe(input);
  });
});

describe('resolveAntigravityModelId', () => {
  it('base 是 variant 且目录里有基名 → 归一为基名', () => {
    expect(resolveAntigravityModelId('gemini-4-argon-high', undefined, ['gemini-4-argon'])).toBe(
      'gemini-4-argon',
    );
  });

  it('base 缺失 → 回落 previous；previous 也缺失 → 空串', () => {
    expect(resolveAntigravityModelId(undefined, undefined, ['gemini-4-argon'], 'gemini-4-argon-low')).toBe(
      'gemini-4-argon',
    );
    expect(resolveAntigravityModelId(undefined, undefined, [])).toBe('');
  });

  it('目录不足以证明 variant（无基名/无同族档）→ 原样返回', () => {
    expect(resolveAntigravityModelId('solo-model', undefined, ['other-model'])).toBe('solo-model');
  });
});

describe('子代理识别', () => {
  it('普通命令标题含 invoke_subagent 子串不误判为子代理', () => {
    expect(acpToolKind(undefined, undefined, 'Run invoke_subagent cleanup')).toBe('other');
    expect(acpToolKind('execute', { CommandLine: 'echo invoke_subagent' }, 'Run invoke_subagent cleanup')).toBe('execute');
    expect(isInvokeSubagent({ CommandLine: 'echo invoke_subagent' }, { title: 'Run invoke_subagent cleanup' })).toBe(false);
    expect(acpSubagentIsDetached({ title: 'Run invoke_subagent cleanup' }, undefined, 'completed')).toBe(false);
  });

  it('标题恰好等于工具名时仍按子代理兜底识别', () => {
    expect(acpToolKind(undefined, undefined, 'invoke_subagent')).toBe('task');
    expect(isInvokeSubagent(undefined, { title: 'invoke_subagent' })).toBe(true);
    expect(acpSubagentIsDetached({ title: 'invoke_subagent' }, undefined, 'completed')).toBe(true);
  });
});

describe('acpToolContent', () => {
  it('命令退出码同时接受 rawOutput.exit_code 与旧 exitCode', () => {
    expect(acpToolContent({ kind: 'execute', rawOutput: { exit_code: 1 } }, {})).toMatchObject({ exitCode: 1 });
    expect(acpToolContent({ kind: 'execute', rawOutput: { exitCode: 0 } }, {})).toMatchObject({ exitCode: 0 });
  });

  it('input.exitCode 优先于 rawOutput，非数字退出码不投影', () => {
    expect(
      acpToolContent(
        { kind: 'execute', rawOutput: { exitCode: 2, exit_code: 3 } },
        { exitCode: 0 },
      ),
    ).toMatchObject({ exitCode: 0 });
    expect(acpToolContent({ kind: 'execute', rawOutput: { exit_code: '1' } }, {})).not.toHaveProperty('exitCode');
  });

  it('extracts MCP CallToolResult content blocks, result, and ok JSON without leaking exit-only objects', () => {
    expect(
      acpToolContent(
        {
          kind: 'other',
          rawOutput: { content: [{ type: 'text', text: '{"ok":true,"taskId":"xa_1"}' }] },
        },
        {},
      ),
    ).toMatchObject({ text: '{"ok":true,"taskId":"xa_1"}' });

    expect(
      acpToolContent(
        {
          kind: 'other',
          rawOutput: { result: { ok: true, settled: true } },
        },
        {},
      ),
    ).toMatchObject({ text: '{"ok":true,"settled":true}' });

    expect(
      acpToolContent(
        {
          kind: 'other',
          rawOutput: { ok: true, tasks: [] },
        },
        {},
      ),
    ).toMatchObject({ text: '{"ok":true,"tasks":[]}' });

    expect(acpToolContent({ kind: 'execute', rawOutput: { exit_code: 1 } }, {})).not.toHaveProperty('text');
  });
});

describe('parseAntigravityChildToolCallId', () => {
  it('识别 agy 1.5.16+ <childUuid>:<callId> 复合子代理工具调用并排除父会话自身 id', () => {
    const childId = '26d92c99-36d6-4622-8e4b-69bc15e64c32';
    const parentId = 'f6d71ffb-2676-417a-8f9f-13741c3ee599';
    expect(parseAntigravityChildToolCallId(`${childId}:call_123`, parentId)).toEqual({
      childId,
      callId: 'call_123',
    });
    expect(parseAntigravityChildToolCallId(`${parentId}:call_123`, parentId)).toBeUndefined();
    expect(parseAntigravityChildToolCallId('call_123', parentId)).toBeUndefined();
    expect(parseAntigravityChildToolCallId('elicitation-1:0', parentId)).toBeUndefined();
  });
});

describe('agy 1.5.22+ edit_file / write_file 多 hunk diff 与权限预览', () => {
  it('acpToolKind 识别 edit_file 与 write_file', () => {
    expect(acpToolKind(undefined, { name: 'edit_file' })).toBe('edit');
    expect(acpToolKind(undefined, { name: 'write_file' })).toBe('edit');
  });

  it('acpToolContent 聚合同一路径的多段 diff hunk 且保留单 hunk 语义', () => {
    const content = acpToolContent(
      {
        kind: 'edit',
        content: [
          { type: 'diff', path: '/tmp/a.txt', oldText: 'foo', newText: 'FOO' },
          { type: 'diff', path: '/tmp/a.txt', oldText: 'baz', newText: 'BAZ' },
        ],
      },
      { Edits: [{ Target: 'foo', Replacement: 'FOO' }, { Target: 'baz', Replacement: 'BAZ' }], Path: '/tmp/a.txt' },
    );
    expect(content).toMatchObject({
      changeKind: 'modify',
      diff: { path: '/tmp/a.txt', oldText: 'foo\nbaz', newText: 'FOO\nBAZ' },
    });
  });

  it('extractAcpPermissionBody 在无 CommandLine 时从多 hunk diff content 提取授权预览', () => {
    expect(
      extractAcpPermissionBody(
        { Edits: [{ Target: 'foo', Replacement: 'FOO' }], Path: '/tmp/a.txt' },
        [
          { type: 'diff', path: '/tmp/a.txt', oldText: 'foo', newText: 'FOO' },
          { type: 'diff', path: '/tmp/a.txt', oldText: 'baz', newText: 'BAZ' },
        ],
      ),
    ).toBe('/tmp/a.txt\n- foo\n+ FOO\n---\n/tmp/a.txt\n- baz\n+ BAZ');
    expect(
      extractAcpPermissionBody(
        { CommandLine: 'git status' },
        [{ type: 'diff', path: '/tmp/a.txt', oldText: 'a', newText: 'b' }],
      ),
    ).toBe('git status');
  });
});
