import { describe, expect, it } from 'vitest';

import type { ToolCallContent, UnifiedMessage } from '@shared/types';

import { acpToolContent, acpToolKind, reconcileAntigravityToolHistory } from './antigravityAcp';

type ToolMessage = Extract<UnifiedMessage, { kind: 'tool_call' }>;

const COMMAND = 'cd /repo && grep -rln "subagent" src/main/engine';
const OUTPUT = 'Command exited with code 0.\n\nsrc/main/engine/kimi/KimiKapAdapter.ts';

function tool(extra: Partial<ToolMessage>): ToolMessage {
  return {
    kind: 'tool_call',
    id: 'm1',
    turnId: 1,
    toolCallId: 't1',
    title: 'card',
    toolKind: 'task',
    status: 'completed',
    createdAt: 1,
    ...extra,
  };
}

describe('acpToolKind · live 分类', () => {
  it('name 与 toolName 各自参与子代理判定，任一命中即 task', () => {
    expect(acpToolKind('other', { name: 'Agent', toolName: 'invoke_subagent' })).toBe('task');
    expect(acpToolKind('other', { name: 'invoke_subagent', toolName: 'Agent' })).toBe('task');
    expect(acpToolKind(undefined, { toolName: 'start_subagent' })).toBe('task');
  });

  it('真实 agy invoke_subagent 的 Go 导出字段（Prompt/Role/TypeName）也识别为 task', () => {
    // 2026-11-10 真机 brain transcript：args = { Prompt, Role, TypeName }，
    // 没有 name/toolName；旧实现只看 title 是否恰好等于工具名，会漏掉子代理卡。
    expect(acpToolKind('other', { Prompt: 'Return exactly CHILD_OK.', Role: 'Quick Responder', TypeName: 'self' })).toBe('task');
    expect(acpToolKind('other', { prompt: 'inspect', role: 'explore', typeName: 'self' })).toBe('task');
  });

  it('CommandLine 是命令硬证据：kind=other 也直接 execute', () => {
    expect(acpToolKind('other', { CommandLine: COMMAND })).toBe('execute');
    expect(acpToolKind(undefined, { CommandLine: 'echo ok' }, 'Delegating subagent work')).toBe('execute');
    expect(acpToolKind('execute', {}, 'write_to_file')).toBe('execute');
  });

  it('title 只按完全相等的已知工具名兜底，子串不再参与判定', () => {
    expect(acpToolKind(undefined, undefined, 'About to write_to_file: a.ts')).toBe('other');
    expect(acpToolKind(undefined, undefined, 'grep for subagent in source')).toBe('other');
    expect(acpToolKind(undefined, undefined, 'run_command')).toBe('execute');
    expect(acpToolKind(undefined, undefined, 'view_file')).toBe('read');
    expect(acpToolKind(undefined, undefined, 'invoke_subagent')).toBe('task');
  });

  it('结构化工具名仍决定 execute/edit/read，ACP 原生 kind 优先', () => {
    expect(acpToolKind(undefined, { name: 'write_to_file' }, 'copying files')).toBe('edit');
    expect(acpToolKind(undefined, { toolName: 'run_command' }, 'run it')).toBe('execute');
    expect(acpToolKind(undefined, { name: 'view_file' }, 'open it')).toBe('read');
    expect(acpToolKind('read', { name: 'run_command' }, 'run it')).toBe('read');
    expect(acpToolKind('think', {}, 'pondering')).toBe('think');
    expect(acpToolKind('other', { name: 'mystery_tool' }, 'mystery')).toBe('other');
  });
});

describe('acpToolContent · taskPrompt 只在子代理卡上捕获', () => {
  it('结构化子代理名命中时捕获任务书', () => {
    const content = acpToolContent({}, { name: 'invoke_subagent', prompt: '找出登录入口' });
    expect(content.taskPrompt).toBe('找出登录入口');
    expect(content.taskPromptTruncated).toBe(false);
  });

  it('真实 agy 大写 Prompt 也捕获任务书（不因字段大小写丢任务书）', () => {
    const content = acpToolContent(
      { kind: 'other' },
      { Prompt: 'Return exactly CHILD_OK.', Role: 'Quick Responder', TypeName: 'self' },
    );
    expect(content.taskPrompt).toBe('Return exactly CHILD_OK.');
  });

  it('普通命令带 description 不再被当成子代理证据', () => {
    const content = acpToolContent(
      { kind: 'other' },
      { CommandLine: COMMAND, description: 'find every subagent reference' },
    );
    expect(content.command).toBe(COMMAND);
    expect(content.taskPrompt).toBeUndefined();
  });

  it('命令原文/title 提到 subagent 也不会被当作任务书', () => {
    const content = acpToolContent(
      { kind: 'other', title: 'scan subagent usages' },
      { CommandLine: 'grep -rn subagent src' },
    );
    expect(content.taskPrompt).toBeUndefined();
  });

  it('非 task 工具即使带 description 也不捕获', () => {
    expect(acpToolContent({ kind: 'other' }, { name: 'run_command', description: 'run the tests' }).taskPrompt).toBeUndefined();
    expect(acpToolContent({}, { description: 'run the tests' }).taskPrompt).toBeUndefined();
  });
});

describe('reconcileAntigravityToolHistory · 历史收敛', () => {
  it('bad966c5 形态：误判 task 降级 execute 且对称重复输出只留一份', () => {
    const card = tool({
      id: 'shell',
      toolCallId: 'shell',
      title: COMMAND,
      toolName: COMMAND,
      toolKind: 'task',
      content: { command: COMMAND, text: `${OUTPUT}\n${OUTPUT}`, exitCode: 0 },
    });
    const out = reconcileAntigravityToolHistory([card], 'session-1');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      toolKind: 'execute',
      toolName: COMMAND,
      content: { command: COMMAND, text: OUTPUT, exitCode: 0 },
    });
    expect(out[0]).not.toBe(card);
  });

  it('带 command 的真实 task 卡：任一子代理证据字段在场即原样保留', () => {
    const exemptions: Array<[string, ToolCallContent]> = [
      ['subagent', { subagent: { agentType: 'Explore' } }],
      ['taskPrompt', { taskPrompt: 'inspect' }],
      ['taskPromptMissing', { taskPromptMissing: true }],
      ['taskPromptTruncated', { taskPromptTruncated: true }],
      ['progress', { progress: { line: 'working' } }],
      ['bgWait', { bgWait: true }],
      ['background', { background: true }],
      ['receipt', { receipt: true }],
      ['bgTracking', { bgTracking: 'detached' }],
    ];
    for (const [label, extra] of exemptions) {
      const card = tool({
        id: label,
        toolName: 'delegate',
        toolKind: 'task',
        content: { command: 'delegate', text: `${OUTPUT}\n${OUTPUT}`, ...extra },
      });
      const out = reconcileAntigravityToolHistory([card]);
      expect(out[0], label).toBe(card);
    }
  });

  it('跨引擎历史（toolName 不是命令原文）不做任何改写', () => {
    const foreign = tool({
      id: 'foreign',
      title: 'Bash',
      toolName: 'Bash',
      toolKind: 'task',
      content: { command: COMMAND, text: `${OUTPUT}\n${OUTPUT}` },
    });
    const out = reconcileAntigravityToolHistory([foreign]);
    expect(out[0]).toBe(foreign);
  });

  it('正常 execute/read 卡的合法 A\\nA 输出不启发式去重', () => {
    const execute = tool({
      id: 'exec',
      toolName: 'run_command',
      toolKind: 'execute',
      content: { command: 'cat two-lines.txt', text: 'A\nA' },
    });
    const read = tool({
      id: 'read',
      toolName: 'view_file',
      toolKind: 'read',
      content: { command: 'cat two-lines.txt', text: 'A\nA' },
    });
    expect(reconcileAntigravityToolHistory([execute, read])).toEqual([execute, read]);
  });

  it('没有误判卡时原数组原样返回', () => {
    const execute = tool({ toolKind: 'execute', content: { command: 'ls' } });
    const messages: UnifiedMessage[] = [execute, { kind: 'text', id: 'txt', turnId: 1, text: 'hi', streaming: false, createdAt: 2 }];
    expect(reconcileAntigravityToolHistory(messages)).toBe(messages);
  });

  it('第二次收敛幂等：已降级的卡不再变化', () => {
    const card = tool({
      toolName: COMMAND,
      toolKind: 'task',
      content: { command: COMMAND, text: `${OUTPUT}\n${OUTPUT}` },
    });
    const first = reconcileAntigravityToolHistory([card]);
    const second = reconcileAntigravityToolHistory(first);
    expect(second).toBe(first);
    expect(second[0]).toMatchObject({ toolKind: 'execute', content: { text: OUTPUT } });
  });
});
