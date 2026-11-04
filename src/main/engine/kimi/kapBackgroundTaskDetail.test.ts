/**
 * kapBackgroundTaskDetail 纯映射单测（契约 199 标题取值 / 契约 502 明细与计数分离 /
 * 契约 506 同生同灭）。
 *
 * 可失败性自检：把 `kapBackgroundTaskKind('agent')` 改回 'shell'、或把 title 回退
 * 改成命令原文/空串、或让匿名任务也造明细，本文件必须精准转红。
 */
import { describe, expect, it } from 'vitest';

import {
  buildKapBackgroundTaskDetail,
  kapBackgroundTaskDetailId,
  kapBackgroundTaskKind,
  kapBackgroundTaskTerminalStatus,
} from './kapBackgroundTaskDetail';

describe('kapBackgroundTaskDetail', () => {
  it('台账 id 带 kimi 命名空间（与 omp job/task id 隔离，跨重连稳定）', () => {
    expect(kapBackgroundTaskDetailId('bash-5488fmnm')).toBe('kimi:bash-5488fmnm');
    expect(kapBackgroundTaskDetailId('bash-5488fmnm')).toBe(kapBackgroundTaskDetailId('bash-5488fmnm'));
  });

  it('kind：agent → subagent、process/shell → shell、其余 → job', () => {
    expect(kapBackgroundTaskKind('agent')).toBe('subagent');
    expect(kapBackgroundTaskKind('process')).toBe('shell');
    expect(kapBackgroundTaskKind('shell')).toBe('shell');
    expect(kapBackgroundTaskKind('something-new')).toBe('job');
    expect(kapBackgroundTaskKind(undefined)).toBe('job');
  });

  it('终态：killed → canceled、timed_out/lost 如实保留，未知值按 completed', () => {
    expect(kapBackgroundTaskTerminalStatus('completed')).toBe('completed');
    expect(kapBackgroundTaskTerminalStatus('failed')).toBe('failed');
    expect(kapBackgroundTaskTerminalStatus('timed_out')).toBe('timed_out');
    expect(kapBackgroundTaskTerminalStatus('killed')).toBe('canceled');
    expect(kapBackgroundTaskTerminalStatus('lost')).toBe('lost');
    expect(kapBackgroundTaskTerminalStatus(undefined)).toBe('completed');
  });

  it('started 帧：取人写 description 作标题，不用命令原文；startedAt 用本端观测时刻', () => {
    const task = buildKapBackgroundTaskDetail(
      {
        taskId: 'bash-1',
        kind: 'process',
        description: 'native BYOK 排队保位真实验证服务',
        // 引擎时间戳刻意给一个远古值：台账耗时只认本端观测时刻（契约 347 同源纪律）。
        startedAt: 1,
      },
      1_700_000_000_000,
    );
    expect(task).toMatchObject({
      id: 'kimi:bash-1',
      engine: 'kimi',
      kind: 'shell',
      status: 'running',
      title: 'native BYOK 排队保位真实验证服务',
      startedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      cancellable: false,
      tracking: 'live',
      source: 'engine',
    });
    expect(task?.endedAt).toBeUndefined();
  });

  it('缺 description 时回落 taskId（绝不空标题）；空白串同样回退', () => {
    expect(buildKapBackgroundTaskDetail({ taskId: 'bash-2', kind: 'process' })?.title).toBe('bash-2');
    expect(buildKapBackgroundTaskDetail({ taskId: 'bash-3', description: '   ' })?.title).toBe('bash-3');
  });

  it('匿名任务（无 taskId）不造明细 —— 没有身份就没有可展开项，只进计数账本', () => {
    expect(buildKapBackgroundTaskDetail({ kind: 'process', description: '匿名' })).toBeUndefined();
  });

  it('subagent 任务带工具调用锚点与角色（塔角色仍由上游 towerHandled 挡在入账之前）', () => {
    const task = buildKapBackgroundTaskDetail({
      taskId: 'agent-1',
      kind: 'agent',
      description: '审查改动',
      subagentType: 'explorer',
      parentToolCallId: 'tc-1',
    });
    expect(task).toMatchObject({ kind: 'subagent', link: { toolCallId: 'tc-1' }, detail: { agentType: 'explorer' } });
  });

  it('无锚点/无角色时不落空键（缺省字段不出现，与双端投影的「缺省略」口径一致）', () => {
    const task = buildKapBackgroundTaskDetail({ taskId: 'bash-4', kind: 'process', description: '跑测试' });
    expect(task && 'link' in task).toBe(false);
    expect(task && 'detail' in task).toBe(false);
  });
});
