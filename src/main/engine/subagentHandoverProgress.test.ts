import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { SubagentTranscriptEntry, UnifiedMessage } from '@shared/types';
import {
  computeUnfinishedSubagentBudgets,
  enrichAntigravityUnfinishedSubagentProgress,
  formatUnfinishedSubagentProgress,
  isUnfinishedSubagentCard,
  SUBAGENT_HANDOVER_TOTAL_MAX_CHARS,
} from './subagentHandoverProgress';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSubagentCard(overrides: Partial<Extract<UnifiedMessage, { kind: 'tool_call' }>> = {}): Extract<UnifiedMessage, { kind: 'tool_call' }> {
  return {
    kind: 'tool_call',
    id: 'tc-sub-1',
    turnId: 1,
    toolCallId: 'call-sub-1',
    title: 'Codebase Researcher',
    toolKind: 'task',
    status: 'failed',
    createdAt: 1,
    content: {
      taskPrompt: 'Inspect auth failover flow and report edge cases.',
      subagent: {
        name: 'Codebase Researcher',
        transcriptIds: ['a1b2c3d4-0000-4000-8000-000000000001'],
      },
    },
    ...overrides,
  };
}

describe('subagentHandoverProgress', () => {
  it('未完成子代理卡输出目标与尾部进度（过滤 think、合并工具报错并裁剪旧步骤），已完成卡返回 undefined', () => {
    const entries: SubagentTranscriptEntry[] = [
      { seq: 1, ts: 1, kind: 'think', text: 'internal secret reasoning' },
      { seq: 2, ts: 2, kind: 'tool_call', toolCallId: 'c1', toolName: 'read_file', toolKind: 'read', text: 'src/a.ts' },
      { seq: 3, ts: 3, kind: 'tool_result', toolCallId: 'c1', ok: true, output: 'ok' },
      { seq: 4, ts: 4, kind: 'tool_call', toolCallId: 'c2', toolName: 'run_command', toolKind: 'execute', text: 'npm test' },
      { seq: 5, ts: 5, kind: 'tool_result', toolCallId: 'c2', ok: false, output: 'FAIL test/x.test.ts' },
      { seq: 6, ts: 6, kind: 'text', text: 'Found root cause in commandCausality.ts' },
    ];
    const failed = makeSubagentCard({
      status: 'failed',
      content: {
        taskPrompt: 'Audit race failover',
        progress: { transcript: entries },
      },
    });

    expect(isUnfinishedSubagentCard(failed)).toBe(true);
    const formatted = formatUnfinishedSubagentProgress(failed);
    expect(formatted).toContain('子代理目标：Audit race failover');
    expect(formatted).toContain('[read_file] src/a.ts');
    expect(formatted).toContain('[run_command] npm test（失败） → FAIL test/x.test.ts');
    expect(formatted).toContain('[阶段输出] Found root cause in commandCausality.ts');
    expect(formatted).not.toContain('internal secret reasoning');

    // 超过单卡预算时优先保留尾部最新步骤并标注已省略步数
    const compact = formatUnfinishedSubagentProgress(failed, { maxChars: 95 });
    expect(compact).toContain('此前已执行');
    expect(compact).toContain('Found root cause in commandCausality.ts');

    // 仅 progress.line 时仍携带最近进度
    const lineOnly = makeSubagentCard({
      status: 'in_progress',
      content: {
        taskPrompt: 'Scan logs',
        progress: { line: 'Reading acp-server.log' },
      },
    });
    expect(formatUnfinishedSubagentProgress(lineOnly)).toContain('子代理最近进度：Reading acp-server.log');

    // 已正常完成且非回执的子代理卡返回 undefined（不改变既有历史种子格式）
    const completed = makeSubagentCard({
      status: 'completed',
      content: {
        text: 'Final summary',
        taskPrompt: 'Audit race failover',
        progress: { transcript: entries },
      },
    });
    expect(isUnfinishedSubagentCard(completed)).toBe(false);
    expect(formatUnfinishedSubagentProgress(completed)).toBeUndefined();

    // 仅派发回执（completed + receipt:true）视为未完成，携带目标与进度
    const receiptOnly = makeSubagentCard({
      status: 'completed',
      content: {
        receipt: true,
        taskPrompt: 'Long running scan',
        progress: { line: 'Step 4 / 10' },
      },
    });
    expect(isUnfinishedSubagentCard(receiptOnly)).toBe(true);
    expect(formatUnfinishedSubagentProgress(receiptOnly)).toContain('子代理目标：Long running scan');
    expect(formatUnfinishedSubagentProgress(receiptOnly)).toContain('子代理最近进度：Step 4 / 10');
  });

  it('未完成工作流卡提取各阶段子代理进度', () => {
    const wfCard: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      kind: 'tool_call',
      id: 'wf-1',
      turnId: 1,
      toolCallId: 'wf-call-1',
      title: 'Run workflow',
      toolKind: 'workflow',
      status: 'failed',
      createdAt: 1,
      content: {
        workflow: {
          name: 'audit-flow',
          status: 'failed',
          agentsTotal: 2,
          agentsDone: 1,
          phases: [
            {
              title: 'Research',
              agents: [{ id: 'a1', label: 'Scanner', state: 'done', resultPreview: '3 files matched' }],
            },
            {
              title: 'Fix',
              agents: [{ id: 'a2', label: 'Patcher', state: 'failed', error: 'Individual quota reached' }],
            },
          ],
        },
      },
    };
    const summary = formatUnfinishedSubagentProgress(wfCard);
    expect(summary).toContain('子工作流中断前进度');
    expect(summary).toContain('[Research/Scanner] (done): 3 files matched');
    expect(summary).toContain('[Fix/Patcher] (failed): Individual quota reached');

    // 极小 maxChars（<= 12）必须安全截断，绝不因负偏移反转回吐全文
    const tiny = formatUnfinishedSubagentProgress(wfCard, { maxChars: 10 });
    expect(tiny).toBeDefined();
    expect(tiny!.length).toBeLessThan(summary!.length);
  });

  it('多 transcriptIds 合并隔离 toolCallId 防碰撞，陈旧 sessionFile 自动跨槽回落，且多卡共享全局预算上限', async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'subagent-handover-multi-'));
    dirs.push(userDataDir);
    const childA = 'b1b2c3d4-0000-4000-8000-000000000001';
    const childB = 'b1b2c3d4-0000-4000-8000-000000000002';
    for (const [childId, cmd, ok, errText] of [
      [childA, 'cmd-alpha', true, 'alpha ok'],
      [childB, 'cmd-beta', false, 'beta failed'],
    ] as const) {
      const dir = join(
        userDataDir,
        'antigravity',
        'accounts',
        'slot-2',
        'home',
        '.gemini',
        'antigravity-cli',
        'brain',
        childId,
        '.system_generated',
        'logs',
      );
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'transcript_full.jsonl'),
        [
          {
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            tool_calls: [{ id: 't1', name: 'run_command', args: { CommandLine: cmd } }],
          },
          {
            step_index: 2,
            source: 'MODEL',
            type: 'GENERIC',
            status: ok ? 'DONE' : 'ERROR',
            ...(ok ? { content: errText } : { error: errText }),
          },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
        'utf8',
      );
    }

    // 1) 多成员卡：两者 step_index 相同（tx_step_2），隔离前缀后 cmd-alpha 不被 cmd-beta 的失败状态污染
    const multiCard = makeSubagentCard({
      id: 'tc-multi',
      status: 'failed',
      content: {
        taskPrompt: 'Parallel workers',
        subagent: { name: 'Swarm', transcriptIds: [childA, childB] },
      },
    });
    // 2) 单成员卡带陈旧不存在 sessionFile：应回落跨槽 resolvedExisting 读回 slot-2 转录
    const staleFileCard = makeSubagentCard({
      id: 'tc-stale-file',
      status: 'failed',
      content: {
        taskPrompt: 'Stale path recovery',
        subagent: {
          name: 'Stale',
          transcriptIds: [childA],
          sessionFile: join(userDataDir, 'antigravity', 'accounts', 'slot-1', 'nonexistent.jsonl'),
        },
      },
    });

    const enriched = await enrichAntigravityUnfinishedSubagentProgress(
      [multiCard, staleFileCard],
      { engine: 'antigravity', cwd: '/repo', antigravityAccountSlot: 3 },
      userDataDir,
    );
    const multiOut = formatUnfinishedSubagentProgress(enriched[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>);
    expect(multiOut).toContain('[run_command] cmd-alpha');
    expect(multiOut).not.toContain('cmd-alpha（失败）');
    expect(multiOut).toContain('[run_command] cmd-beta（失败）');
    const staleOut = formatUnfinishedSubagentProgress(enriched[1] as Extract<UnifiedMessage, { kind: 'tool_call' }>);
    expect(staleOut).toContain('[run_command] cmd-alpha');

    // 3) 10 张未完成卡触发全局预算池缩容，避免撑爆 Antigravity 57.6k 窗口
    const tenCards = Array.from({ length: 10 }, (_, idx) => makeSubagentCard({ id: `tc-${idx}` }));
    const budgets = computeUnfinishedSubagentBudgets(tenCards);
    expect(budgets.size).toBe(10);
    const sum = [...budgets.values()].reduce((a, b) => a + b, 0);
    expect(sum).toBeLessThanOrEqual(SUBAGENT_HANDOVER_TOTAL_MAX_CHARS);
  });

  it('enrichAntigravityUnfinishedSubagentProgress 从磁盘转录补读缺失 progress.transcript 且不修改原数组', async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'subagent-handover-'));
    dirs.push(userDataDir);
    const childId = 'a1b2c3d4-0000-4000-8000-000000000001';
    const logsDir = join(
      userDataDir,
      'antigravity',
      'accounts',
      'slot-2',
      'home',
      '.gemini',
      'antigravity-cli',
      'brain',
      childId,
      '.system_generated',
      'logs',
    );
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript_full.jsonl'),
      [
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Already inspected RaceManager.ts and SessionManager.ts',
          tool_calls: [{ id: 't1', name: 'read_file', args: { Path: '/repo/src/a.ts' } }],
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'file ok',
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
      'utf8',
    );

    const card = makeSubagentCard({
      status: 'failed',
      content: {
        taskPrompt: 'Analyze RaceManager failover',
        subagent: { name: 'Researcher', transcriptIds: [childId] },
      },
    });
    const completed = makeSubagentCard({
      id: 'tc-sub-done',
      status: 'completed',
      content: {
        text: 'done',
        subagent: { name: 'Done', transcriptIds: [childId] },
      },
    });
    const original: UnifiedMessage[] = [card, completed];

    // 即使当前会话已标到 slot-3，仍能跨槽只读补回 slot-2 上的子代理转录
    const enriched = await enrichAntigravityUnfinishedSubagentProgress(
      original,
      { engine: 'antigravity', cwd: '/repo', antigravityAccountSlot: 3 },
      userDataDir,
    );

    expect(enriched).not.toBe(original);
    expect(card.content?.progress).toBeUndefined(); // 绝不原地污染原消息
    const enrichedCard = enriched[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(enrichedCard.content?.progress?.transcript?.length).toBeGreaterThan(0);
    const seedBlock = formatUnfinishedSubagentProgress(enrichedCard);
    expect(seedBlock).toContain('Analyze RaceManager failover');
    expect(seedBlock).toContain('Already inspected RaceManager.ts and SessionManager.ts');
    // 已完成卡保持原引用不变
    expect(enriched[1]).toBe(completed);

    // 非 antigravity 引擎直接原样返回
    const nonAgy = await enrichAntigravityUnfinishedSubagentProgress(
      original,
      { engine: 'codex', cwd: '/repo' },
      userDataDir,
    );
    expect(nonAgy).toBe(original);
  });
});
