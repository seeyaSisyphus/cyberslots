/**
 * 工作流卡加载期收敛测试 —— 已终态 / 被重启打断的工作流卡，成员结局必须在
 * `reconcilePersistedMessages` 里落定（与 DSH `run-end`、claude 通知、中止折叠
 * 共用 `@shared/workflowSettle` 的同一份真源）。
 *
 * 事故（2026-10-21 用户实拍）：claude 工作流取消后，`audit:core-failure` 成员
 * 仍停在 running —— 卡头「已取消」、成员行永久转圈，双端同构，重开会话也不自愈
 * （成员结局只写在 `content.workflow.phases[].agents[].state` 里）。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import type { EngineAdapter } from './EngineAdapter';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { SessionManager } from './SessionManager';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-wf-settle-'));
  dirs.push(state.dir);
});

function writeMessages(id: string, messages: unknown[]): void {
  mkdirSync(join(state.dir, 'messages'), { recursive: true });
  writeFileSync(join(state.dir, 'messages', `${id}.json`), JSON.stringify(messages), 'utf8');
}

function metaOf(id: string): SessionMeta {
  return {
    id,
    engine: 'claude',
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
  } as unknown as SessionMeta;
}

function makeSM(): SessionManager {
  return new SessionManager(
    { get: () => ({ cnyRate: 7.2, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function injectSession(sm: SessionManager, id: string): void {
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    meta: metaOf(id),
    adapter: { dispose: async () => undefined } as unknown as EngineAdapter,
    adapterLastUsedAt: Date.now(),
  });
}

/** 事故卡：消息与 run 都已 canceled，但 Audit 成员仍 running。 */
function staleWorkflowCard(): Record<string, unknown> {
  return {
    kind: 'tool_call',
    id: 'wf-card-1',
    turnId: 6,
    toolCallId: 'call-wf-1',
    title: 'p5-quality-gate-implementation',
    toolKind: 'workflow',
    toolName: 'Workflow',
    status: 'canceled',
    durationMs: 5_732_665,
    createdAt: 1,
    content: {
      workflow: {
        name: 'p5-quality-gate-implementation',
        status: 'canceled',
        phases: [
          {
            title: 'Probe',
            agents: [
              { id: 'a1', label: 'probe:audit', state: 'done' },
              { id: 'a2', label: 'probe:reconcile', state: 'done' },
            ],
          },
          {
            title: 'Audit',
            agents: [
              {
                id: 'a3',
                label: 'audit:core-failure',
                state: 'running',
                model: 'k3-256k',
                lastToolSummary: 'ls -la scripts/arch-budget-guard.mjs',
              },
            ],
          },
        ],
        agentsTotal: 3,
        agentsDone: 2,
      },
    },
  };
}

function workflowOf(m: UnifiedMessage | undefined): {
  status?: string;
  agentsDone?: number;
  states: string[];
} {
  const wf = (m as Extract<UnifiedMessage, { kind: 'tool_call' }> | undefined)?.content?.workflow;
  return {
    status: wf?.status,
    agentsDone: wf?.agentsDone,
    states: (wf?.phases ?? []).flatMap((p) => p.agents.map((a) => a.state)),
  };
}

describe('工作流卡加载期收敛（reconcilePersistedMessages）', () => {
  it('★ 事故存量：已 canceled 的卡里 running 成员必须收敛为 cancelled', () => {
    // 能红点：只收敛「进行中工具卡」的 status（旧实现）→ 这条已终态的消息不进任何
    // 分支，`audit:core-failure` 永远 running，双端成员行一直转圈。
    const sm = makeSM();
    injectSession(sm, 's1');
    writeMessages('s1', [staleWorkflowCard()]);

    const out = sm.getMessages('s1');
    expect(workflowOf(out[0])).toEqual({
      status: 'canceled',
      agentsDone: 3,
      states: ['done', 'done', 'cancelled'],
    });
  });

  it('★ 重启打断：消息仍在途 → 卡与聚合视图同批收口（不得只改 msg.status）', () => {
    // 能红点：旧实现 `{...m, status:'canceled'}` 不碰 content.workflow → 卡头「已取消」、
    // 视图仍 in_progress + 成员 running（Rail 会把它当运行中永久抢占选举）。
    const sm = makeSM();
    injectSession(sm, 's1');
    const card = staleWorkflowCard();
    card.status = 'in_progress';
    (card.content as { workflow: { status: string } }).workflow.status = 'in_progress';
    writeMessages('s1', [card]);

    const out = sm.getMessages('s1');
    expect((out[0] as { status?: string }).status).toBe('canceled');
    expect(workflowOf(out[0])).toEqual({
      status: 'canceled',
      agentsDone: 3,
      states: ['done', 'done', 'cancelled'],
    });
  });

  it('★ 已有结局不被 run 终态抹平 + 收敛幂等（换实例真重跑加载期收敛）', () => {
    // 能红点：收口一律把成员写成 cancelled（或每次重算都改一遍）→ 引擎明确给出的
    // failed 被抹平；收口判据不幂等 → 第二次加载的结局漂移。
    // 注意必须用**新实例**读同一个目录：同一实例的 `getMessages` 命中驻留缓存，
    // 不会再跑 `reconcilePersistedMessages`（旧版用例因此是假绿）。
    const card = staleWorkflowCard();
    const wf = (card.content as { workflow: { phases: Array<{ agents: Array<{ state: string }> }> } }).workflow;
    wf.phases[0]!.agents[0]!.state = 'failed';
    writeMessages('s1', [card]);

    const sm1 = makeSM();
    injectSession(sm1, 's1');
    const first = sm1.getMessages('s1');
    expect(workflowOf(first[0])).toEqual({
      status: 'canceled',
      agentsDone: 3,
      states: ['failed', 'done', 'cancelled'],
    });

    // 第二个实例（同一磁盘文件）真重跑加载期收敛：幂等且不翻案 failed。
    const sm2 = makeSM();
    injectSession(sm2, 's1');
    const second = sm2.getMessages('s1');
    expect(workflowOf(second[0])).toEqual(workflowOf(first[0]));
  });
});
