/**
 * antigravityToolPatch 单测 —— 工具卡补丁构造（P3 减行第三刀的验收锚点）。
 *
 * 每一条都对应历史上的事故形态，别当成「字段拷贝测试」：
 *   1. 非 update 帧缺 status → 开卡（in_progress）；update 帧缺 status → 不改状态；
 *   2. 标题缺失必须回落到 toolCallId（否则卡片标题为空、列表里认不出）；
 *   3. 计划正文只从 `rawInput.plan/planText` 认领（`plan.document` 只发一次）；
 *   4. `locations` 只取 ACP 显式下发的位置，不从标题/命令猜；
 *   5. 子代理视图只在 `kind === 'task'` 时请求（否则每个工具卡都会白算一次）。
 */
import { describe, expect, it, vi } from 'vitest';

import { buildAntigravityToolPatch } from './antigravityToolPatch';
import { subagentViewOf } from './antigravityToolViews';

describe('buildAntigravityToolPatch', () => {
  it('非 update 帧缺 status → in_progress；update 帧缺 status → 不改状态', () => {
    expect(buildAntigravityToolPatch({ id: 'c1', update: {}, isUpdate: false }).status).toBe('in_progress');
    expect(buildAntigravityToolPatch({ id: 'c1', update: {}, isUpdate: true }).status).toBeUndefined();
  });

  it('显式 status 原样透传（ACP 只定义 pending/in_progress/completed/failed）', () => {
    for (const status of ['pending', 'in_progress', 'completed', 'failed'] as const) {
      expect(buildAntigravityToolPatch({ id: 'c1', update: { status }, isUpdate: true }).status).toBe(status);
    }
    // ACP 没有 `canceled`：未识别的状态按「不声明」处理（不让非法值进状态机）。
    expect(buildAntigravityToolPatch({ id: 'c1', update: { status: 'canceled' }, isUpdate: true }).status).toBeUndefined();
  });

  it('标题缺失 → 回落 toolCallId；有标题则用标题', () => {
    expect(buildAntigravityToolPatch({ id: 'call_x', update: {}, isUpdate: false }).title).toBe('call_x');
    expect(
      buildAntigravityToolPatch({ id: 'call_x', update: { title: 'Bash' }, isUpdate: false }).title,
    ).toBe('Bash');
  });

  it('toolName 取值顺序：rawInput.name → rawInput.toolName → update.title', () => {
    expect(
      buildAntigravityToolPatch({ id: 'c1', update: {}, isUpdate: false, rawInput: { name: 'Bash' } }).toolName,
    ).toBe('Bash');
    expect(
      buildAntigravityToolPatch({ id: 'c1', update: {}, isUpdate: false, rawInput: { toolName: 'read_file' } }).toolName,
    ).toBe('read_file');
    expect(
      buildAntigravityToolPatch({ id: 'c1', update: { title: 'Bash' }, isUpdate: false, rawInput: {} }).toolName,
    ).toBe('Bash');
  });

  it('★ kind=task 才请求子代理视图（其它工具不白算）', () => {
    const subagentOf = vi.fn(() => ({ agentType: 'explore' }));
    // 子代理派发的结构化硬证据：rawInput 带 TypeName + Prompt。
    const task = buildAntigravityToolPatch({
      id: 'c1',
      update: {},
      isUpdate: false,
      rawInput: { TypeName: 'general', Prompt: 'do it' },
      subagentOf,
    });
    expect(task.kind).toBe('task');
    expect(subagentOf).toHaveBeenCalledTimes(1);
    expect(task.content?.subagent).toEqual({ agentType: 'explore' });

    const plain = buildAntigravityToolPatch({
      id: 'c2',
      update: {},
      isUpdate: false,
      rawInput: { CommandLine: 'ls' },
      subagentOf,
    });
    expect(plain.kind).toBe('execute');
    expect(subagentOf).toHaveBeenCalledTimes(1); // 没有第二次调用
  });

  it('★ swarm action=add：业务成员提升为 live 后台运行卡并取成员名作标题；守护成员（monitor）保持 detached 回执', () => {
    const wid = 'ab0020e6-1c0f-4a17-b55a-8a3acbdc59a4';
    const workerPatch = buildAntigravityToolPatch({
      id: 'swarm-1',
      update: { status: 'completed', rawOutput: { conversation_id: wid } },
      isUpdate: true,
      rawInput: { action: 'add', brief: 'Investigate one fact', name: 'worker-1' },
      subagentOf: (rawInput, update, status) => subagentViewOf(rawInput, update, status),
    });
    expect(workerPatch.kind).toBe('task');
    expect(workerPatch.title).toBe('worker-1');
    expect(workerPatch.status).toBe('in_progress');
    expect(workerPatch.content).toMatchObject({
      background: true,
      bgTracking: 'live',
      taskPrompt: 'Investigate one fact',
      subagent: { agentType: 'swarm-worker', transcriptIds: [wid], ids: [] },
    });

    const monitorId = 'f492abac-1953-4ae5-a02b-0368221e4503';
    const monitorPatch = buildAntigravityToolPatch({
      id: 'swarm-mon',
      update: { status: 'completed', rawOutput: { conversation_id: monitorId } },
      isUpdate: true,
      rawInput: { action: 'add', brief: 'Watch stalls', name: 'monitor' },
      subagentOf: (rawInput, update, status) => subagentViewOf(rawInput, update, status),
    });
    expect(monitorPatch.kind).toBe('task');
    expect(monitorPatch.title).toBe('monitor');
    expect(monitorPatch.status).toBe('completed');
    expect(monitorPatch.content).toMatchObject({
      receipt: true,
      bgTracking: 'detached',
      taskPrompt: 'Watch stalls',
      subagent: { agentType: 'swarm-worker', transcriptIds: [monitorId] },
    });
  });

  it('★ 计划正文只从 rawInput.plan / planText 认领（不猜标题）', () => {
    expect(
      buildAntigravityToolPatch({ id: 'c1', update: {}, isUpdate: false, rawInput: { plan: '# 计划' } }).planText,
    ).toBe('# 计划');
    expect(
      buildAntigravityToolPatch({ id: 'c1', update: {}, isUpdate: false, rawInput: { planText: '步骤' } }).planText,
    ).toBe('步骤');
    expect(
      buildAntigravityToolPatch({ id: 'c1', update: { title: '# 计划' }, isUpdate: false, rawInput: {} }).planText,
    ).toBeUndefined();
  });

  it('★ locations 只取 ACP 显式下发的位置', () => {
    const withLocations = buildAntigravityToolPatch({
      id: 'c1',
      update: { locations: [{ path: '/repo/src/a.ts' }] },
      isUpdate: false,
    });
    expect(withLocations.locations).toEqual(['/repo/src/a.ts']);
    // 标题里带路径不算位置（防止从人类可读标题猜）。
    expect(
      buildAntigravityToolPatch({ id: 'c1', update: { title: '/repo/src/a.ts' }, isUpdate: false }).locations,
    ).toBeUndefined();
  });

  it('★ 已有卡的空 update 帧不发兜底 title/toolKind（防把开卡标题与种类洗回 id/other）', () => {
    const onExisting = buildAntigravityToolPatch({
      id: 'c1',
      update: {},
      isUpdate: true,
      hasExisting: true,
    });
    expect(Object.keys(onExisting.patch)).toEqual([]);

    // 无开卡记录（跨代/孤立 update）仍保底 title/toolKind，单帧自成卡。
    const orphan = buildAntigravityToolPatch({ id: 'c1', update: {}, isUpdate: true });
    expect(Object.keys(orphan.patch).sort()).toEqual(['title', 'toolKind']);
    expect('toolName' in orphan.patch).toBe(false);
    expect('status' in orphan.patch).toBe(false);
    expect('content' in orphan.patch).toBe(false);
    expect('locations' in orphan.patch).toBe(false);

    // 已有非 swarm 卡在空 update（如后台命令晋升）不重发 toolName；已有 swarm 卡保留规范 toolName。
    const plainPromote = buildAntigravityToolPatch({
      id: 'exec-1',
      update: { status: 'in_progress' },
      isUpdate: true,
      hasExisting: true,
      existingKind: 'execute',
      existingToolName: 'npm run typecheck',
    });
    expect('toolName' in plainPromote.patch).toBe(false);

    const swarmKeep = buildAntigravityToolPatch({
      id: 'sw-1',
      update: { title: 'Stop swarm worker monitor', status: 'completed' },
      isUpdate: true,
      hasExisting: true,
      existingKind: 'other',
      existingToolName: 'swarm',
    });
    expect(swarmKeep.patch.toolName).toBe('swarm');
  });
});

describe('agy 异步子代理派发', () => {
  const id = 'b411d8e7-3b91-4cf0-a7ff-e0eb31dac841';
  const rawInput = { Prompt: 'READ-ONLY audit', Role: 'Track 1 Antigravity Auditor', TypeName: 'code-auditor' };

  it('真实异步回执：工具回执不结算子代理，保留后台运行与历史寻址', () => {
    const built = buildAntigravityToolPatch({
      id: 'call-async',
      update: {
        title: 'Run invoke_subagent',
        status: 'completed',
        content: [{
          type: 'content',
          content: { type: 'text', text: `Created the following subagent:\n{\n  "conversationId": "${id}"\n}` },
        }],
      },
      isUpdate: true,
      rawInput,
      subagentOf: subagentViewOf,
    });
    expect(built.title).toBe('Track 1 Antigravity Auditor');
    expect(built.status).toBe('in_progress');
    expect(built.patch.status).toBe('in_progress');
    expect(built.content).toMatchObject({
      background: true,
      bgTracking: 'live',
      taskPrompt: 'READ-ONLY audit',
      subagent: { transcriptIds: [id] },
    });
    expect(built.content?.receipt).toBeUndefined();
    expect(built.content?.text).toContain('Created the following subagent');
  });

  it('空完成帧也不伪造结果，等待原生转录补齐子会话关联', () => {
    const built = buildAntigravityToolPatch({
      id: 'call-empty',
      update: { title: 'Run invoke_subagent', status: 'completed' },
      isUpdate: true,
      rawInput,
      subagentOf: subagentViewOf,
    });
    expect(built.status).toBe('in_progress');
    expect(built.content).toMatchObject({ background: true, bgTracking: 'live' });
    expect(built.content?.receipt).toBeUndefined();
    expect(built.content?.text).toBeUndefined();
  });

  it('显式不再跟踪与空结果终态优先于异步回执兜底', () => {
    const detached = buildAntigravityToolPatch({
      id: 'call-detached',
      update: { title: 'Run invoke_subagent', status: 'completed' },
      isUpdate: true,
      rawInput,
      extraContent: { background: false, receipt: true, bgTracking: 'detached' },
      subagentOf: subagentViewOf,
    });
    expect(detached.status).toBe('completed');
    expect(detached.content).toMatchObject({ background: false, receipt: true, bgTracking: 'detached' });

    const settled = buildAntigravityToolPatch({
      id: 'call-settled',
      update: { title: 'Run invoke_subagent', status: 'completed' },
      isUpdate: true,
      rawInput,
      extraContent: { background: false, receipt: false, bgTracking: 'live', text: '' },
      subagentOf: subagentViewOf,
    });
    expect(settled.status).toBe('completed');
    expect(settled.content).toMatchObject({ background: false, receipt: false, bgTracking: 'live', text: '' });
  });

  it('有普通结果正文的 ACP 子代理仍是同步结果，不打 detached/receipt', () => {
    const built = buildAntigravityToolPatch({
      id: 'call-sync',
      update: {
        title: 'invoke_subagent',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: '入口在 login.ts' } }],
      },
      isUpdate: true,
      rawInput: { name: 'invoke_subagent', subagent_type: 'Explore', prompt: '找出登录入口' },
      subagentOf: subagentViewOf,
    });
    expect(built.title).toBe('Explore');
    expect(built.content?.text).toBe('入口在 login.ts');
    expect(built.content?.receipt).toBeUndefined();
    expect(built.content?.bgTracking).toBeUndefined();
  });

  it('部分成员完成帧保留 extraContent.subagent 的 transcriptIds，extra 优先', () => {
    const second = 'c0ffee00-0000-4000-8000-000000000002';
    const partial = buildAntigravityToolPatch({
      id: 'call-partial',
      update: { title: 'Run invoke_subagent', status: 'in_progress' },
      isUpdate: true,
      rawInput,
      extraContent: { background: true, receipt: false, subagent: { transcriptIds: [id, second] } },
      subagentOf: subagentViewOf,
    });
    expect(partial.content?.subagent).toMatchObject({
      ids: [],
      transcriptIds: [id, second],
    });

    const prioritized = buildAntigravityToolPatch({
      id: 'call-priority',
      update: { title: 'Run invoke_subagent', status: 'completed' },
      isUpdate: true,
      rawInput,
      extraContent: { receipt: false, subagent: { transcriptIds: ['extra-id'] } },
      subagentOf: () => ({ agentType: 'explore', transcriptIds: ['computed-id'] }),
    });
    expect(prioritized.content?.subagent).toEqual({
      agentType: 'explore',
      transcriptIds: ['extra-id'],
    });
  });

  it('run_command 后台回执标 background，普通命令不伪造后台标', () => {
    const background = buildAntigravityToolPatch({
      id: 'shell-bg',
      update: {
        kind: 'execute',
        title: 'npm run typecheck',
        status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: session-new/task-143\nTask logs are available at: file:///tmp/task-143.log' } }],
      },
      isUpdate: true,
      rawInput: { CommandLine: 'npm run typecheck' },
    });
    expect(background.content).toMatchObject({ background: true, command: 'npm run typecheck' });
    expect(background.content?.receipt).toBeUndefined();
    expect(background.content?.bgTracking).toBeUndefined();

    const plain = buildAntigravityToolPatch({
      id: 'shell-plain',
      update: { kind: 'execute', title: 'npm run typecheck', status: 'completed', rawOutput: { output: 'ok' } },
      isUpdate: true,
      rawInput: { CommandLine: 'npm run typecheck' },
    });
    expect(plain.content?.background).toBeUndefined();

    const readWithReceiptText = buildAntigravityToolPatch({
      id: 'read-fixture',
      update: {
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: session-new/task-143' } }],
      },
      isUpdate: true,
      hasExisting: true,
      existingKind: 'read',
    });
    expect(readWithReceiptText.content?.background).toBeUndefined();

    const explicitSettled = buildAntigravityToolPatch({
      id: 'shell-settled',
      update: {
        kind: 'execute',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: session-new/task-143' } }],
      },
      isUpdate: true,
      rawInput: { CommandLine: 'npm run typecheck' },
      extraContent: { background: false },
    });
    expect(explicitSettled.content?.background).toBe(false);
  });
});
