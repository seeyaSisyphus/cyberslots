import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  subagentFailureHandledKey,
  subagentMessageTimestampOf,
} from './antigravitySubagentLifecycle';
import {
  AntigravityTranscriptWatcher,
  antigravityTranscriptCandidates,
  antigravityTranscriptToolStatus,
  parseAntigravityTranscriptStep,
} from './antigravityTranscriptWatch';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTranscriptFile(sessionId = 'sess-1') {
  const root = mkdtempSync(join(tmpdir(), 'agy-tx-watch-'));
  dirs.push(root);
  const geminiDir = join(root, '.gemini');
  const logsDir = join(geminiDir, 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const file = join(logsDir, 'transcript_full.jsonl');
  writeFileSync(file, '', 'utf8');
  return { root, geminiDir, file, sessionId };
}

describe('antigravityTranscriptWatch', () => {
  it('解析隔离槽与默认槽的 transcript_full.jsonl 候选路径', () => {
    const candidates = antigravityTranscriptCandidates(
      '69575178-09ee-4870-a091-f525b0391288',
      ['acp', '--gemini-dir', '/slot2/.gemini', '--app-data-dir', 'antigravity-cli'],
    );
    expect(candidates[0]).toBe(
      join(
        '/slot2/.gemini',
        'antigravity-cli',
        'brain',
        '69575178-09ee-4870-a091-f525b0391288',
        '.system_generated',
        'logs',
        'transcript_full.jsonl',
      ),
    );
  });

  it('精确解析 SYSTEM_MESSAGE、PLANNER_RESPONSE 与 GENERIC 步骤', () => {
    const sys = parseAntigravityTranscriptStep(JSON.stringify({
      step_index: 847,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: '<SYSTEM_MESSAGE>\n[Message] sender=sess/task-845 content=Task id "sess/task-845" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>',
    }));
    expect(sys).toMatchObject({
      kind: 'system',
      stepIndex: 847,
      taskCompletion: { taskId: 'sess/task-845', exitCode: 0 },
    });

    const planner = parseAntigravityTranscriptStep(JSON.stringify({
      step_index: 848,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      input_tokens: 2000,
      cache_read_tokens: 8000,
      output_tokens: 300,
      thinking: 'Check next gate',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
    }));
    expect(planner).toEqual({
      kind: 'planner',
      stepIndex: 848,
      thinking: 'Check next gate',
      inputTokens: 2000,
      cacheReadTokens: 8000,
      outputTokens: 300,
      toolCalls: [{ resultStepIndex: 849, name: 'run_command', args: { CommandLine: 'npm test' } }],
    });

    const plannerWithModel = parseAntigravityTranscriptStep(JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-4-hydrogen-xhigh',
      content: 'ok',
    }));
    expect(plannerWithModel).toEqual({
      kind: 'planner',
      stepIndex: 1,
      model: 'gemini-4-hydrogen-xhigh',
      content: 'ok',
      toolCalls: [],
    });
  });

  it('yolo 模式完整尾随：提取 RUNNING taskId → 结算命令 → 投影思考/工具/正文/用量 → 收尾回合', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile();
    const events: string[] = [];
    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      skipPermissions: () => true,
      isBusyOnAcp: () => false,
      hasBackgroundPending: () => false,
      onTaskCompletion: (t) => events.push(`task:${t.taskId}:${t.exitCode}`),
      onSubagentMessage: (m) => events.push(`sub:${m.childId}`),
      onOpenTurn: () => events.push('open'),
      onThinking: (t) => events.push(`think:${t}`),
      onText: (t) => events.push(`text:${t}`),
      onToolCall: (u, isUp) => events.push(`tool:${isUp ? 'up' : 'new'}:${String(u.toolCallId)}:${String(u.status)}`),
      onTurnComplete: (s) => events.push(`done:${s.usage?.totalTokens}:${s.usage?.apiCalls}`),
      onInteractionStall: () => events.push('stall'),
    });

    watcher.markPromptTurnStart();
    appendFileSync(file, [
      JSON.stringify({
        step_index: 10,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${sessionId}/task-10`,
      }),
      JSON.stringify({
        step_index: 11,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Waiting for background check.',
      }),
    ].join('\n') + '\n');

    expect(watcher.collectTurnEndRunningTaskIds()).toEqual([`${sessionId}/task-10`]);

    appendFileSync(file, [
      JSON.stringify({
        step_index: 12,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${sessionId}/task-10 content=Task id "${sessionId}/task-10" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
      }),
      JSON.stringify({
        step_index: 13,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 1000,
        cache_read_tokens: 4000,
        output_tokens: 100,
        thinking: 'Inspecting output',
        tool_calls: [{ name: 'read_file', args: { Path: '/repo/a.ts' } }],
      }),
      JSON.stringify({
        step_index: 14,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: 'Showing lines 1-5',
      }),
      JSON.stringify({
        step_index: 15,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 1200,
        cache_read_tokens: 4500,
        output_tokens: 80,
        content: 'All checks passed.',
      }),
    ].join('\n') + '\n');

    watcher.pollOnce(1000);
    expect(events).toEqual([
      `task:${sessionId}/task-10:0`,
      'open',
      'think:Inspecting output',
      'tool:new:tx_step_14:in_progress',
      'tool:up:tx_step_14:completed',
      'text:All checks passed.',
      'done:10880:2',
    ]);
  });

  it('非 yolo 模式工具确认挂起时触发 onInteractionStall，且不提前重复广播思考', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile();
    const events: string[] = [];
    const watcher = new AntigravityTranscriptWatcher(
      {
        sessionId: () => sessionId,
        cwd: '/repo',
        acpArgs: () => ['acp', '--gemini-dir', geminiDir],
        skipPermissions: () => false,
        isBusyOnAcp: () => false,
        hasBackgroundPending: () => true,
        onTaskCompletion: () => {},
        onSubagentMessage: () => {},
        onOpenTurn: () => events.push('open'),
        onThinking: (t) => events.push(`think:${t}`),
        onText: (t) => events.push(`text:${t}`),
        onToolCall: () => events.push('tool'),
        onTurnComplete: () => events.push('done'),
        onInteractionStall: () => events.push('stall'),
      },
      { stallMs: 100 },
    );

    watcher.markPromptTurnStart();
    appendFileSync(
      file,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        thinking: 'Need permission for command',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'rm -f tmp.txt' } }],
      }) + '\n',
    );

    watcher.pollOnce(1_000);
    expect(events).toEqual([]);
    watcher.pollOnce(1_150);
    expect(events).toEqual(['stall']);
  });

  it('单回合转录超过 256 KB 时 collectTurnEndRunningTaskIds 读穿至 EOF，不漏末端 task 且后续不重放旧步', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-large');
    const events: string[] = [];
    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => false,
      hasBackgroundPending: () => true,
      onTaskCompletion: (task) => events.push(`task:${task.taskId}:${String(task.exitCode)}`),
      onSubagentMessage: () => {},
      onOpenTurn: () => events.push('open'),
      onThinking: (t) => events.push(`think:${t}`),
      onText: (t) => events.push(`text:${t}`),
      onToolCall: (u, isUp) => events.push(`tool:${isUp ? 'up' : 'new'}:${String(u.toolCallId)}`),
      onTurnComplete: (s) => events.push(`done:${s.tailText}`),
      onInteractionStall: () => events.push('stall'),
    });

    watcher.markPromptTurnStart();
    const bulkLines: string[] = [
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${sessionId}/task-1`,
      }),
      JSON.stringify({
        step_index: 2,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${sessionId}/task-1 content=Task id "${sessionId}/task-1" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
      }),
    ];
    const pad = 'X'.repeat(24 * 1024);
    for (let s = 3; s <= 15; s += 1) {
      bulkLines.push(
        JSON.stringify({
          step_index: s,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: `step-${s}:${pad}`,
        }),
      );
    }
    bulkLines.push(
      JSON.stringify({
        step_index: 16,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${sessionId}/task-16`,
      }),
      JSON.stringify({
        step_index: 17,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Waiting for tail task.',
      }),
    );
    const payload = bulkLines.join('\n') + '\n';
    expect(Buffer.byteLength(payload, 'utf8')).toBeGreaterThan(256 * 1024);
    writeFileSync(file, payload, 'utf8');

    expect(watcher.collectTurnEndRunningTaskIds()).toEqual([`${sessionId}/task-16`]);

    // 紧接着轮询不应把前半程（256 KB 之后）的旧步骤当成新唤醒回合重放。
    watcher.pollOnce(1_000);
    expect(events).toEqual([]);

    appendFileSync(
      file,
      [
        JSON.stringify({
          step_index: 18,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${sessionId}/task-16 content=Task id "${sessionId}/task-16" finished with result:\nCommand exited with code 2.\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 19,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Tail task settled.',
        }),
      ].join('\n') + '\n',
    );

    watcher.pollOnce(1_500);
    expect(events).toEqual([
      `task:${sessionId}/task-16:2`,
      'open',
      'text:Tail task settled.',
      'done:Tail task settled.',
    ]);
  });

  it('单行超过 256 KB 时 tailMaxStepIndex 与 pollOnce 不卡死', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-single-line');
    const events: string[] = [];
    const hugePad = 'Y'.repeat(300 * 1024);
    writeFileSync(
      file,
      JSON.stringify({
        step_index: 42,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: `pre-${hugePad}`,
      }) + '\n',
      'utf8',
    );

    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => false,
      hasBackgroundPending: () => true,
      onTaskCompletion: () => {},
      onSubagentMessage: () => {},
      onOpenTurn: () => events.push('open'),
      onThinking: () => {},
      onText: (t) => events.push(`text:${t.slice(0, 10)}:${t.length}`),
      onToolCall: () => {},
      onTurnComplete: () => events.push('done'),
      onInteractionStall: () => {},
    });

    watcher.markPromptTurnStart();
    // 超长旧行应被 tailMaxStepIndex 正确识别为 maxSeenStepIndex=42。
    appendFileSync(
      file,
      JSON.stringify({
        step_index: 42,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'duplicate-should-skip',
      }) + '\n',
    );
    watcher.pollOnce(1_000);
    expect(events).toEqual([]);

    // 再追加一条超过 256 KB 的单行唤醒回复，单次 pollOnce 即透传完成不卡死。
    const hugeReply = `WAKE_${hugePad}`;
    appendFileSync(
      file,
      JSON.stringify({
        step_index: 43,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: hugeReply,
      }) + '\n',
    );
    watcher.pollOnce(1_500);
    expect(events).toEqual(['open', `text:WAKE_YYYYY:${hugeReply.length}`, 'done']);
  });

  it('pollOnce 批次中途若 isBusyOnAcp 转真，剩余未消费完整行在下一次轮询继续读取而不跳过', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-mid-busy');
    let busy = false;
    const events: string[] = [];
    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => busy,
      hasBackgroundPending: () => true,
      onTaskCompletion: (task) => {
        events.push(`task:${task.taskId}`);
        busy = true;
      },
      onSubagentMessage: () => {},
      onOpenTurn: () => events.push('open'),
      onThinking: () => {},
      onText: (t) => events.push(`text:${t}`),
      onToolCall: () => {},
      onTurnComplete: () => events.push('done'),
      onInteractionStall: () => {},
    });

    watcher.markPromptTurnStart();
    appendFileSync(
      file,
      [
        JSON.stringify({
          step_index: 1,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${sessionId}/task-1 content=Task id "${sessionId}/task-1" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Resumed after busy cleared.',
        }),
      ].join('\n') + '\n',
    );

    watcher.pollOnce(1_000);
    expect(events).toEqual([`task:${sessionId}/task-1`]);

    busy = false;
    watcher.pollOnce(1_500);
    expect(events).toEqual([
      `task:${sessionId}/task-1`,
      'open',
      'text:Resumed after busy cleared.',
      'done',
    ]);
  });

  it('ACP 回合末竞态迟到的 GENERIC(RUNNING, task-N) 触发 onBackgroundTaskStarted 回填绑定且不开新回合', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-late-generic');
    const startedTasks: string[] = [];
    const events: string[] = [];
    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => false,
      hasBackgroundPending: () => true,
      onTaskCompletion: () => events.push('task-done'),
      onSubagentMessage: () => {},
      onOpenTurn: () => events.push('open'),
      onThinking: () => {},
      onText: () => events.push('text'),
      onToolCall: () => events.push('tool'),
      onTurnComplete: () => events.push('done'),
      onInteractionStall: () => {},
      onBackgroundTaskStarted: (taskId) => startedTasks.push(taskId),
    });

    watcher.markPromptTurnStart();
    appendFileSync(
      file,
      JSON.stringify({
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run typecheck' } }],
      }) + '\n',
    );
    expect(watcher.collectTurnEndRunningTaskIds()).toEqual([]);

    appendFileSync(
      file,
      JSON.stringify({
        step_index: 11,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${sessionId}/task-11`,
      }) + '\n',
    );
    watcher.pollOnce(1_000);
    expect(startedTasks).toEqual([`${sessionId}/task-11`]);
    expect(events).toEqual([]);
  });

  it('已由 ACP 消费的子代理通知不回放父回复或重复工具卡', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-consumed-subagent');
    const childId = '50000000-0000-4000-8000-000000000001';
    const events: string[] = [];
    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => false,
      hasBackgroundPending: () => false,
      isSubagentMessageConsumed: (id) => id === childId,
      onTaskCompletion: () => events.push('task'),
      onSubagentMessage: () => events.push('subagent'),
      onOpenTurn: () => events.push('open'),
      onThinking: () => {},
      onText: (text) => events.push(`text:${text}`),
      onToolCall: () => events.push('tool'),
      onTurnComplete: () => events.push('done'),
      onInteractionStall: () => {},
    });
    watcher.markPromptTurnStart();
    appendFileSync(file, [
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'audit', Role: 'Auditor', TypeName: 'research' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: `Created the following subagent:\n{\n  "conversationId": "${childId}"\n}`,
      },
      {
        step_index: 3,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${childId} content=done\n</SYSTEM_MESSAGE>`,
      },
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'PARENT_ONCE' },
    ].map((step) => JSON.stringify(step)).join('\n') + '\n', 'utf8');
    watcher.collectTurnEndRunningTaskIds();
    watcher.pollOnce(1_000);
    expect(events).toEqual([]);
  });

  it('yolo 模式下唤醒回合中段出现 ask_question 仍武装 stall 检测且不延误普通工具卡', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-yolo-midturn-ask');
    const events: string[] = [];
    const watcher = new AntigravityTranscriptWatcher(
      {
        sessionId: () => sessionId,
        cwd: '/repo',
        acpArgs: () => ['acp', '--gemini-dir', geminiDir],
        skipPermissions: () => true,
        isBusyOnAcp: () => false,
        hasBackgroundPending: () => false,
        isSubagentMessageConsumed: () => false,
        onTaskCompletion: (task) => events.push(`task:${task.taskId}`),
        onSubagentMessage: () => {},
        onOpenTurn: () => events.push('open'),
        onThinking: (text) => events.push(`thinking:${text}`),
        onText: (text) => events.push(`text:${text}`),
        onToolCall: (u, isUpdate) => events.push(`${isUpdate ? 'tool_up' : 'tool'}:${u.title}:${u.status}`),
        onTurnComplete: () => events.push('done'),
        onInteractionStall: () => events.push('stall'),
      },
      { stallMs: 2_000 },
    );
    watcher.markPromptTurnStart();
    appendFileSync(
      file,
      [
        {
          step_index: 1,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${sessionId}/task-1 content=Task id "${sessionId}/task-1" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'git status' } }],
        },
        {
          step_index: 3,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'clean',
        },
      ].map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );
    watcher.pollOnce(1_000);
    expect(events).toEqual([`task:${sessionId}/task-1`, 'open', 'tool:git status:in_progress', 'tool_up:undefined:completed']);
    expect(watcher.isProjectingTurn).toBe(true);

    // 回合中段出现 ask_question：不提前广播重复卡片/思考，等 stallMs 到期后触发 onInteractionStall
    appendFileSync(
      file,
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        thinking: 'ASK_THOUGHT',
        tool_calls: [{ name: 'ask_question', args: { questions: '[]' } }],
      }) + '\n',
      'utf8',
    );
    watcher.pollOnce(1_100);
    expect(watcher.isWaitingOnStall).toBe(true);
    expect(events.filter((e) => e.includes('ask_question') || e.includes('ASK_THOUGHT') || e === 'stall')).toEqual([]);

    watcher.pollOnce(2_000);
    expect(events.includes('stall')).toBe(false);

    watcher.pollOnce(3_150);
    expect(watcher.isWaitingOnStall).toBe(false);
    expect(events.at(-1)).toBe('stall');
  });

  it('SYSTEM CHECKPOINT 只贡献用量与活性信号，不泄露压缩恢复正文且不覆盖 contextUsed', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-checkpoint');
    const events: string[] = [];
    const completions: Array<{ contextUsed?: number; usage?: unknown }> = [];
    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => false,
      hasBackgroundPending: () => true,
      onTaskCompletion: () => {},
      onSubagentMessage: () => {},
      onOpenTurn: () => events.push('open'),
      onThinking: (t) => events.push(`thinking:${t}`),
      onText: (t) => events.push(`text:${t}`),
      onToolCall: () => events.push('tool'),
      onTurnComplete: (summary) => completions.push(summary),
      onInteractionStall: () => {},
      onCheckpoint: () => events.push('checkpoint'),
    });
    watcher.markPromptTurnStart();
    appendFileSync(
      file,
      JSON.stringify({
        step_index: 10,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        input_tokens: 10220,
        cache_read_tokens: 504829,
        output_tokens: 15287,
        content: '# Resuming from a compaction\nsecret prose should not leak',
      }) + '\n',
      'utf8',
    );
    watcher.pollOnce(1_000);
    expect(events).toEqual(['open', 'checkpoint']);
    expect(completions).toEqual([]);

    appendFileSync(
      file,
      JSON.stringify({
        step_index: 11,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 1000,
        cache_read_tokens: 2000,
        output_tokens: 500,
        content: 'AFTER_COMPACT',
        tool_calls: [],
      }) + '\n',
      'utf8',
    );
    watcher.pollOnce(2_000);
    expect(events).toEqual(['open', 'checkpoint', 'text:AFTER_COMPACT']);
    expect(completions).toHaveLength(1);
    expect(completions[0]!.contextUsed).toBe(3000);
    expect(completions[0]!.usage).toMatchObject({
      inputTokens: 518049,
      outputTokens: 15787,
      apiCalls: 2,
    });
  });

  it('GENERIC 的取消与跳过保留真实终态，不冒充 completed', () => {
    expect(antigravityTranscriptToolStatus('CANCELED')).toBe('canceled');
    expect(antigravityTranscriptToolStatus('CANCELLED')).toBe('canceled');
    expect(antigravityTranscriptToolStatus('SKIPPED')).toBe('canceled');
    expect(antigravityTranscriptToolStatus('DONE')).toBe('completed');
  });

  it('扫描窗口只交付 safeSteps，尾随 task completion 留给 watcher 结算', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-safe-workflow-steps');
    const taskId = `${sessionId}/task-8`;
    const windows: string[][] = [];
    const completions: string[] = [];
    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => false,
      hasBackgroundPending: () => true,
      onTaskCompletion: (task) => completions.push(task.taskId),
      onSubagentMessage: () => {},
      onOpenTurn: () => {},
      onThinking: () => {},
      onText: () => {},
      onToolCall: () => {},
      onTurnWindowSteps: (steps) => windows.push(steps.map((step) => step.kind)),
      onTurnComplete: () => {},
      onInteractionStall: () => {},
    });
    watcher.markPromptTurnStart();
    appendFileSync(file, [
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_workflow', args: { Description: 'workflow' } }] }),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${taskId}\nTask Description: workflow` }),
      JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'started', tool_calls: [] }),
      JSON.stringify({ step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\n[Message] sender=${taskId} content=Task id "${taskId}" finished with result:\nWorkflow "workflow" completed.\n</SYSTEM_MESSAGE>` }),
    ].join('\n') + '\n', 'utf8');

    watcher.syncAfterAcpSpontaneousTurn((id) => id === taskId);
    expect(windows).toEqual([['planner', 'generic', 'planner']]);
    expect(completions).toEqual([]);
    watcher.pollOnce(1_000);
    expect(completions).toEqual([taskId]);
  });

  it('syncAfterAcpSpontaneousTurn 推进游标与步号并抽取用量，同时停在未消费子代理通知前', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-spontaneous-sync');
    const child1 = '50000000-0000-4000-8000-000000000001';
    const child2 = '50000000-0000-4000-8000-000000000002';
    const events: string[] = [];
    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => false,
      hasBackgroundPending: () => true,
      isSubagentMessageConsumed: (id) => id === child1,
      onTaskCompletion: () => events.push('task'),
      onSubagentMessage: (msg) => events.push(`subagent:${msg.childId}`),
      onOpenTurn: () => events.push('open'),
      onThinking: () => {},
      onText: (t) => events.push(`text:${t}`),
      onToolCall: () => events.push('tool'),
      onTurnComplete: () => events.push('done'),
      onInteractionStall: () => {},
    });
    watcher.markPromptTurnStart();
    appendFileSync(
      file,
      [
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            { name: 'invoke_subagent', args: { Prompt: 'a', Role: 'A', TypeName: 'research' } },
            { name: 'invoke_subagent', args: { Prompt: 'b', Role: 'B', TypeName: 'research' } },
          ],
        },
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `{"conversationId":"${child1}"}` },
        { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `{"conversationId":"${child2}"}` },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );
    watcher.collectTurnEndRunningTaskIds();

    watcher.markSpontaneousTurnStart();
    appendFileSync(
      file,
      [
        {
          step_index: 4,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${child1} content=c1 done\n</SYSTEM_MESSAGE>`,
        },
        {
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 400,
          cache_read_tokens: 600,
          output_tokens: 80,
          content: 'ACP_SPOKEN_ALREADY',
          tool_calls: [],
        },
        {
          step_index: 6,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${child2} content=c2 trailing\n</SYSTEM_MESSAGE>`,
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );

    const synced = watcher.syncAfterAcpSpontaneousTurn();
    expect(synced.contextUsed).toBe(1000);
    expect(synced.usage).toMatchObject({ inputTokens: 1000, outputTokens: 80, apiCalls: 1 });

    // 下次轮询从第 6 步（未消费的 child2）开始，不会回放第 5 步 ACP_SPOKEN_ALREADY。
    watcher.pollOnce(1_000);
    expect(events).toEqual([`subagent:${child2}`]);
  });

  it('peekSpontaneousTurnTranscriptState 保持只读且精准区分运行中工具/思考隙/半行与已完成', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-peek-readonly');
    const child2 = '50000000-0000-4000-8000-000000000009';
    const events: string[] = [];
    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => false,
      hasBackgroundPending: () => true,
      isSubagentMessageConsumed: () => false,
      onTaskCompletion: () => events.push('task'),
      onSubagentMessage: (msg) => events.push(`subagent:${msg.childId}`),
      onOpenTurn: () => events.push('open'),
      onThinking: () => {},
      onText: () => {},
      onToolCall: () => {},
      onTurnComplete: () => {},
      onInteractionStall: () => {},
    });

    watcher.markSpontaneousTurnStart();
    // 1) 回合刚开启、尚无任何新步骤 → active（模型还在首步思考/生成工具参数）
    expect(watcher.peekSpontaneousTurnTranscriptState().phase).toBe('active');

    // 2) 落盘 PLANNER_RESPONSE(write_file × 2)，GENERIC 均未落盘 → active
    appendFileSync(
      file,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'write_file', args: { Path: '/repo/a.ts', Content: 'a' } },
          { name: 'write_file', args: { Path: '/repo/b.ts', Content: 'b' } },
        ],
      }) + '\n',
      'utf8',
    );
    const p1 = watcher.peekSpontaneousTurnTranscriptState();
    expect(p1.phase).toBe('active');

    // 3) 首步 GENERIC 落盘、第 2 个 write_file 仍缺 → active，且 watermark 推进
    appendFileSync(
      file,
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'ok1' }) + '\n',
      'utf8',
    );
    const p2 = watcher.peekSpontaneousTurnTranscriptState();
    expect(p2.phase).toBe('active');
    expect(p2.watermark).not.toBe(p1.watermark);

    // 4) 第 2 步 GENERIC 也落盘（当前末步是 GENERIC，模型进入下一轮思考）→ 仍为 active
    appendFileSync(
      file,
      JSON.stringify({ step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'ok2' }) + '\n',
      'utf8',
    );
    expect(watcher.peekSpontaneousTurnTranscriptState().phase).toBe('active');

    // 5) 写入未闭合半行 → 必须视为 active，绝不跳过在写中的步
    appendFileSync(file, '{"step_index":4,"type":"PLANNER_RESPONSE"', 'utf8');
    expect(watcher.peekSpontaneousTurnTranscriptState().phase).toBe('active');

    // 6) 闭合该 PLANNER_RESPONSE(tool_calls: []) 并追加未消费尾随子代理通知（step 5）→ 识别为 completed
    appendFileSync(
      file,
      ',"source":"MODEL","status":"DONE","input_tokens":200,"output_tokens":40,"tool_calls":[]}\n' +
        JSON.stringify({
          step_index: 5,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${child2} content=late trailing\n</SYSTEM_MESSAGE>`,
        }) +
        '\n',
      'utf8',
    );
    expect(watcher.peekSpontaneousTurnTranscriptState().phase).toBe('completed');

    // 只读断言：之前的反复 peek 绝不推进 watchOffset/maxSeenStepIndex，结算仍能取全用量并保留尾随通知。
    const synced = watcher.syncAfterAcpSpontaneousTurn();
    expect(synced.usage).toMatchObject({ inputTokens: 200, outputTokens: 40, apiCalls: 1 });
    watcher.pollOnce(2_000);
    expect(events).toEqual([`subagent:${child2}`]);
  });

  it('peekSpontaneousTurnTranscriptState 对非后台 RUNNING 判 active，对已转后台 task-<n> 且后接空工具 PLANNER 判 completed', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-peek-running');
    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => false,
      hasBackgroundPending: () => true,
      onTaskCompletion: () => {},
      onSubagentMessage: () => {},
      onOpenTurn: () => {},
      onThinking: () => {},
      onText: () => {},
      onToolCall: () => {},
      onTurnComplete: () => {},
      onInteractionStall: () => {},
    });

    watcher.markSpontaneousTurnStart();
    // 有后台 taskId 的 RUNNING + 后续明确 PLANNER(tool_calls: []) → completed（转由后台挂起等通知）
    appendFileSync(
      file,
      [
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          content: `Tool is running as a background task with task id: ${sessionId}/task-9`,
        },
        {
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Waiting for task-9.',
          tool_calls: [],
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );
    expect(watcher.peekSpontaneousTurnTranscriptState().phase).toBe('completed');
    watcher.syncAfterAcpSpontaneousTurn();

    // 无 backgroundTaskId 的 RUNNING（前台长命令仍在跑），即便随后出现错误顺序也不误判 completed
    watcher.markSpontaneousTurnStart();
    appendFileSync(
      file,
      [
        {
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run build' } }],
        },
        {
          step_index: 5,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          content: 'Running...',
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );
    expect(watcher.peekSpontaneousTurnTranscriptState().phase).toBe('active');
  });

  it('onOpenTurn 返回 false 拒绝开回合时不置 projectingTurn、不推进游标也不空放帧，解禁后正常补放并完成', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-defer-open');
    const events: string[] = [];
    let allowOpen = false;
    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => false,
      hasBackgroundPending: () => true,
      onTaskCompletion: () => {},
      onSubagentMessage: () => {},
      onOpenTurn: () => {
        if (!allowOpen) return false;
        events.push('open');
        return true;
      },
      onThinking: (t) => events.push(`think:${t}`),
      onText: (t) => events.push(`text:${t}`),
      onToolCall: () => events.push('tool'),
      onTurnComplete: () => events.push('done'),
      onInteractionStall: () => {},
    });

    watcher.markPromptTurnStart();
    appendFileSync(
      file,
      [
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          thinking: 'deferred think',
          content: 'DEFERRED_OK',
          tool_calls: [],
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );

    watcher.pollOnce(100);
    expect(watcher.isProjectingTurn).toBe(false);
    expect(watcher.hasConsumedUnseenSteps()).toBe(false);
    expect(events).toEqual([]);

    allowOpen = true;
    watcher.pollOnce(200);
    expect(watcher.isProjectingTurn).toBe(false);
    expect(events).toEqual(['open', 'think:deferred think', 'text:DEFERRED_OK', 'done']);
  });

  it('finishProjectedTurn 结清累计用量并复位 projectingTurn/stalledPlanner，确保下一回合重新触发 onOpenTurn', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-finish-projected');
    const events: string[] = [];
    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => false,
      isBusyOnAcp: () => false,
      hasBackgroundPending: () => true,
      onTaskCompletion: () => {},
      onSubagentMessage: () => {},
      onOpenTurn: () => {
        events.push('open');
        return true;
      },
      onThinking: (t) => events.push(`think:${t}`),
      onText: (t) => events.push(`text:${t}`),
      onToolCall: () => events.push('tool'),
      onTurnComplete: () => events.push('done'),
      onInteractionStall: () => {},
    });

    watcher.markPromptTurnStart();
    appendFileSync(
      file,
      [
        {
          step_index: 1,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          input_tokens: 400,
          cache_read_tokens: 600,
          output_tokens: 100,
          content: '# checkpoint',
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          thought: 'step2',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo ok' } }],
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );

    watcher.pollOnce(100);
    expect(watcher.isProjectingTurn).toBe(true);
    expect(watcher.isWaitingOnStall).toBe(true);
    expect(events).toEqual(['open']);

    const summary = watcher.finishProjectedTurn();
    expect(summary).toMatchObject({
      usage: { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 100, apiCalls: 1 },
    });
    expect(watcher.isProjectingTurn).toBe(false);
    expect(watcher.isWaitingOnStall).toBe(false);

    appendFileSync(
      file,
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'NEXT_TURN_OK',
        tool_calls: [],
      }) + '\n',
      'utf8',
    );
    watcher.pollOnce(200);
    expect(events).toEqual(['open', 'open', 'text:NEXT_TURN_OK', 'done']);
  });

  it('peekWorkflowTaskBindings 在活跃回合内增量探测 run_workflow taskId，排除 run_command 且不推进消费游标', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-wf-peek');
    const windowSteps: number[] = [];
    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      skipPermissions: () => true,
      isBusyOnAcp: () => true,
      hasBackgroundPending: () => true,
      onTaskCompletion: () => {},
      onSubagentMessage: () => {},
      onOpenTurn: () => {},
      onThinking: () => {},
      onText: () => {},
      onToolCall: () => {},
      onTurnWindowSteps: (steps) => {
        for (const s of steps) windowSteps.push(s.stepIndex);
      },
      onTurnComplete: () => {},
      onInteractionStall: () => {},
    });

    // 上一回合遗留的旧 workflow 不得被本回合 peek 捞出
    appendFileSync(
      file,
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'run_workflow', args: { Description: 'Old WF', Script: 'old()' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          content: `Tool is running as a background task with task id: ${sessionId}/task-2\nTask Description: Old WF`,
        }),
      ].join('\n') + '\n',
    );

    watcher.markPromptTurnStart();
    expect(watcher.peekWorkflowTaskBindings()).toEqual([]);

    // 本回合先落盘 planner（含 update_steps + run_workflow + run_command）
    appendFileSync(
      file,
      JSON.stringify({
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'update_steps', args: {} },
          { name: 'run_workflow', args: { Description: 'New WF', ScriptPath: '/tmp/wf.py' } },
          { name: 'run_command', args: { CommandLine: 'npm test' } },
        ],
      }) + '\n',
    );
    expect(watcher.peekWorkflowTaskBindings()).toEqual([]);

    // 随后落盘三个 GENERIC：run_workflow 与 run_command 均转后台，只有 run_workflow 被识别
    appendFileSync(
      file,
      [
        JSON.stringify({ step_index: 11, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'OK' }),
        JSON.stringify({
          step_index: 12,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          content: `Created At: 2026-11-25T13:45:25+08:00\nTool is running as a background task with task id: ${sessionId}/task-12\nTask Description: New WF`,
        }),
        JSON.stringify({
          step_index: 13,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          content: `Tool is running as a background task with task id: ${sessionId}/task-13\nTask Description: New WF`,
        }),
      ].join('\n') + '\n',
    );

    const bindings = watcher.peekWorkflowTaskBindings();
    expect(bindings).toEqual([
      {
        stepId: 'tx_step_12',
        resultStepIndex: 12,
        taskId: `${sessionId}/task-12`,
        isWorkflowCall: true,
        rawInput: { name: 'run_workflow', Description: 'New WF', ScriptPath: '/tmp/wf.py' },
        description: 'New WF',
      },
    ]);

    // 关键不变式：peek 未推进 turnStartOffset/watchOffset，回合末扫描仍能看到全部本轮步骤
    expect(watcher.collectTurnEndRunningTaskIds()).toEqual([
      `${sessionId}/task-12`,
      `${sessionId}/task-13`,
    ]);
    expect(windowSteps).toEqual([10, 11, 12, 13]);
  });

  it('peekSubagentDispatches 在活跃回合内增量探测 invoke_subagent/swarm(add) 且不推进消费游标', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-sub-peek');
    const oldChild = '40000000-0000-4000-8000-000000000001';
    const childA = '40000000-0000-4000-8000-000000000002';
    const childB = '40000000-0000-4000-8000-000000000003';
    const windowSteps: number[] = [];
    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      skipPermissions: () => true,
      isBusyOnAcp: () => true,
      hasBackgroundPending: () => true,
      onTaskCompletion: () => {},
      onSubagentMessage: () => {},
      onOpenTurn: () => {},
      onThinking: () => {},
      onText: () => {},
      onToolCall: () => {},
      onTurnWindowSteps: (steps) => {
        for (const s of steps) windowSteps.push(s.stepIndex);
      },
      onTurnComplete: () => {},
      onInteractionStall: () => {},
    });

    // 上一回合遗留派发不得混入本回合 peek
    appendFileSync(
      file,
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'old', Role: 'Old', TypeName: 'research' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: `{"conversationId":"${oldChild}"}`,
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    watcher.markPromptTurnStart();
    expect(watcher.peekSubagentDispatches()).toEqual([]);

    appendFileSync(
      file,
      [
        JSON.stringify({
          step_index: 10,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            { name: 'invoke_subagent', args: { Prompt: 'audit-a', Role: 'Auditor A', TypeName: 'research' } },
            { name: 'swarm', args: { action: 'add', name: 'worker-b', brief: 'build-b' } },
          ],
        }),
        JSON.stringify({
          step_index: 11,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: `Created the following subagent:\n{\n  "conversationId": "${childA}"\n}`,
        }),
        JSON.stringify({
          step_index: 12,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: `Started worker-b (conversation_id: "${childB}")`,
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    expect(watcher.peekSubagentDispatches()).toEqual([
      {
        resultStepIndex: 11,
        rawInput: { name: 'invoke_subagent', Prompt: 'audit-a', Role: 'Auditor A', TypeName: 'research' },
        childIds: [childA],
      },
      {
        resultStepIndex: 12,
        rawInput: { toolName: 'swarm', action: 'add', name: 'worker-b', brief: 'build-b' },
        childIds: [childB],
      },
    ]);

    // 关键不变式：peek 未推进游标，回合末扫描仍交付本轮全部步骤并抽取相同证据
    watcher.collectTurnEndRunningTaskIds();
    expect(windowSteps).toEqual([10, 11, 12]);
    expect(watcher.turnEndSubagentDispatches().map((d) => d.childIds)).toEqual([[childA], [childB]]);
  });

  it('同回合中段未消费子代理通知后仍有 PLANNER_RESPONSE 时，回合末扫描跨越中段继续绑定后续派发并仅停在尾随通知前', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-midturn-sub-notify');
    const child1 = '51000000-0000-4000-8000-000000000001';
    const child2 = '51000000-0000-4000-8000-000000000002';
    const windowSteps: number[] = [];
    const pollEvents: string[] = [];
    let busy = true;
    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => busy,
      hasBackgroundPending: () => true,
      isSubagentMessageConsumed: () => false,
      onTaskCompletion: () => {},
      onSubagentMessage: (msg) => pollEvents.push(`sub:${msg.childId}`),
      onOpenTurn: () => pollEvents.push('open'),
      onThinking: () => {},
      onText: (t) => pollEvents.push(`text:${t}`),
      onToolCall: () => pollEvents.push('tool'),
      onTurnWindowSteps: (steps) => {
        for (const s of steps) windowSteps.push(s.stepIndex);
      },
      onTurnComplete: () => pollEvents.push('done'),
      onInteractionStall: () => {},
    });

    watcher.markPromptTurnStart();
    appendFileSync(
      file,
      [
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'r1', Role: 'R1', TypeName: 'research' } }],
        },
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `{"conversationId":"${child1}"}` },
        {
          step_index: 3,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${child1} content=midterm-done\n</SYSTEM_MESSAGE>`,
        },
        {
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'r2', Role: 'R2', TypeName: 'research' } }],
        },
        { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `{"conversationId":"${child2}"}` },
        { step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'WAIT_R2', tool_calls: [] },
        {
          step_index: 7,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${child2} content=trailing-done\n</SYSTEM_MESSAGE>`,
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );

    watcher.collectTurnEndRunningTaskIds();
    expect(windowSteps).toEqual([1, 2, 3, 4, 5, 6]);
    expect(watcher.turnEndSubagentDispatches().map((d) => d.childIds)).toEqual([[child1], [child2]]);

    busy = false;
    watcher.pollOnce(1_000);
    expect(pollEvents).toEqual([`sub:${child2}`]);
  });

  it('scanTurnWindow 遇到终结空工具 PLANNER_RESPONSE 后再出现的 SYSTEM_MESSAGE 立即截断，绝不跨过下一回合助手回复', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-terminal-boundary');
    const child1 = '52000000-0000-4000-8000-000000000001';
    const child2 = '52000000-0000-4000-8000-000000000002';
    const windowSteps: number[] = [];
    const pollEvents: string[] = [];
    let busy = true;
    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => busy,
      hasBackgroundPending: () => true,
      isSubagentMessageConsumed: () => false,
      onTaskCompletion: () => {},
      onSubagentMessage: (msg) => pollEvents.push(`sub:${msg.childId}`),
      onOpenTurn: () => pollEvents.push('open'),
      onThinking: () => {},
      onText: (t) => pollEvents.push(`text:${t}`),
      onToolCall: () => {},
      onTurnWindowSteps: (steps) => {
        for (const s of steps) windowSteps.push(s.stepIndex);
      },
      onTurnComplete: () => pollEvents.push('done'),
      onInteractionStall: () => {},
    });

    // Turn 1 刚写完终结 PLANNER，尾随的 SYSTEM_MESSAGE(child1) 与下一回合最终回复已抢先落盘
    watcher.markPromptTurnStart();
    appendFileSync(
      file,
      [
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'TURN1_END', tool_calls: [] },
        {
          step_index: 2,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${child1} content=child1-done\n</SYSTEM_MESSAGE>`,
        },
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'NEXT_TURN_FINAL', tool_calls: [] },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );

    watcher.collectTurnEndRunningTaskIds();
    expect(windowSteps).toEqual([1]);
    busy = false;
    watcher.pollOnce(1_000);
    expect(pollEvents).toEqual([`sub:${child1}`, 'open', 'text:NEXT_TURN_FINAL', 'done']);

    // ACP 自起接续回合收口 syncAfterAcpSpontaneousTurn：同样不能跨过终结 PLANNER 后的新通知与下一回合用量
    windowSteps.length = 0;
    pollEvents.length = 0;
    busy = true;
    watcher.markSpontaneousTurnStart();
    appendFileSync(
      file,
      [
        { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 100, output_tokens: 20, content: 'SPONT_END', tool_calls: [] },
        {
          step_index: 5,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${child2} content=child2-done\n</SYSTEM_MESSAGE>`,
        },
        { step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 900, output_tokens: 50, content: 'TURN3_FINAL', tool_calls: [] },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );

    const sync = watcher.syncAfterAcpSpontaneousTurn();
    expect(windowSteps).toEqual([4]);
    expect(sync.usage).toMatchObject({ inputTokens: 100, outputTokens: 20 });

    busy = false;
    watcher.pollOnce(2_000);
    expect(pollEvents).toEqual([`sub:${child2}`, 'open', 'text:TURN3_FINAL', 'done']);
  });

  it('collectTurnWindowEvents 透传 msg 给 isSubagentMessageConsumed，且重绑扫描不回卷 watchOffset 也不重放旧步', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-window-no-rewind');
    const child1 = '53000000-0000-4000-8000-000000000001';
    const consumedTexts = new Set(['[Swarm #1] from worker']);
    const receivedMsgs: Array<string | undefined> = [];
    const windowStepBatches: number[][] = [];
    const pollEvents: string[] = [];
    let busy = true;

    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => busy,
      hasBackgroundPending: () => true,
      isSubagentMessageConsumed: (_id, msg) => {
        receivedMsgs.push(msg?.text);
        return msg?.text !== undefined && consumedTexts.has(msg.text);
      },
      onTaskCompletion: () => {},
      onSubagentMessage: (msg) => pollEvents.push(`sub:${msg.text}`),
      onOpenTurn: () => {},
      onThinking: () => {},
      onText: () => {},
      onToolCall: () => {},
      onTurnWindowSteps: (steps) => windowStepBatches.push(steps.map((s) => s.stepIndex)),
      onTurnComplete: () => {},
      onInteractionStall: () => {},
    });

    watcher.markPromptTurnStart();
    appendFileSync(
      file,
      [
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [], content: 'w1' },
      ].map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );
    watcher.collectTurnEndRunningTaskIds();
    expect(windowStepBatches.at(-1)).toEqual([1]);

    // 转录末尾先消费第 1 波通知使 watchOffset 前进，再于自起回合开始时前进 turnStartOffset
    appendFileSync(
      file,
      JSON.stringify({
        step_index: 2,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${child1} content=[Swarm #1] from worker\n</SYSTEM_MESSAGE>`,
      }) + '\n',
      'utf8',
    );
    busy = false;
    watcher.pollOnce(1_000);
    expect(pollEvents).toEqual(['sub:[Swarm #1] from worker']);

    busy = true;
    watcher.markSpontaneousTurnStart();
    appendFileSync(
      file,
      [
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [], content: 'w2' },
        {
          step_index: 4,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${child1} content=[Swarm #2] from worker\n</SYSTEM_MESSAGE>`,
        },
      ].map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );

    watcher.collectTurnEndRunningTaskIds({ stopOnSubagentNotify: true });
    expect(receivedMsgs).toContain('[Swarm #2] from worker');
    expect(windowStepBatches.at(-1)).toEqual([3]);

    // 同一回合再次迟到扫描（stopOnSubagentNotify）不得回放 step 3 也不得回卷 watchOffset
    watcher.collectTurnEndRunningTaskIds({ stopOnSubagentNotify: true });
    expect(windowStepBatches.at(-1)).toEqual([]);

    busy = false;
    watcher.pollOnce(2_000);
    expect(pollEvents).toEqual(['sub:[Swarm #1] from worker', 'sub:[Swarm #2] from worker']);
  });

  it('peekSubagentDispatches 支持 GENERIC 先于 PLANNER 乱序落盘，并在切文件与转录开回合同步过滤历史步骤', () => {
    const { geminiDir, sessionId } = makeTranscriptFile('sess-peek-migration');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs');
    const shortFile = join(logsDir, 'transcript.jsonl');
    const fullFile = join(logsDir, 'transcript_full.jsonl');
    // 先删掉默认空 transcript_full.jsonl，模拟从 transcript.jsonl 起跑
    rmSync(fullFile, { force: true });

    const oldChild = '54000000-0000-4000-8000-000000000000';
    const childA = '54000000-0000-4000-8000-000000000001';
    const childB = '54000000-0000-4000-8000-000000000002';
    const childTurn2 = '54000000-0000-4000-8000-000000000003';

    const historyLines = [
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'old', Role: 'Old', TypeName: 'research' } }],
      }),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `{"conversationId":"${oldChild}"}` }),
    ];
    writeFileSync(shortFile, historyLines.join('\n') + '\n', 'utf8');

    let watcher!: AntigravityTranscriptWatcher;
    const turn2PeekAtTool: string[][] = [];
    let busy = true;
    watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => busy,
      hasBackgroundPending: () => true,
      onTaskCompletion: () => {},
      onSubagentMessage: () => {},
      onOpenTurn: () => true,
      onThinking: () => {},
      onText: () => {},
      onToolCall: () => {
        turn2PeekAtTool.push(watcher.peekSubagentDispatches().flatMap((d) => d.childIds));
      },
      onTurnComplete: () => {},
      onInteractionStall: () => {},
    });

    watcher.markPromptTurnStart();

    // 回合中从 transcript.jsonl 切换到包含历史的 transcript_full.jsonl，且 GENERIC(12) 先于 PLANNER(10) 落盘
    writeFileSync(
      fullFile,
      [
        ...historyLines,
        JSON.stringify({ step_index: 12, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `{"conversationId":"${childB}"}` }),
        JSON.stringify({
          step_index: 10,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            { name: 'invoke_subagent', args: { Prompt: 'a', Role: 'A', TypeName: 'research' } },
            { name: 'invoke_subagent', args: { Prompt: 'b', Role: 'B', TypeName: 'research' } },
          ],
        }),
        JSON.stringify({ step_index: 11, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `{"conversationId":"${childA}"}` }),
      ].join('\n') + '\n',
      'utf8',
    );

    expect(watcher.peekSubagentDispatches().map((d) => [d.resultStepIndex, d.childIds])).toEqual([
      [11, [childA]],
      [12, [childB]],
    ]);

    watcher.collectTurnEndRunningTaskIds();
    // 回合 2 通过 pollOnce 开起转录投影回合时，重锚 peek 游标：既保留开场步骤(20->21)也不回流 Turn 1 的 childA/childB
    appendFileSync(
      fullFile,
      [
        {
          step_index: 20,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'turn2', Role: 'T2', TypeName: 'research' } }],
        },
        { step_index: 21, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `{"conversationId":"${childTurn2}"}` },
      ].map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );
    busy = false;
    watcher.pollOnce(1_000);
    expect(turn2PeekAtTool[0]).toEqual([childTurn2]);
  });

  it('scanTurnWindow 对终结 PLANNER 后的未消费 subagentFailure 与同窗新起 taskCompletion 立即截断，且不拦截已消费失败通知', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-failure-and-window-task');
    const failedChild = '55000000-0000-4000-8000-000000000001';
    const consumedFailures = new Set<string>();
    const windowSteps: number[] = [];
    const pollEvents: string[] = [];
    let busy = true;

    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => busy,
      hasBackgroundPending: () => true,
      isSubagentMessageConsumed: () => false,
      isSubagentFailureConsumed: (failure) => consumedFailures.has(failure.childId),
      onTaskCompletion: (task) => pollEvents.push(`task:${task.taskId}`),
      onSubagentMessage: () => {},
      onSubagentFailure: (failure) => pollEvents.push(`fail:${failure.childId}`),
      onOpenTurn: () => pollEvents.push('open'),
      onThinking: () => {},
      onText: (t) => pollEvents.push(`text:${t}`),
      onToolCall: () => {},
      onTurnWindowSteps: (steps) => {
        for (const s of steps) windowSteps.push(s.stepIndex);
      },
      onTurnComplete: () => pollEvents.push('done'),
      onInteractionStall: () => {},
    });

    watcher.markPromptTurnStart();
    appendFileSync(
      file,
      [
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'TURN1_END', tool_calls: [] },
        {
          step_index: 2,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=system content=The subagent Swarm Worker (coder) (worker) with id "${failedChild}" encountered an error and has either stopped or failed to start execution: crashed\n</SYSTEM_MESSAGE>`,
        },
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'AFTER_FAILURE_TURN', tool_calls: [] },
      ].map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );

    expect(watcher.peekSpontaneousTurnTranscriptState()).toMatchObject({ phase: 'completed' });
    watcher.collectTurnEndRunningTaskIds({ stopOnSubagentNotify: true });
    expect(windowSteps).toEqual([1]);

    busy = false;
    watcher.pollOnce(1_000);
    expect(pollEvents).toEqual([`fail:${failedChild}`, 'open', 'text:AFTER_FAILURE_TURN', 'done']);

    // 已消费的 subagentFailure 中段出现时不阻断后续同轮步骤，而同窗刚 RUNNING 的后台命令结束后若已落盘下轮则截断保留
    consumedFailures.add(failedChild);
    windowSteps.length = 0;
    pollEvents.length = 0;
    busy = true;
    watcher.markSpontaneousTurnStart();
    appendFileSync(
      file,
      [
        {
          step_index: 4,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=system content=The subagent Swarm Worker (coder) (worker) with id "${failedChild}" encountered an error and has either stopped or failed to start execution: crashed\n</SYSTEM_MESSAGE>`,
        },
        { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${sessionId}/task-99` },
        { step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'SPONT_TASK_WAIT', tool_calls: [] },
        {
          step_index: 7,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${sessionId}/task-99 content=Task id "${sessionId}/task-99" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
        },
        { step_index: 8, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'AFTER_TASK_TURN', tool_calls: [] },
      ].map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );

    // 即便适配器 isTaskActive 返回 false（新 task 尚未 promote 进 byTask），windowRunningTasks 仍截断在 step 7 前
    watcher.syncAfterAcpSpontaneousTurn(() => false);
    expect(windowSteps).toEqual([4, 5, 6]);

    busy = false;
    watcher.pollOnce(2_000);
    expect(pollEvents).toEqual([`task:${sessionId}/task-99`, 'open', 'text:AFTER_TASK_TURN', 'done']);
  });

  it('切文件保留步号去重并重定扫描偏移；stalledPlanner 延后开回合时仍保留首步 peek 锚点', () => {
    const { geminiDir, sessionId } = makeTranscriptFile('sess-migrate-and-stalled-anchor');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs');
    const shortFile = join(logsDir, 'transcript.jsonl');
    const fullFile = join(logsDir, 'transcript_full.jsonl');
    rmSync(fullFile, { force: true });

    const turn1Lines = [
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 500, output_tokens: 90, content: 'TURN1', tool_calls: [] }),
    ];
    writeFileSync(shortFile, turn1Lines.join('\n') + '\n', 'utf8');

    const windowSteps: number[] = [];
    let busy = true;
    const childStalled = '56000000-0000-4000-8000-000000000001';
    let watcher!: AntigravityTranscriptWatcher;
    const stalledPeekResults: string[][] = [];

    watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => false,
      isBusyOnAcp: () => busy,
      hasBackgroundPending: () => true,
      onTaskCompletion: () => {},
      onSubagentMessage: () => {},
      onOpenTurn: () => true,
      onThinking: () => {},
      onText: () => {},
      onToolCall: () => {
        stalledPeekResults.push(watcher.peekSubagentDispatches().flatMap((d) => d.childIds));
      },
      onTurnWindowSteps: (steps) => {
        for (const s of steps) windowSteps.push(s.stepIndex);
      },
      onTurnComplete: () => {},
      onInteractionStall: () => {},
    });

    // Turn 1 在 shortFile 起跑并结束，watchOffset 停在 shortFile 末尾 (maxSeenStepIndex = 1)
    watcher.markPromptTurnStart();
    appendFileSync(shortFile, JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 300, output_tokens: 20, content: 'T1_B', tool_calls: [] }) + '\n', 'utf8');
    watcher.collectTurnEndRunningTaskIds();
    expect(windowSteps).toEqual([2]);

    // Turn 2 自起回合切换到包含完全不同前缀字节布局的 transcript_full.jsonl：不重放 step 1/2，也不重算 Turn 1 用量
    windowSteps.length = 0;
    watcher.markSpontaneousTurnStart();
    writeFileSync(
      fullFile,
      [
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 500, output_tokens: 90, content: 'EXPANDED_HISTORY_PREFIX_PADDING_FOR_OFFSET_MISMATCH', tool_calls: [] }),
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 300, output_tokens: 20, content: 'T1_B_EXPANDED', tool_calls: [] }),
        JSON.stringify({ step_index: 3, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', input_tokens: 40 }),
        JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 60, output_tokens: 15, content: 'TURN2_ONLY', tool_calls: [] }),
      ].join('\n') + '\n',
      'utf8',
    );
    const sync = watcher.syncAfterAcpSpontaneousTurn();
    expect(windowSteps).toEqual([3, 4]);
    expect(sync.usage).toMatchObject({ inputTokens: 100, outputTokens: 15 });

    // 非 yolo 下 step 10 进入 stalledPlanner（尚未 ensureTurnOpen），step 11 GENERIC 到来冲刷开回合：仍可精确 peek 到 childStalled
    appendFileSync(
      fullFile,
      JSON.stringify({
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'stalled', Role: 'S', TypeName: 'research' } }],
      }) + '\n',
      'utf8',
    );
    busy = false;
    watcher.pollOnce(1_000);
    expect(watcher.isWaitingOnStall).toBe(true);
    expect(watcher.isProjectingTurn).toBe(false);

    appendFileSync(
      fullFile,
      JSON.stringify({ step_index: 11, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `{"conversationId":"${childStalled}"}` }) + '\n',
      'utf8',
    );
    watcher.pollOnce(1_200);
    expect(stalledPeekResults[0]).toEqual([childStalled]);
  });

  it('终结 PLANNER 后尾随已消费 subagentFailure 与 USER_INPUT 时 peek 仍判 completed；stopOnSubagentNotify 在新落盘 taskCompletion 处截断', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-tail-consumed-and-late-task');
    const failedChild = '57000000-0000-4000-8000-000000000001';
    const childLate = '57000000-0000-4000-8000-000000000002';
    const windowSteps: number[] = [];
    const pollEvents: string[] = [];
    let busy = true;

    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => busy,
      hasBackgroundPending: () => true,
      isSubagentMessageConsumed: () => false,
      isSubagentFailureConsumed: () => true,
      onTaskCompletion: (task) => pollEvents.push(`task:${task.taskId}`),
      onSubagentMessage: () => {},
      onSubagentFailure: () => {},
      onOpenTurn: () => pollEvents.push('open'),
      onThinking: () => {},
      onText: (t) => pollEvents.push(`text:${t}`),
      onToolCall: () => {},
      onTurnWindowSteps: (steps) => {
        for (const s of steps) windowSteps.push(s.stepIndex);
      },
      onTurnComplete: () => pollEvents.push('done'),
      onInteractionStall: () => {},
    });

    watcher.markSpontaneousTurnStart();
    appendFileSync(
      file,
      [
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'TURN_DONE', tool_calls: [] },
        {
          step_index: 2,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=system content=The subagent Swarm Worker (coder) (worker) with id "${failedChild}" encountered an error and has either stopped or failed to start execution: crashed\n</SYSTEM_MESSAGE>`,
        },
        { step_index: 3, source: 'USER', type: 'USER_INPUT', status: 'DONE', content: 'ignored user line' },
      ].map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );
    expect(watcher.peekSpontaneousTurnTranscriptState()).toMatchObject({ phase: 'completed' });

    // 回合末空扫描后，迟到落盘 GENERIC(childLate) + GENERIC(RUNNING, task-8) + 新落盘 taskCompletion + 下轮回复
    watcher.markPromptTurnStart();
    watcher.collectTurnEndRunningTaskIds();
    windowSteps.length = 0;
    appendFileSync(
      file,
      [
        {
          step_index: 10,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            { name: 'invoke_subagent', args: { Prompt: 'late', Role: 'L', TypeName: 'research' } },
            { name: 'run_command', args: { CommandLine: 'sleep 1' } },
          ],
        },
        { step_index: 11, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `{"conversationId":"${childLate}"}` },
        { step_index: 12, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${sessionId}/task-8` },
        {
          step_index: 13,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${sessionId}/task-8 content=Task id "${sessionId}/task-8" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
        },
        { step_index: 14, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'TURN2_AFTER_LATE_TASK', tool_calls: [] },
      ].map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );

    watcher.collectTurnEndRunningTaskIds({ stopOnSubagentNotify: true });
    expect(windowSteps).toEqual([10, 11, 12]);
    expect(watcher.turnEndSubagentDispatches().map((d) => d.childIds)).toEqual([[childLate]]);

    busy = false;
    watcher.pollOnce(1_000);
    expect(pollEvents).toEqual([`task:${sessionId}/task-8`, 'open', 'text:TURN2_AFTER_LATE_TASK', 'done']);
  });

  it('pollOnce 活跃投影回合内切文件保留 turnMinStepIndex / peekMinStepIndex 并迁移 turnStartOffset', () => {
    const { geminiDir, sessionId } = makeTranscriptFile('sess-poll-midturn-switch');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs');
    const shortFile = join(logsDir, 'transcript.jsonl');
    const fullFile = join(logsDir, 'transcript_full.jsonl');
    rmSync(fullFile, { force: true });

    const childActive = '58000000-0000-4000-8000-000000000001';
    const historyLines = [
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'OLD', tool_calls: [] }),
    ];
    writeFileSync(shortFile, historyLines.join('\n') + '\n', 'utf8');

    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => false,
      hasBackgroundPending: () => true,
      onTaskCompletion: () => {},
      onSubagentMessage: () => {},
      onOpenTurn: () => true,
      onThinking: () => {},
      onText: () => {},
      onToolCall: () => {},
      onTurnComplete: () => {},
      onInteractionStall: () => {},
    });

    watcher.markPromptTurnStart();
    // 在 shortFile 上开启投影回合（step 10 尚未落盘 step 11）
    const step10 = JSON.stringify({
      step_index: 10,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'mid-switch', Role: 'M', TypeName: 'research' } }],
    });
    appendFileSync(shortFile, step10 + '\n', 'utf8');
    watcher.pollOnce(1_000);
    expect(watcher.isProjectingTurn).toBe(true);
    expect(watcher.peekSubagentDispatches()).toEqual([]);

    // 投影回合进行中切换到字节布局不同的 fullFile，并追加 step 11
    writeFileSync(
      fullFile,
      [
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'OLD_EXPANDED_PADDING_FOR_OFFSET_SHIFT', tool_calls: [] }),
        step10,
        JSON.stringify({ step_index: 11, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `{"conversationId":"${childActive}"}` }),
      ].join('\n') + '\n',
      'utf8',
    );
    watcher.pollOnce(1_200);
    expect(watcher.peekSubagentDispatches().map((d) => d.childIds)).toEqual([[childActive]]);

    watcher.collectTurnEndRunningTaskIds();
    expect(watcher.turnEndSubagentDispatches().map((d) => d.childIds)).toEqual([[childActive]]);
  });

  it('同文件截断重锚按步号过滤历史步骤与用量；未知 MODEL 步骤与畸形行维持 fail-safe active', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-truncate-and-unknown-tail');
    const windowSteps: number[] = [];
    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => true,
      hasBackgroundPending: () => true,
      onTaskCompletion: () => {},
      onSubagentMessage: () => {},
      onOpenTurn: () => true,
      onThinking: () => {},
      onText: () => {},
      onToolCall: () => {},
      onTurnWindowSteps: (steps) => {
        for (const s of steps) windowSteps.push(s.stepIndex);
      },
      onTurnComplete: () => {},
      onInteractionStall: () => {},
    });

    // Turn 1 写入很长的历史步骤
    watcher.markPromptTurnStart();
    appendFileSync(
      file,
      [
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 900, output_tokens: 80, content: 'A'.repeat(400), tool_calls: [] }),
      ].join('\n') + '\n',
      'utf8',
    );
    watcher.collectTurnEndRunningTaskIds();
    expect(windowSteps).toEqual([1]);

    // Turn 2 启动后，同一文件被重写截短（总字节小于 watchOffset），含压缩后历史 step 1 + 新回合 step 2
    windowSteps.length = 0;
    watcher.markSpontaneousTurnStart();
    writeFileSync(
      file,
      [
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 900, output_tokens: 80, content: 'SHORT', tool_calls: [] }),
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 50, output_tokens: 10, content: 'T2', tool_calls: [] }),
      ].join('\n') + '\n',
      'utf8',
    );
    expect(watcher.peekSpontaneousTurnTranscriptState()).toMatchObject({ phase: 'completed' });
    const sync = watcher.syncAfterAcpSpontaneousTurn();
    expect(windowSteps).toEqual([2]);
    expect(sync.usage).toMatchObject({ inputTokens: 50, outputTokens: 10 });

    // 终结 PLANNER 后出现未知 MODEL 步骤或畸形 JSON 行：不得静默判 completed，也不得抛错
    watcher.markSpontaneousTurnStart();
    appendFileSync(
      file,
      [
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'DONE3', tool_calls: [] }),
        JSON.stringify({ step_index: 4, source: 'MODEL', type: 'FUTURE_ACTIVE_STEP', status: 'RUNNING' }),
      ].join('\n') + '\n',
      'utf8',
    );
    expect(watcher.peekSpontaneousTurnTranscriptState()).toMatchObject({ phase: 'active' });

    watcher.markSpontaneousTurnStart();
    appendFileSync(
      file,
      [
        JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'DONE5', tool_calls: [] }),
        '{malformed json line',
      ].join('\n') + '\n',
      'utf8',
    );
    expect(watcher.peekSpontaneousTurnTranscriptState()).toMatchObject({ phase: 'active' });
  });

  it('stopOnSubagentNotify 借助 matchesUnboundSubagentDispatch 跨越中段通知绑定后半程派发，且仍截断终结后通知', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-stop-lookahead');
    const child1 = '59000000-0000-4000-8000-000000000001';
    const child2 = '59000000-0000-4000-8000-000000000002';
    const windowSteps: number[] = [];
    const pollEvents: string[] = [];
    let busy = true;

    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => busy,
      hasBackgroundPending: () => true,
      isSubagentMessageConsumed: () => false,
      isTaskActive: () => false,
      matchesUnboundSubagentDispatch: (ev) => ev.childIds.includes(child2),
      onTaskCompletion: (task) => pollEvents.push(`task:${task.taskId}`),
      onSubagentMessage: (msg) => pollEvents.push(`sub:${msg.childId}`),
      onOpenTurn: () => pollEvents.push('open'),
      onThinking: () => {},
      onText: (t) => pollEvents.push(`text:${t}`),
      onToolCall: () => {},
      onTurnWindowSteps: (steps) => {
        for (const s of steps) windowSteps.push(s.stepIndex);
      },
      onTurnComplete: () => pollEvents.push('done'),
      onInteractionStall: () => {},
    });

    watcher.markPromptTurnStart();
    appendFileSync(
      file,
      [
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'first', Role: 'F', TypeName: 'research' } }] },
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `{"conversationId":"${child1}"}` },
        { step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] sender=${child1} content=mid-sub-done\n</SYSTEM_MESSAGE>` },
      ].map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );
    // 回合末仅落盘到 step 3 时，先停在 step 3 前
    watcher.collectTurnEndRunningTaskIds();
    expect(windowSteps).toEqual([1, 2]);
    windowSteps.length = 0;

    // 迟到落盘 Turn 1 后半程（step 4..6）与 Turn 2（step 7..8）
    appendFileSync(
      file,
      [
        { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'second', Role: 'S', TypeName: 'research' } }] },
        { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `{"conversationId":"${child2}"}` },
        { step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'TURN1_END', tool_calls: [] },
        { step_index: 7, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] sender=${child2} content=after-turn1\n</SYSTEM_MESSAGE>` },
        { step_index: 8, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'TURN2_ONLY', tool_calls: [] },
      ].map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );

    watcher.collectTurnEndRunningTaskIds({ stopOnSubagentNotify: true });
    expect(windowSteps).toEqual([3, 4, 5, 6]);
    expect(watcher.turnEndSubagentDispatches().map((d) => d.childIds)).toEqual([[child1], [child2]]);

    busy = false;
    watcher.pollOnce(1_000);
    expect(pollEvents).toEqual([`sub:${child2}`, 'open', 'text:TURN2_ONLY', 'done']);
  });

  it('单回合多波次 ACP 交付证据确认中段空工具 PLANNER→SYSTEM_MESSAGE 属同回合，不提前截断且仍严格保护下回合', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-multiwave-acp-evidence');
    const child1 = '60000000-0000-4000-8000-000000000001';
    const child2 = '60000000-0000-4000-8000-000000000002';
    const windowSteps: number[] = [];
    const pollEvents: string[] = [];
    let busy = true;

    const acpText = 'WAIT_WAVE_1\n\nFINAL_WAVE_2_REPORT';
    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => busy,
      hasBackgroundPending: () => true,
      isSubagentMessageConsumed: () => false,
      getAcpTurnEvidence: () => ({
        textTail: acpText,
        textNonWsLen: acpText.replace(/\s+/g, '').length,
        toolCallCount: 2,
      }),
      onTaskCompletion: () => {},
      onSubagentMessage: (msg) => pollEvents.push(`sub:${msg.childId}`),
      onOpenTurn: () => pollEvents.push('open'),
      onThinking: () => {},
      onText: (t) => pollEvents.push(`text:${t}`),
      onToolCall: () => {},
      onTurnWindowSteps: (steps) => {
        for (const s of steps) windowSteps.push(s.stepIndex);
      },
      onTurnComplete: () => pollEvents.push('done'),
      onInteractionStall: () => {},
    });

    watcher.markPromptTurnStart();
    appendFileSync(
      file,
      [
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'audit', Role: 'Auditor', TypeName: 'self' } }] },
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `{"conversationId":"${child1}"}` },
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'WAIT_WAVE_1', tool_calls: [] },
        { step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] sender=${child1} content=wave-1-audit-ok\n</SYSTEM_MESSAGE>` },
        { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: { Path: '/repo/a.ts' } }] },
        { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'file content' },
        { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'FINAL_WAVE_2_REPORT', tool_calls: [] },
        // 回合后新落盘的 Turn 2 通知与回复：仍必须被截断保留给尾随器
        { step_index: 8, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] sender=${child2} content=turn2-notify\n</SYSTEM_MESSAGE>` },
        { step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'TURN2_ONLY', tool_calls: [] },
      ].map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );

    watcher.collectTurnEndRunningTaskIds();
    expect(windowSteps).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(watcher.turnEndSubagentDispatches().map((d) => d.childIds)).toEqual([[child1]]);

    // drainUnreadTailSteps 同步捞出 step 8/9 且推进游标，后续 pollOnce 不再重复消费
    const drained = watcher.drainUnreadTailSteps();
    expect(drained.map((s) => s.stepIndex)).toEqual([8, 9]);
    busy = false;
    watcher.pollOnce(1_000);
    expect(pollEvents).toEqual([]);
  });

  it('相同短尾文在后继回合重复出现时按累计非空白字符长度拦截，绝不误吞下一回合', () => {
    const { geminiDir, file, sessionId } = makeTranscriptFile('sess-repeat-short-tail');
    const child1 = '61000000-0000-4000-8000-000000000001';
    const windowSteps: number[] = [];
    const pollEvents: string[] = [];
    let busy = true;

    const watcher = new AntigravityTranscriptWatcher({
      sessionId: () => sessionId,
      cwd: '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir],
      skipPermissions: () => true,
      isBusyOnAcp: () => busy,
      hasBackgroundPending: () => true,
      isSubagentMessageConsumed: () => false,
      getAcpTurnEvidence: () => ({
        textTail: 'OK',
        textNonWsLen: 2,
        toolCallCount: 0,
      }),
      onTaskCompletion: () => {},
      onSubagentMessage: (msg) => pollEvents.push(`sub:${msg.childId}`),
      onOpenTurn: () => pollEvents.push('open'),
      onThinking: () => {},
      onText: (t) => pollEvents.push(`text:${t}`),
      onToolCall: () => {},
      onTurnWindowSteps: (steps) => {
        for (const s of steps) windowSteps.push(s.stepIndex);
      },
      onTurnComplete: () => pollEvents.push('done'),
      onInteractionStall: () => {},
    });

    watcher.markPromptTurnStart();
    appendFileSync(
      file,
      [
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'OK', tool_calls: [] },
        { step_index: 2, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] sender=${child1} content=late\n</SYSTEM_MESSAGE>` },
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'OK', tool_calls: [] },
      ].map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );

    watcher.collectTurnEndRunningTaskIds();
    expect(windowSteps).toEqual([1]);

    busy = false;
    watcher.pollOnce(1_000);
    expect(pollEvents).toEqual([`sub:${child1}`, 'open', 'text:OK', 'done']);
  });

  it('parseAntigravityTranscriptStep 为 subagentMessage / subagentFailure 附着协议头时间戳并忽略正文 timestamp=', () => {
    const c1 = '62000000-0000-4000-8000-000000000001';
    const msgStep = parseAntigravityTranscriptStep(
      JSON.stringify({
        step_index: 13,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-27T01:48:06Z sender=${c1} priority=MESSAGE_PRIORITY_HIGH content=body mentions timestamp=2000-01-01T00:00:00Z\n</SYSTEM_MESSAGE>`,
      }),
    );
    expect(msgStep?.kind).toBe('system');
    if (msgStep?.kind === 'system') {
      expect(msgStep.subagentMessage?.childId).toBe(c1);
      expect(subagentMessageTimestampOf(msgStep.subagentMessage)).toBe('2026-11-27T01:48:06Z');
    }

    const failStep = parseAntigravityTranscriptStep(
      JSON.stringify({
        step_index: 14,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-27T01:49:00Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Auditor with id "${c1}" encountered an error and has either stopped or failed to start execution: rate limit\n</SYSTEM_MESSAGE>`,
      }),
    );
    expect(failStep?.kind).toBe('system');
    if (failStep?.kind === 'system' && failStep.subagentFailure) {
      expect(subagentFailureHandledKey(failStep.subagentFailure)).toContain('2026-11-27T01:49:00Z');
    }
  });
});
