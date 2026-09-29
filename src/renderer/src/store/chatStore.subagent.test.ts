// @vitest-environment jsdom
/**
 * chatStore subagent card content merge：
 *   - task 卡终态 text 覆盖不得清掉 progress.tail
 *   - 后续 progress 追加去重、尾窗按**行数**裁到 200（行数窗口，非内容刀口）
 *   - 普通工具卡保持整体替换语义
 */
import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import { foldMessages as foldMessage } from '@shared/messageFold';

function taskMsg(content: Extract<UnifiedMessage, { kind: 'tool_call' }>['content']): UnifiedMessage {
  return {
    kind: 'tool_call',
    id: 'm1',
    turnId: 1,
    toolCallId: 'task-1',
    title: 'subagent',
    toolKind: 'task',
    status: 'in_progress',
    content,
    createdAt: 1,
  };
}

describe('foldMessage subagent progress merge', () => {
  it('终态 text 覆盖保留 progress（修复收卡清空 bug）', () => {
    const base = taskMsg({ progress: { line: 'running', tail: ['a', 'b'] } });
    const next = foldMessage([base], { type: 'tool.upsert', turnId: 1, toolCallId: 'task-1', status: 'completed', content: { text: 'done' } });
    const msg = next[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(msg.content?.text).toBe('done');
    expect(msg.content?.progress?.tail).toEqual(['a', 'b']);
  });

  it('progress 增量追加并去重，尾窗 200 行（行数窗口，非内容刀口）', () => {
    const tail = Array.from({ length: 199 }, (_, i) => `l${i}`);
    const base = taskMsg({ progress: { line: tail[198]!, tail } });
    const next = foldMessage([base], { type: 'tool.upsert', turnId: 1, toolCallId: 'task-1', content: { progress: { line: 'l199', tail: ['l198', 'l199', 'l200'] } } });
    const msg = next[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    // 旧上限是 40（2026-09-23 按「能不截断则不截断」提到 200）：40 行在长任务里
    // 看不到前因，而单行文本的行数成本很低。断言窗口**恰好**按行数裁到 200。
    expect(msg.content?.progress?.tail).toHaveLength(200);
    expect(msg.content?.progress?.tail?.[199]).toBe('l200');
    expect(msg.content?.progress?.tail?.filter((l) => l === 'l198')).toHaveLength(1);
  });


  it('taskPrompt 不被后续回执/结果抹除（显式 undefined 也保留）', () => {
    const base = taskMsg({ taskPrompt: '审计代码', taskPromptTruncated: true, text: '派发回执' });
    const upserts: Array<Extract<Parameters<typeof foldMessage>[1], { type: 'tool.upsert' }>['content']> = [
      { text: 'done', progress: { line: '', tail: [] } },
      { taskPrompt: undefined, taskPromptTruncated: undefined, text: 'done' },
      { progress: { line: 'l', tail: ['x'] } },
    ];
    let next = [base];
    for (const content of upserts) {
      next = foldMessage(next, { type: 'tool.upsert', turnId: 1, toolCallId: 'task-1', status: 'completed', content });
    }
    const msg = next[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(msg.content?.taskPrompt).toBe('审计代码');
    expect(msg.content?.taskPromptTruncated).toBe(true);
  });

  it('bgWait 等待卡标记全生命周期保活：进度/结果/终态帧都不洗掉它', () => {
    // 等待卡的真实帧序（KAP）：开卡帧带 bgWait + 进度行 → 之后只有 tool.progress /
    // tool.result / 终态帧（都不提 bgWait）。任一帧把它洗掉，卡头就会从沙漏变回
    // 子代理 Bot（投影层则靠 task.wait 决定沙漏，见 settingsProjection 用例）。
    let next = [taskMsg({ bgWait: true, progress: { line: 'Waiting 1m / 7m' } })];
    const frames: Array<Extract<Parameters<typeof foldMessage>[1], { type: 'tool.upsert' }>['content']> = [
      { progress: { line: 'Waiting 2m / 7m' } },
      { text: '等待结束' },
      { progress: { line: '', tail: ['out'] }, text: '等待结束' },
    ];
    for (const content of frames) {
      next = foldMessage(next, { type: 'tool.upsert', turnId: 1, toolCallId: 'task-1', content });
      expect((next[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content?.bgWait).toBe(true);
    }
    next = foldMessage(next, { type: 'tool.upsert', turnId: 1, toolCallId: 'task-1', status: 'completed' });
    const msg = next[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(msg.content?.bgWait).toBe(true);
    expect(msg.status).toBe('completed');
  });

  it('命令原文 command 不被结果帧覆盖（展开区「命令 + 输出」两段并存）', () => {
    let next = [taskMsg({ command: 'npm test -- --run', text: 'npm test -- --run' })];
    for (const content of [{ text: 'ok', exitCode: 0 }, { progress: { line: '' } }] as const) {
      next = foldMessage(next, { type: 'tool.upsert', turnId: 1, toolCallId: 'task-1', status: 'completed', content });
    }
    const msg = next[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(msg.content?.command).toBe('npm test -- --run'); // 原文常驻
    expect(msg.content?.text).toBe('ok'); // 输出覆盖 text
  });

  it('新正文到达时更新截断标志', () => {
    const base = taskMsg({ taskPrompt: '旧任务…', taskPromptTruncated: true });
    const next = foldMessage([base], { type: 'tool.upsert', turnId: 1, toolCallId: 'task-1', content: { taskPrompt: '新任务', taskPromptTruncated: false } });
    const msg = next[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(msg.content?.taskPrompt).toBe('新任务');
    expect(msg.content?.taskPromptTruncated).toBe(false);
  });

  it('agentType 不被后续只带 model 的 upsert 整组顶掉（浅合并保活）', () => {
    const base = taskMsg({ subagent: { agentType: 'explore' } });
    const next = foldMessage([base], { type: 'tool.upsert', turnId: 1, toolCallId: 'task-1', content: { subagent: { model: 'haiku' } } });
    const msg = next[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(msg.content?.subagent).toEqual({ agentType: 'explore', model: 'haiku' });
  });

  it('保活不反噬：不带 subagent 的帧（text/progress/undefined）不丢 model 与 stats', () => {
    const base = taskMsg({ subagent: { agentType: 'explore', model: 'haiku', modelsUsed: ['haiku'], stats: { totalTokens: 123 } } });
    const frames: Array<Extract<Parameters<typeof foldMessage>[1], { type: 'tool.upsert' }>['content']> = [
      { text: 'done' },
      { progress: { line: 'l', tail: ['x'] } },
      { subagent: undefined, text: 'done again' },
    ];
    let next = [base];
    for (const content of frames) {
      next = foldMessage(next, { type: 'tool.upsert', turnId: 1, toolCallId: 'task-1', status: 'completed', content });
      const msg = next[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
      // 三帧均不带 subagent（含显式 undefined）→ 元数据必须原样保留，
      // 保活绝不构造只含 agentType 的对象反噬 model/modelsUsed/stats。
      if (content?.subagent === undefined) {
        expect(msg.content?.subagent).toEqual({ agentType: 'explore', model: 'haiku', modelsUsed: ['haiku'], stats: { totalTokens: 123 } });
      }
    }
    expect((next[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content?.text).toBe('done again');
  });

  it('普通工具卡无 progress 时保持整体替换', () => {
    const base: UnifiedMessage = {
      kind: 'tool_call',
      id: 'm2',
      turnId: 1,
      toolCallId: 'bash-1',
      title: 'bash',
      toolKind: 'execute',
      status: 'in_progress',
      content: { text: 'old' },
      createdAt: 1,
    };
    const next = foldMessage([base], { type: 'tool.upsert', turnId: 1, toolCallId: 'bash-1', status: 'completed', content: { text: 'new' } });
    const msg = next[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(msg.content?.text).toBe('new');
  });
});
