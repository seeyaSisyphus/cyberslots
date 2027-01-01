import { describe, expect, it, vi } from 'vitest';
import type { RaceGroup, RaceRoleConfig, RaceRoleConfigs } from '@shared/race';
import { raceCommandAllowed } from '@shared/raceMachine';
import { RaceOrchestrator, type RaceSessionHost, type RaceSpawnSpec } from './RaceOrchestrator';
import { auditDigestHash, computeAuditRoundDigest } from './raceAuditSupport';
import { computeAuditSpecHash, computeRequirementSpecHash } from './raceStagedInputSupport';
import type { RaceStagedBundle } from './RaceStagedContextStore';

vi.mock('../i18n', () => ({
  L: (zh: string) => zh,
  mainLang: () => 'zh' as const,
}));

const BASE_ROLES: RaceRoleConfigs = {
  racerA: { engine: 'codex', modelId: 'm-a' },
  racerB: { engine: 'kimi', modelId: 'm-b' },
  judge: { engine: 'codex', modelId: 'm-j' },
  builder: { engine: 'codex', modelId: 'm-bld' },
  auditor: { engine: 'codex', modelId: 'm-aud1' },
  auditor2: { engine: 'kimi', modelId: 'm-aud2' },
  auditor3: { engine: 'dsh', modelId: 'm-aud3' },
};

const FINAL_PLAN = '## 目标\n完成多角色独立审计。\n## 改动清单\n- a.ts\n';

async function flush(times = 120): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function makeHarness(opts?: {
  changesDigest?: () => Promise<string>;
  autoRespond?: (sid: string, text: string, count: number) => { stopReason?: string; transcript?: string } | undefined;
  collectHostChangeClue?: (parentSessionId: string) => Promise<string>;
  readStagedBundle?: (raceId: string) => Promise<RaceStagedBundle | undefined>;
  resolveStagedAttachmentPath?: (raceId: string, attFile: string) => Promise<string | null>;
}) {
  const listeners = new Map<string, (stopReason: string) => void>();
  const domainListeners = new Set<(batch: readonly { sessionId: string; event: Record<string, unknown> }[]) => void>();
  const prompts: Array<{ sessionId: string; text: string; attachments?: string[] }> = [];
  const promptCounts = new Map<string, number>();
  const transcripts = new Map<string, string>();
  const cancels: string[] = [];
  const spawns: RaceSpawnSpec[] = [];
  const events: Array<{ type: string; [k: string]: unknown }> = [];
  let seq = 0;

  const host: RaceSessionHost = {
    spawn: async (spec) => {
      spawns.push(spec);
      seq += 1;
      return `spawn-${spec.role}-${seq}`;
    },
    prompt: async (sessionId, text, _effort, attachments) => {
      prompts.push({ sessionId, text, ...(attachments?.length ? { attachments } : {}) });
      const count = (promptCounts.get(sessionId) ?? 0) + 1;
      promptCounts.set(sessionId, count);
      const auto = opts?.autoRespond?.(sessionId, text, count);
      if (auto) {
        if (auto.transcript !== undefined) transcripts.set(sessionId, auto.transcript);
        listeners.get(sessionId)?.(auto.stopReason ?? 'end_turn');
      }
    },
    cancelTurn: (sid) => {
      cancels.push(sid);
      listeners.get(sid)?.('cancelled');
    },
    transcript: (sid) => transcripts.get(sid) ?? '',
    changesDigest: opts?.changesDigest ?? (async () => 'M src/a.ts (+10/-2)'),
    onTurnEnded: (sid, cb) => {
      listeners.set(sid, (reason) => cb(reason, undefined, false, undefined));
      return () => listeners.delete(sid);
    },
    subscribeDomainEvents: (listener) => {
      const wrapped = listener as (batch: readonly { sessionId: string; event: Record<string, unknown> }[]) => void;
      domainListeners.add(wrapped);
      return () => domainListeners.delete(wrapped);
    },
    ...(opts?.collectHostChangeClue ? { collectHostChangeClue: opts.collectHostChangeClue } : {}),
    ...(opts?.readStagedBundle ? { readStagedBundle: opts.readStagedBundle } : {}),
    ...(opts?.resolveStagedAttachmentPath ? { resolveStagedAttachmentPath: opts.resolveStagedAttachmentPath } : {}),
    emit: (_raceId, event) => {
      events.push(event as { type: string });
    },
    persist: () => undefined,
  };

  return {
    host,
    prompts,
    transcripts,
    cancels,
    spawns,
    events,
    emitDomainEvent: (sessionId: string, event: Record<string, unknown>) => {
      for (const listener of domainListeners) {
        listener([{ sessionId, event }]);
      }
    },
    finishTurn: (sid: string, transcript: string, stopReason = 'end_turn') => {
      transcripts.set(sid, transcript);
      listeners.get(sid)?.(stopReason);
    },
  };
}

function makeMultiAuditGroup(extra: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'race-multi-audit',
    prompt: '实现功能',
    cwd: '/tmp/repo',
    roles: { ...BASE_ROLES },
    auditRoleBindings: {
      auditor: { presetId: 'builtin:logic', focusPrompt: '审查逻辑一致性', displayName: '逻辑与方案' },
      auditor2: { presetId: 'builtin:edge', focusPrompt: '审查边界与回归', displayName: '边界与回归' },
      auditor3: { presetId: 'builtin:security', focusPrompt: '审查权限与护栏', displayName: '安全与权限' },
    },
    stage: 'auditing',
    sessions: {
      builder: 's-bld',
      auditor: 's-a1',
      auditor2: 's-a2',
      auditor3: 's-a3',
    },
    finalPlan: FINAL_PLAN,
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    interrupted: true,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

describe('RaceOrchestrator — 多角色独立审计编排', () => {
  it('M1 3 路全 PASS → delivered 且保留各自 subAudits', async () => {
    const h = makeHarness({
      autoRespond: (sid) => {
        if (sid === 's-a1') return { transcript: '逻辑无误。\nVERDICT: PASS' };
        if (sid === 's-a2') return { transcript: '边界无误。\nVERDICT: PASS' };
        if (sid === 's-a3') return { transcript: '安全无误。\nVERDICT: PASS' };
        return undefined;
      },
    });
    const g = makeMultiAuditGroup();
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();

    expect(g.stage).toBe('done');
    expect(g.outcome).toBe('delivered');
    expect(g.audit?.passed).toBe(true);
    expect(g.audit?.subAudits).toHaveLength(3);
    expect(g.audit?.subAudits?.map((s) => s.role)).toEqual(['auditor', 'auditor2', 'auditor3']);
    // 确认 kimi/dsh 的 auditor2/auditor3 首轮均挂只读护栏。
    const p2 = h.prompts.find((p) => p.sessionId === 's-a2')?.text ?? '';
    const p3 = h.prompts.find((p) => p.sessionId === 's-a3')?.text ?? '';
    expect(p2).toContain('【只读约束】');
    expect(p3).toContain('【只读约束】');
  });

  it('M2 无裁判汇总且不做跨角色去重；复审不注入 builderReplySummary', async () => {
    const h = makeHarness({
      autoRespond: (sid, _text, count) => {
        if (sid === 's-a1') {
          return {
            transcript:
              count === 1
                ? '问题：\n1. 位置: src/a.ts:1 缺少空值校验；触发：输入 null 时抛 TypeError\nVERDICT: FAIL'
                : '逻辑复核通过。\nVERDICT: PASS',
          };
        }
        if (sid === 's-a2') {
          // 刻意返回与 auditor 相同文本，验证不做跨角色去重。
          return {
            transcript:
              count === 1
                ? '问题：\n1. 位置: src/a.ts:1 缺少空值校验；触发：输入 null 时抛 TypeError\nVERDICT: FAIL'
                : '边界复核通过。\nVERDICT: PASS',
          };
        }
        if (sid === 's-a3') {
          return { transcript: '安全无问题。\nVERDICT: PASS' };
        }
        if (sid === 's-bld') {
          return { transcript: '已完成空值校验修复，新增测试。\nREPAIR_DECISION: ACCEPT_ALL' };
        }
        return undefined;
      },
    });
    const g = makeMultiAuditGroup();
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush(240);

    expect(g.stage).toBe('done');
    expect(g.outcome).toBe('delivered');
    expect(g.repairRound).toBe(1);

    const repair1 = g.repairHistory?.[0];
    expect(repair1?.trigger.issues).toHaveLength(2);
    expect(repair1?.trigger.issues[0]).toContain('缺少空值校验');
    expect(repair1?.trigger.issues[1]).toContain('缺少空值校验');
    expect(repair1?.builderReplySummary).toContain('已完成空值校验修复');

    const round2A1 = h.prompts.filter((p) => p.sessionId === 's-a1')[1]?.text ?? '';
    const round2A2 = h.prompts.filter((p) => p.sessionId === 's-a2')[1]?.text ?? '';
    const round2A3 = h.prompts.filter((p) => p.sessionId === 's-a3')[1]?.text ?? '';
    // Final v7 §3.2.D：审计提示词移除 builderReplySummary 自辩注入，改为要求独立复核真实代码。
    expect(round2A1).not.toContain('已完成空值校验修复');
    expect(round2A2).not.toContain('已完成空值校验修复');
    expect(round2A1).toContain('复审重点');
    expect(round2A3).not.toContain('已完成空值校验修复');
    expect(round2A3).toContain('上一轮审计中已给出 PASS');
  });

  it('M2b 无路径行号或触发反例的 FAIL 只能重审，不得进入修复', async () => {
    const h = makeHarness({
      autoRespond: (sid) => {
        if (sid === 's-a1') return { transcript: '问题：\n1. 缺少空值校验\nVERDICT: FAIL' };
        if (sid.startsWith('s-a')) return { transcript: '复核通过。\nVERDICT: PASS' };
        return undefined;
      },
    });
    const g = makeMultiAuditGroup();
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush(80);

    expect(h.prompts.filter((p) => p.sessionId === 's-a1')).toHaveLength(2);
    expect(h.prompts.some((p) => p.sessionId === 's-bld')).toBe(false);
    expect(g.repairRound).toBe(0);
    expect(g.repairHistory).toBeUndefined();
    expect(g.auditSlotFaults?.auditor?.kind).toBe('no-verdict');
    expect(g.auditSlotFaults?.auditor?.message).toContain('路径:行号');
  });

  it('M2c 标准多行 Must-Fix 不得因父标题缺少证据而停摆，应进入修复回环', async () => {
    const h = makeHarness({
      autoRespond: (sid, _text, count) => {
        if (sid === 's-a1') {
          return {
            transcript: count === 1
              ? [
                  '### 必须修复的问题',
                  '1. **空值导致崩溃**',
                  '   - 位置: src/a.ts:42',
                  '   - 触发: 输入 null 时抛 TypeError',
                  'VERDICT: FAIL',
                ].join('\n')
              : '复核通过。\nVERDICT: PASS',
          };
        }
        if (sid.startsWith('s-a')) return { transcript: '复核通过。\nVERDICT: PASS' };
        if (sid === 's-bld') return { transcript: '已补空值校验。\nREPAIR_DECISION: ACCEPT_ALL' };
        return undefined;
      },
    });
    const g = makeMultiAuditGroup();
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush(120);

    expect(g.repairRound).toBe(1);
    expect(g.stage).toBe('done');
    expect(g.auditSlotFaults?.auditor).toBeUndefined();
    expect(g.audit?.passed).toBe(true);
  });

  it('M9 hostChangeClue 仅首轮采集并参与哈希，修复复审完全排除', async () => {
    const h = makeHarness();
    const hostChangeClue = '- [M] src/host-only.ts';
    const collectHostChangeClue = vi.fn(async () => hostChangeClue);
    const host = { ...h.host, collectHostChangeClue };
    const g = makeMultiAuditGroup({
      mode: 'audit_repair',
      parentSessionId: 'parent-1',
      cwd: '',
      repairRound: 1,
    });

    const repair = await computeAuditRoundDigest({ host }, g, 7);
    expect(collectHostChangeClue).not.toHaveBeenCalled();
    expect(repair.hostChangeClue).toBeUndefined();
    expect(repair.auditSpecHash).toBe(computeAuditSpecHash(g));
    expect(repair.auditSpecHash).not.toBe(computeAuditSpecHash(g, hostChangeClue));
    expect(repair.digestHash).toBe(auditDigestHash(`${repair.digest}\0${computeAuditSpecHash(g)}`));

    g.repairRound = 0;
    const initial = await computeAuditRoundDigest({ host }, g, 7);
    expect(collectHostChangeClue).toHaveBeenCalledOnce();
    expect(collectHostChangeClue).toHaveBeenCalledWith('parent-1');
    expect(initial.hostChangeClue).toBe(hostChangeClue);
    expect(initial.auditSpecHash).toBe(computeAuditSpecHash(g, hostChangeClue));
  });

  it('M3 单槽位故障重试仅推进独立 roleRetryTokens，不打断兄弟槽位；方案 A 仅允许移除无有效裁决的故障槽位并立即收口', async () => {
    const h = makeHarness();
    const g = makeMultiAuditGroup({
      roles: {
        racerA: BASE_ROLES.racerA,
        racerB: BASE_ROLES.racerB,
        judge: BASE_ROLES.judge,
        builder: BASE_ROLES.builder,
        auditor: BASE_ROLES.auditor,
        auditor2: BASE_ROLES.auditor2,
      },
      sessions: {
        builder: 's-bld',
        auditor: 's-a1',
        auditor2: 's-a2',
      },
    });
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush(30);

    // auditor 产出有效 FAIL → 不允许消除（方案 A 硬约束）。
    h.finishTurn('s-a1', 'FAIL:\n1. 位置: src/a.ts:1 缺失测试；触发：空输入触发未处理异常\n\nVERDICT: FAIL');
    await flush(30);
    expect(g.pendingSubAudits?.auditor?.passed).toBe(false);
    expect(raceCommandAllowed(g, { type: 'eliminateAuditor', role: 'auditor' }).ok).toBe(false);

    // auditor2 手动停止进入故障账本 → 允许单槽位重试且不取消 auditor。
    orch.stopRole(g.id, 'auditor2');
    await flush(30);
    expect(g.auditSlotFaults?.auditor2).toBeDefined();
    expect(g.auditSlotFaults?.auditor2?.kind).toBe('stopped');
    expect(raceCommandAllowed(g, { type: 'eliminateAuditor', role: 'auditor2' }).ok).toBe(true);

    // 重试 auditor2 后再次手动停止 → 不影响 s-a1 已落盘结论。
    orch.retryAuditor(g.id, 'auditor2');
    await flush(30);
    expect(h.cancels.includes('s-a1')).toBe(false);
    expect(g.pendingSubAudits?.auditor?.passed).toBe(false);
    orch.stopRole(g.id, 'auditor2');
    await flush(30);
    expect(g.auditSlotFaults?.auditor2).toBeDefined();

    // 方案 A 移除故障槽位 auditor2 → 立即触发屏障收口，因 auditor FAIL 推进 repairing。
    orch.eliminateAuditor(g.id, 'auditor2');
    await flush(80);
    expect(g.eliminatedAuditors).toEqual(['auditor2']);
    expect(g.stage).toBe('repairing');
    expect(g.repairRound).toBe(1);
    expect(g.repairHistory?.[0]?.trigger.issues).toHaveLength(1);
  });

  it('M7 单槽重试意外抛错仅标记该槽位 fault，绝不拉垮整场或其他健康并行槽位', async () => {
    let digestCalls = 0;
    const h = makeHarness({
      changesDigest: async () => {
        digestCalls += 1;
        if (digestCalls === 2) throw new Error('digest_boom');
        return 'M src/a.ts (+1/-0)';
      },
    });
    const g = makeMultiAuditGroup({
      roles: {
        racerA: BASE_ROLES.racerA,
        racerB: BASE_ROLES.racerB,
        judge: BASE_ROLES.judge,
        builder: BASE_ROLES.builder,
        auditor: BASE_ROLES.auditor,
        auditor2: BASE_ROLES.auditor2,
      },
      sessions: { builder: 's-bld', auditor: 's-a1', auditor2: 's-a2' },
    });
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush(30);

    // 先停掉 auditor2，再触发单槽重试（第 2 次 changesDigest 抛错）。
    orch.stopRole(g.id, 'auditor2');
    await flush(30);
    orch.retryAuditor(g.id, 'auditor2');
    await flush(40);

    expect(g.stage).toBe('auditing');
    expect(g.interrupted).toBeFalsy();
    expect(g.error).toBeUndefined();
    expect(g.auditSlotFaults?.auditor2?.kind).toBe('failed');
    expect(g.auditSlotFaults?.auditor2?.message).toContain('digest_boom');

    // 健康槽位 auditor 仍可正常交卷。
    h.finishTurn('s-a1', 'PASS\nVERDICT: PASS');
    await flush(30);
    expect(g.pendingSubAudits?.auditor?.passed).toBe(true);
    expect(g.stage).toBe('auditing');
  });

  it('M8 所有活跃审计槽位全部故障/停止时收口阶段链，不留 running 空转态', async () => {
    const h = makeHarness();
    const g = makeMultiAuditGroup({
      roles: {
        racerA: BASE_ROLES.racerA,
        racerB: BASE_ROLES.racerB,
        judge: BASE_ROLES.judge,
        builder: BASE_ROLES.builder,
        auditor: BASE_ROLES.auditor,
        auditor2: BASE_ROLES.auditor2,
      },
      sessions: { builder: 's-bld', auditor: 's-a1', auditor2: 's-a2' },
    });
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush(30);

    orch.stopRole(g.id, 'auditor');
    orch.stopRole(g.id, 'auditor2');
    await flush(60);

    expect(g.stage).toBe('auditing');
    expect(g.auditSlotFaults?.auditor?.kind).toBe('stopped');
    expect(g.auditSlotFaults?.auditor2?.kind).toBe('stopped');
    const rt = (orch as unknown as { runtimeOf(id: string): { chainActive: boolean } }).runtimeOf(g.id);
    expect(rt.chainActive).toBe(false);
  });

  it('M4 空交付拦截（契约 483）：多路全 PASS 但 diff 仍为空 → 合成驳回且 subAudits 置 undefined', async () => {
    const h = makeHarness({
      changesDigest: async () => '   ',
      autoRespond: (sid) => {
        if (sid.startsWith('s-a')) return { transcript: '看起来没问题。\nVERDICT: PASS' };
        return undefined;
      },
    });
    const g = makeMultiAuditGroup({ repairRound: 3, maxRepairRounds: 3 });
    const orch = new RaceOrchestrator(h.host, [g], { auditEmptyDiffRecheckMs: 1 });
    orch.resume(g.id);
    await new Promise((r) => setTimeout(r, 30));
    await flush(120);

    expect(g.stage).toBe('done');
    expect(g.outcome).toBe('undelivered');
    expect(g.audit?.passed).toBe(false);
    expect(g.audit?.subAudits).toBeUndefined();
    expect(g.audit?.issues[0]).toContain('未产生任何文件改动');
  });

  it('M5 auditor2/auditor3 在 after_turn 追问轮仍保留只读护栏', async () => {
    const h = makeHarness();
    const g = makeMultiAuditGroup({
      roles: {
        racerA: BASE_ROLES.racerA,
        racerB: BASE_ROLES.racerB,
        judge: BASE_ROLES.judge,
        builder: BASE_ROLES.builder,
        auditor: BASE_ROLES.auditor,
        auditor2: BASE_ROLES.auditor2,
      },
      sessions: {
        builder: 's-bld',
        auditor: 's-a1',
        auditor2: 's-a2',
      },
    });
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush(30);

    await orch.sendSteering(g.id, 's-a2', '补充关注一下并发重入', [], { mode: 'after_turn' });
    h.finishTurn('s-a2', '初审未完。\nVERDICT: PASS');
    await flush(40);

    const a2Prompts = h.prompts.filter((p) => p.sessionId === 's-a2');
    expect(a2Prompts).toHaveLength(2);
    expect(a2Prompts[1]!.text).toContain('【只读约束】');
    expect(a2Prompts[1]!.text).toContain('补充关注一下并发重入');
  });

  it('M6 setAuditorRoster 在审计前原子替换编组，进入 auditing 后拒绝修改', () => {
    const h = makeHarness();
    const g = makeMultiAuditGroup({
      stage: 'building',
      interrupted: false,
      sessions: { builder: 's-bld', auditor: 's-a1', auditor2: 's-a2', auditor3: 's-a3' },
    });
    const orch = new RaceOrchestrator(h.host, [g]);
    const nextCfg: RaceRoleConfig = { engine: 'claude', modelId: 'claude-sonnet' };
    orch.setAuditorRoster(g.id, [
      {
        role: 'auditor',
        config: nextCfg,
        binding: { presetId: 'builtin:general', focusPrompt: '全面检查', displayName: '综合审计' },
      },
    ]);
    expect(g.roles.auditor?.engine).toBe('claude');
    expect(g.roles.auditor2).toBeUndefined();
    expect(g.roles.auditor3).toBeUndefined();
    expect(g.sessions.auditor).toBeUndefined();
    expect(g.sessions.auditor2).toBeUndefined();

    // 切入 auditing 后门卫必须拦截 setAuditorRoster。
    g.stage = 'auditing';
    expect(raceCommandAllowed(g, { type: 'setAuditorRoster' }).ok).toBe(false);
  });

  it('M7 工作区空 diff 时：仅当全部通过槽位附有效 EXTERNAL_TARGET_VERIFIED 凭据行才放行 PASS；懒 PASS 或代码围栏伪造仍驳回', async () => {
    // 1) 代码围栏内出现 EXTERNAL_TARGET_VERIFIED 或仅部分槽位提供 -> 仍驳回（契约 483）
    {
      const h = makeHarness({
        changesDigest: async () => '   ',
        autoRespond: (sid) => {
          if (sid === 's-a1') {
            return { transcript: '```\nEXTERNAL_TARGET_VERIFIED: /home/u/helko.txt\n```\nVERDICT: PASS' };
          }
          if (sid.startsWith('s-a')) {
            return { transcript: 'EXTERNAL_TARGET_VERIFIED: /home/u/helko.txt (6 bytes)\nVERDICT: PASS' };
          }
          return undefined;
        },
      });
      const g = makeMultiAuditGroup({ repairRound: 3, maxRepairRounds: 3 });
      const orch = new RaceOrchestrator(h.host, [g], { auditEmptyDiffRecheckMs: 1 });
      orch.resume(g.id);
      await new Promise((r) => setTimeout(r, 30));
      await flush(120);
      expect(g.stage).toBe('done');
      expect(g.outcome).toBe('undelivered');
      expect(g.audit?.passed).toBe(false);
    }

    // 2) 全部槽位独立核验外部目标并输出 EXTERNAL_TARGET_VERIFIED -> 放行交付，prompt 不注入修复者自辩
    {
      const h = makeHarness({
        changesDigest: async () => '',
        autoRespond: (sid) => {
          if (sid.startsWith('s-a')) {
            return {
              transcript: '只读核验确认文件存在且内容一致。\nEXTERNAL_TARGET_VERIFIED: /home/u/桌面/helko.txt (6 bytes, helko\\n)\nVERDICT: PASS',
            };
          }
          return undefined;
        },
      });
      const g = makeMultiAuditGroup({
        repairRound: 1,
        maxRepairRounds: 3,
        repairHistory: [
          {
            round: 1,
            trigger: { passed: false, issues: ['未见仓库 diff'], body: '' },
            decision: 'accept_all',
            builderReplySummary: '已在 /home/u/桌面/helko.txt 创建 6 字节文件',
            startedAt: 1,
            endedAt: 2,
          },
        ],
      });
      const orch = new RaceOrchestrator(h.host, [g], { auditEmptyDiffRecheckMs: 1 });
      orch.resume(g.id);
      await new Promise((r) => setTimeout(r, 30));
      await flush(120);
      // 未经主进程基线快照核实的口头 EXTERNAL_TARGET_VERIFIED 不再自动放行，转人工裁决
      expect(g.stage).toBe('done');
      expect(g.outcome).toBe('undelivered');
      expect(g.decisionReason).toBe('external_target_unverified');
      expect(g.audit?.passed).toBe(false);
      const a1Prompt = h.prompts.find((p) => p.sessionId === 's-a1')?.text ?? '';
      expect(a1Prompt).not.toContain('执行者声称的交付摘要');
      expect(a1Prompt).not.toContain('已在 /home/u/桌面/helko.txt 创建 6 字节文件');
    }

    // 3) 只读串话借口即使写了 EXTERNAL_TARGET_VERIFIED 也必须驳回（契约 483）
    {
      const h = makeHarness({
        changesDigest: async () => '',
        autoRespond: (sid) => {
          if (sid.startsWith('s-a')) {
            return { transcript: 'EXTERNAL_TARGET_VERIFIED: 本轮只读不写文件\nVERDICT: PASS' };
          }
          return undefined;
        },
      });
      const g = makeMultiAuditGroup({ repairRound: 3, maxRepairRounds: 3 });
      const orch = new RaceOrchestrator(h.host, [g], { auditEmptyDiffRecheckMs: 1 });
      orch.resume(g.id);
      await new Promise((r) => setTimeout(r, 30));
      await flush(120);
      expect(g.stage).toBe('done');
      expect(g.outcome).toBe('undelivered');
      expect(g.audit?.passed).toBe(false);
    }
  });

  it('M10 audit_repair 拆分核哈希后：同会话第 2 轮跳过重复需求块与冻结附件；compact/重启/换会话强制回全量', async () => {
    const reqSupplement = '审查支付模块并发幂等';
    const stagedBlock = '<ref-abc>前序历史参考数据大块</ref-abc>';
    const makeGroup = (extra: Partial<RaceGroup> = {}) =>
      makeMultiAuditGroup({
        mode: 'audit_repair',
        parentSessionId: 'parent-1',
        cwd: '',
        finalPlan: undefined,
        stagedBundleRef: 'race-multi-audit',
        stagedContextHash: 'ctx-hash',
        launchSupplementHash: 'sup-hash',
        attachmentManifest: [
          { id: 'att-1', index: 1, kind: 'image', source: 'direct', attFile: '1.png', sha256: 'abc123' },
        ],
        roles: {
          racerA: BASE_ROLES.racerA,
          racerB: BASE_ROLES.racerB,
          judge: BASE_ROLES.judge,
          builder: BASE_ROLES.builder,
          auditor: BASE_ROLES.auditor,
        },
        sessions: { builder: 's-bld', auditor: 's-a1' },
        repairRound: 0,
        maxRepairRounds: 3,
        ...extra,
      });

    // 1) 同进程 round 0 -> repair -> round 1（非空 hostChangeClue 仍命中核哈希，省略需求与附件）
    {
      const h = makeHarness({
        collectHostChangeClue: async () => '- [M] src/host-only.ts',
        readStagedBundle: async () => ({
          version: 1,
          raceId: 'race-multi-audit',
          createdAt: 1,
          launchSupplement: reqSupplement,
          stagedContextBlock: stagedBlock,
        }),
        resolveStagedAttachmentPath: async (_id, f) => `/safe/${f}`,
        autoRespond: (sid, _text, count) => {
          if (sid === 's-a1') {
            return {
              transcript:
                count === 1
                  ? '### 必须修复的问题\n1. 位置: src/pay.ts:10 缺少幂等锁；触发：并发重试重复扣款\nVERDICT: FAIL'
                  : '已修复并通过。\nVERDICT: PASS',
            };
          }
          if (sid === 's-bld') {
            return { transcript: '已加幂等锁。\nREPAIR_DECISION: ACCEPT_ALL' };
          }
          return undefined;
        },
      });
      const g = makeGroup();
      const orch = new RaceOrchestrator(h.host, [g]);
      orch.resume(g.id);
      await flush(240);

      expect(g.stage).toBe('done');
      const a1Prompts = h.prompts.filter((p) => p.sessionId === 's-a1');
      expect(a1Prompts).toHaveLength(2);
      expect(a1Prompts[0]!.text).toContain(reqSupplement);
      expect(a1Prompts[0]!.text).toContain('前序历史参考数据大块');
      expect(a1Prompts[0]!.attachments).toEqual(['/safe/1.png']);
      expect(g.roleDeliveredSpecs?.auditor?.specHash).toBe(computeRequirementSpecHash(g));

      // 第 1 轮复审：省略需求与参考块、不重发附件、仍携带上轮必改项（且不含执行者自辩）
      expect(a1Prompts[1]!.text).not.toContain(reqSupplement);
      expect(a1Prompts[1]!.text).not.toContain('前序历史参考数据大块');
      expect(a1Prompts[1]!.attachments).toBeUndefined();
      expect(a1Prompts[1]!.text).toContain('src/pay.ts:10 缺少幂等锁');
      expect(a1Prompts[1]!.text).not.toContain('已加幂等锁');
    }

    // 2) compact 事件后：下一轮复审必须回退全量重发需求与冻结附件
    {
      let harnessRef!: ReturnType<typeof makeHarness>;
      harnessRef = makeHarness({
        collectHostChangeClue: async () => '- [M] src/host-only.ts',
        readStagedBundle: async () => ({
          version: 1,
          raceId: 'race-multi-audit',
          createdAt: 1,
          launchSupplement: reqSupplement,
          stagedContextBlock: stagedBlock,
        }),
        resolveStagedAttachmentPath: async (_id, f) => `/safe/${f}`,
        autoRespond: (sid, _text, count) => {
          if (sid === 's-a1') {
            return {
              transcript:
                count === 1
                  ? '### 必须修复的问题\n1. 位置: src/pay.ts:10 缺少幂等锁；触发：并发重试重复扣款\nVERDICT: FAIL'
                  : '已修复并通过。\nVERDICT: PASS',
            };
          }
          if (sid === 's-bld') {
            harnessRef.emitDomainEvent('s-a1', {
              type: 'tool.upsert',
              toolCallId: 'cmp-1',
              toolKind: 'compact',
              status: 'completed',
              title: '已压缩上下文：120k (80.0%) → 20k (13.3%) · 释放 100k (66.7%)',
            });
            return { transcript: '已加幂等锁。\nREPAIR_DECISION: ACCEPT_ALL' };
          }
          return undefined;
        },
      });
      const g = makeGroup();
      const orch = new RaceOrchestrator(harnessRef.host, [g]);
      orch.resume(g.id);
      await flush(240);

      const a1Prompts = harnessRef.prompts.filter((p) => p.sessionId === 's-a1');
      expect(a1Prompts).toHaveLength(2);
      expect(a1Prompts[1]!.text).toContain(reqSupplement);
      expect(a1Prompts[1]!.text).toContain('前序历史参考数据大块');
      expect(a1Prompts[1]!.attachments).toEqual(['/safe/1.png']);
    }

    // 3) 模拟进程重启恢复（新 Orchestrator 实例，持久化 roleDeliveredSpecs 仍在）：回退全量重发需求与冻结附件
    {
      const reqHash = computeRequirementSpecHash(makeGroup());
      const g = makeGroup({
        repairRound: 1,
        roleDeliveredSpecs: {
          auditor: { sessionId: 's-a1', specHash: reqHash, attachmentsDelivered: true },
        },
        repairHistory: [
          {
            round: 1,
            trigger: { passed: false, issues: ['src/pay.ts:10 缺少幂等锁；触发：并发重试'], body: '' },
            decision: 'accept_all',
            startedAt: 1,
            endedAt: 2,
          },
        ],
      });
      const h = makeHarness({
        readStagedBundle: async () => ({
          version: 1,
          raceId: 'race-multi-audit',
          createdAt: 1,
          launchSupplement: reqSupplement,
          stagedContextBlock: stagedBlock,
        }),
        resolveStagedAttachmentPath: async (_id, f) => `/safe/${f}`,
        autoRespond: () => ({ transcript: '复核通过。\nVERDICT: PASS' }),
      });
      const orch = new RaceOrchestrator(h.host, [g]);
      orch.resume(g.id);
      await flush(160);

      const a1Prompt = h.prompts.find((p) => p.sessionId === 's-a1')!;
      expect(a1Prompt.text).toContain(reqSupplement);
      expect(a1Prompt.text).toContain('前序历史参考数据大块');
      expect(a1Prompt.attachments).toEqual(['/safe/1.png']);
      expect(a1Prompt.text).toContain('src/pay.ts:10 缺少幂等锁');
    }

    // 4) 同进程换会话（sessionId 变化但持久化 ack 存在）→ 必须回退全量重发需求与附件
    {
      const reqHash = computeRequirementSpecHash(makeGroup());
      const g = makeGroup({
        sessions: { builder: 's-bld', auditor: 's-a1-new' },
        repairRound: 1,
        roleDeliveredSpecs: {
          auditor: { sessionId: 's-a1-old', specHash: reqHash, attachmentsDelivered: true },
        },
        repairHistory: [
          {
            round: 1,
            trigger: { passed: false, issues: ['src/pay.ts:10 缺少幂等锁；触发：并发重试'], body: '' },
            decision: 'accept_all',
            startedAt: 1,
            endedAt: 2,
          },
        ],
      });
      const h = makeHarness({
        readStagedBundle: async () => ({
          version: 1,
          raceId: 'race-multi-audit',
          createdAt: 1,
          launchSupplement: reqSupplement,
          stagedContextBlock: stagedBlock,
        }),
        resolveStagedAttachmentPath: async (_id, f) => `/safe/${f}`,
        autoRespond: () => ({ transcript: '复核通过。\nVERDICT: PASS' }),
      });
      const orch = new RaceOrchestrator(h.host, [g]);
      orch.resume(g.id);
      await flush(160);

      const newPrompt = h.prompts.find((p) => p.sessionId === 's-a1-new')!;
      expect(newPrompt.text).toContain(reqSupplement);
      expect(newPrompt.attachments).toEqual(['/safe/1.png']);
    }

    // 5) 迟到 ACK 竞态 + session.contextLost：装配后、派发受理前发生压缩丢失 → 不得重新写绿账本，下一轮必须全量
    {
      const reqHash = computeRequirementSpecHash(makeGroup());
      let promptSeq = 0;
      const listeners = new Map<string, (reason: string) => void>();
      const domainListeners = new Set<(batch: readonly { sessionId: string; event: Record<string, unknown> }[]) => void>();
      const recordedPrompts: Array<{ sessionId: string; text: string; attachments?: string[] }> = [];
      const transcripts = new Map<string, string>();
      const host: RaceSessionHost = {
        spawn: async () => 's-a1',
        prompt: async (sessionId, text, _effort, attachments) => {
          recordedPrompts.push({ sessionId, text, ...(attachments?.length ? { attachments } : {}) });
          if (sessionId === 's-a1') {
            promptSeq += 1;
            if (promptSeq === 1) {
              transcripts.set(sessionId, '### 必须修复的问题\n1. 位置: src/pay.ts:10 缺少幂等锁；触发：并发重试\nVERDICT: FAIL');
              listeners.get(sessionId)?.('end_turn');
              return;
            }
            if (promptSeq === 2) {
              // 模拟 round 1 精简提示词装配后、prompt 返回(onFirstDispatched)前发生 session.contextLost
              for (const l of domainListeners) {
                l([{ sessionId: 's-a1', event: { type: 'session.contextLost' } }]);
              }
              transcripts.set(sessionId, '### 必须修复的问题\n1. 位置: src/pay.ts:10 仍缺幂等锁；触发：并发重试\nVERDICT: FAIL');
              listeners.get(sessionId)?.('end_turn');
              return;
            }
            transcripts.set(sessionId, '已修复。\nVERDICT: PASS');
            listeners.get(sessionId)?.('end_turn');
            return;
          }
          transcripts.set(sessionId, '已修复。\nREPAIR_DECISION: ACCEPT_ALL');
          listeners.get(sessionId)?.('end_turn');
        },
        cancelTurn: () => undefined,
        transcript: (sid) => transcripts.get(sid) ?? '',
        changesDigest: async () => 'M src/pay.ts (+3/-1)',
        onTurnEnded: (sid, cb) => {
          listeners.set(sid, (reason) => cb(reason, undefined, false, undefined));
          return () => listeners.delete(sid);
        },
        subscribeDomainEvents: (listener) => {
          const wrapped = listener as (batch: readonly { sessionId: string; event: Record<string, unknown> }[]) => void;
          domainListeners.add(wrapped);
          return () => domainListeners.delete(wrapped);
        },
        readStagedBundle: async () => ({
          version: 1,
          raceId: 'race-multi-audit',
          createdAt: 1,
          launchSupplement: reqSupplement,
          stagedContextBlock: stagedBlock,
        }),
        resolveStagedAttachmentPath: async (_id, f) => `/safe/${f}`,
        emit: () => undefined,
        persist: () => undefined,
      };
      const g = makeGroup();
      const orch = new RaceOrchestrator(host, [g]);
      orch.resume(g.id);
      await flush(320);

      const a1Prompts = recordedPrompts.filter((p) => p.sessionId === 's-a1');
      expect(a1Prompts).toHaveLength(3);
      // 第 1 次复审（round 1）按正常缓存省略
      expect(a1Prompts[1]!.text).not.toContain(reqSupplement);
      expect(a1Prompts[1]!.attachments).toBeUndefined();
      // 因 round 1 期间发生了 session.contextLost，迟到 ACK 未能把账本重新盖绿 → round 2 必须回全量 + 重发附件
      expect(a1Prompts[2]!.text).toContain(reqSupplement);
      expect(a1Prompts[2]!.attachments).toEqual(['/safe/1.png']);
      expect(g.roleDeliveredSpecs?.auditor?.specHash).toBe(reqHash);
    }

    // 6) 无附件赛事：round 1 仍可正常省略重复需求（不被 attachmentsDelivered=false 误阻塞）
    {
      const h = makeHarness({
        readStagedBundle: async () => ({
          version: 1,
          raceId: 'race-multi-audit',
          createdAt: 1,
          launchSupplement: reqSupplement,
          stagedContextBlock: stagedBlock,
        }),
        autoRespond: (sid, _text, count) => {
          if (sid === 's-a1') {
            return {
              transcript:
                count === 1
                  ? '### 必须修复的问题\n1. 位置: src/pay.ts:10 缺少幂等锁；触发：并发重试\nVERDICT: FAIL'
                  : '已通过。\nVERDICT: PASS',
            };
          }
          return { transcript: '已修。\nREPAIR_DECISION: ACCEPT_ALL' };
        },
      });
      const g = makeGroup({ attachmentManifest: undefined });
      const orch = new RaceOrchestrator(h.host, [g]);
      orch.resume(g.id);
      await flush(240);

      const a1Prompts = h.prompts.filter((p) => p.sessionId === 's-a1');
      expect(a1Prompts).toHaveLength(2);
      expect(a1Prompts[1]!.text).not.toContain(reqSupplement);
      expect(a1Prompts[1]!.text).not.toContain('前序历史参考数据大块');
    }

    // 7) round 0 自动重试（未交卷）不得跳过冻结附件
    {
      const h = makeHarness({
        readStagedBundle: async () => ({
          version: 1,
          raceId: 'race-multi-audit',
          createdAt: 1,
          launchSupplement: reqSupplement,
        }),
        resolveStagedAttachmentPath: async (_id, f) => `/safe/${f}`,
        autoRespond: (sid, _text, count) => {
          if (sid === 's-a1') {
            return { transcript: count === 1 ? '还没查完…' : '核验通过。\nVERDICT: PASS' };
          }
          return undefined;
        },
      });
      const g = makeGroup();
      const orch = new RaceOrchestrator(h.host, [g]);
      orch.resume(g.id);
      await flush(200);

      const a1Prompts = h.prompts.filter((p) => p.sessionId === 's-a1');
      expect(a1Prompts).toHaveLength(2);
      expect(a1Prompts[0]!.attachments).toEqual(['/safe/1.png']);
      expect(a1Prompts[1]!.attachments).toEqual(['/safe/1.png']);
    }
  });
});
