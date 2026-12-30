import { describe, expect, it } from 'vitest';

import {
  buildRaceBattleReportModel,
  canExportRaceBattleReport,
  cleanModelDisplayName,
  type RaceBattleReportOptions,
} from './raceBattleReport';
import { buildRaceBattleReportMarkdown } from './raceBattleReportMarkdown';
import type { RaceViewModel } from './raceViewModel';

const CJK_RE = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;

function makeRaceViewModel(overrides: Partial<RaceViewModel> = {}): RaceViewModel {
  return {
    head: { producerEpoch: 1, seq: 10, revision: 5 },
    id: 'race-test-1',
    mode: 'full',
    prompt: '重构 /home/dev/project/src/state.ts 多引擎状态机与跨端同步',
    stage: 'done',
    circuitRank: 5,
    fillRank: 6,
    stageClock: { running: false, elapsedMs: 0, clockId: 'race-test-1:done' },
    outcomeKind: 'delivered',
    delivered: true,
    running: false,
    needsAttention: false,
    canResumeDirectly: false,
    awaitingDecision: false,
    awaitingFinalize: false,
    preJudgeReviewing: false,
    preJudgeMode: 'suggest',
    adoptStrategy: 'preferB',
    annotationsCount: 0,
    artifacts: { planA: true, planB: true, rebuttalA: true, rebuttalB: true },
    finalPlanVersion: 2,
    hasFinalPlan: true,
    audit: {
      passed: true,
      issues: [],
      hasBody: true,
      subAudits: [
        { role: 'auditor', presetId: 'builtin:security', label: '安全与权限', passed: true, issues: [], hasBody: true },
        { role: 'auditor2', presetId: 'builtin:edge', label: '边界与回归', passed: true, issues: [], hasBody: true },
      ],
    },
    auditRoleBindings: {
      auditor: { presetId: 'builtin:security', focusPrompt: '', isBuiltinText: true },
      auditor2: { presetId: 'builtin:edge', focusPrompt: '', isBuiltinText: true },
    },
    repairRound: 1,
    maxRepairRounds: 5,
    repairHistory: [
      {
        round: 1,
        trigger: {
          passed: false,
          issues: ['未校验 /home/dev/project/src/auth.ts 越权路径', '并发重入导致旧状态回写'],
        },
        decision: 'accept_all',
        outcome: { passed: true, issues: [] },
        startedAt: 1_700_000_000_000,
        endedAt: 1_700_000_060_000,
      },
    ],
    roles: {
      racerA: { engine: 'dsh', modelId: 'deepseek-official/deepseek-r1', effort: 'high' },
      racerB: { engine: 'omp', modelId: 'minimax-cn/MiniMax-M4', effort: 'xhigh' },
      judge: { engine: 'omp', modelId: 'minimax/MiniMax-M4' },
      builder: { engine: 'codex', modelId: 'gpt-5.4' },
      auditor: { engine: 'claude', modelId: 'sonnet' },
      auditor2: { engine: 'codex', modelId: 'gpt-5.4' },
      preJudge: { engine: 'kimi', modelId: 'kimi-k2' },
    },
    sessions: { racerA: 's-a', racerB: 's-b', judge: 's-j', builder: 's-build', auditor: 's-aud1', auditor2: 's-aud2' },
    eliminated: [],
    availableRoles: ['racerA', 'racerB', 'preJudge', 'judge', 'builder', 'auditor', 'auditor2'],
    pitRoles: ['racerA', 'racerB', 'judge', 'builder', 'auditor', 'auditor2'],
    roleViews: {
      racerA: {
        role: 'racerA',
        memberStatus: 'finished',
        finished: true,
        active: false,
        hasSession: true,
        presetLocked: false,
        displayModelLabel: 'deepseek-official/deepseek-r1',
        inputTokens: 48_000,
        outputTokens: 6_200,
        costUsd: 0.42,
        canStop: false,
        canRetry: false,
        canTune: false,
        canEliminate: false,
      },
      racerB: {
        role: 'racerB',
        memberStatus: 'finished',
        finished: true,
        active: false,
        hasSession: true,
        presetLocked: false,
        displayModelLabel: 'minimax-cn/MiniMax-M4',
        inputTokens: 39_000,
        outputTokens: 5_400,
        costUsd: 0.28,
        canStop: false,
        canRetry: false,
        canTune: false,
        canEliminate: false,
      },
      builder: {
        role: 'builder',
        memberStatus: 'finished',
        finished: true,
        active: false,
        hasSession: true,
        presetLocked: false,
        displayModelLabel: 'GPT-5.4',
        builderChangeSummary: { fileCount: 7, canRollback: true },
        canStop: false,
        canRetry: false,
        canTune: false,
        canEliminate: false,
      },
    },
    availableCommands: [],
    banner: { kind: 'none', haltedAvailable: false, canResumeDirectly: false, canRevokeAdopt: false, tuneableRoles: [] },
    pill: { kind: 'done', action: 'open', roleError: false },
    noticeSignature: 'done:race-test-1',
    stats: {
      planning: { durationMs: 92_000, inputTokens: 87_000, outputTokens: 11_600, cachedTokens: 45_000, costUsd: 0.7, roleDurations: { racerA: 92_000, racerB: 78_000 } },
      rebuttal: { durationMs: 54_000, inputTokens: 64_000, outputTokens: 7_200, cachedTokens: 42_000, costUsd: 0.32 },
      judging: { durationMs: 41_000, inputTokens: 52_000, outputTokens: 4_800, cachedTokens: 30_000, costUsd: 0.24 },
      building: { durationMs: 120_000, inputTokens: 110_000, outputTokens: 9_100, cachedTokens: 76_000, costUsd: 0.35 },
      auditing: { durationMs: 65_000, inputTokens: 70_000, outputTokens: 4_200, cachedTokens: 45_000, costUsd: 0.22 },
      repairing: { durationMs: 48_000, inputTokens: 45_000, outputTokens: 3_500, cachedTokens: 28_000, costUsd: 0.14 },
    },
    bodies: {
      artifacts: {
        rebuttalA:
          '## ⚔ 反驳\n- 选手 B 缺少断开重连后的兜底重发队列设计，并且没有明确在旧会话被销毁后如何防止迟到事件回写覆盖新会话状态，这一块在多端并发场景下会产生非常隐蔽的状态错乱与脏数据风险。\n## 🤝 吸纳\n- 认可选手 B 的原子迁移设计。',
        rebuttalB: '## ⚔ 反驳\n- 选手 A 的局部缓存会引发双端读数分叉。',
      },
      finalPlan: `
# 一、最终方案
1. 实施状态机迁移（路径 /home/dev/project/src/state.ts，严禁泄露 sk-secret1234567890）。

# 二、设计溯源
| 设计点 | 来源 | 说明 |
| --- | --- | --- |
| 状态机隔离 | 选手 B | 核心主干 |
| 投影单调序列 | 选手 A | 跨端一致 |
| 原子落盘 | 共识 | 双方一致 |
| 兼容旧字段 | 裁判补充 | 必须粘合 |
| 点 5 | 选手 B | 明细 5 |
| 点 6 | 选手 B | 明细 6 |
| 点 7 | 选手 A | 明细 7 |
| 点 8 | 共识 | 明细 8 |
| 点 9 | 选手 B | 明细 9 |

# 三、取舍说明
- 舍弃双份缓存以降低复杂度。
`,
    },
    createdAt: 1_735_344_000_000,
    updatedAt: 1_735_344_500_000,
    ...overrides,
  };
}

const DEFAULT_OPTS: RaceBattleReportOptions = {
  lang: 'zh',
  currency: 'cny',
  cnyRate: 7.2,
  privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
};

describe('cleanModelDisplayName', () => {
  it('strips API provider prefixes without breaking spaced slashes', () => {
    expect(cleanModelDisplayName('deepseek-official/deepseek-r1')).toBe('deepseek-r1');
    expect(cleanModelDisplayName('minimax-cn/MiniMax-M4')).toBe('MiniMax-M4');
    expect(cleanModelDisplayName('openrouter/anthropic/claude-opus-4-6')).toBe('claude-opus-4-6');
    expect(cleanModelDisplayName('relay-hub/gateway-agent-x')).toBe('gateway-agent-x');
    expect(cleanModelDisplayName('vendor/model-x/')).toBe('model-x');
    expect(cleanModelDisplayName('Llama 3.1 8B / FP8')).toBe('Llama 3.1 8B / FP8');
    expect(cleanModelDisplayName('Claude Opus 4.6')).toBe('Claude Opus 4.6');
  });
});

describe('canExportRaceBattleReport', () => {
  it('gates early planning stages and enables judging-with-plan, audit, and done races', () => {
    expect(canExportRaceBattleReport(undefined)).toBe(false);
    expect(canExportRaceBattleReport({ stage: 'planning', hasFinalPlan: false, audit: undefined })).toBe(false);
    expect(canExportRaceBattleReport({ stage: 'judging', hasFinalPlan: true, audit: undefined })).toBe(true);
    expect(canExportRaceBattleReport({ stage: 'done', hasFinalPlan: false, audit: undefined })).toBe(true);
  });
});

describe('buildRaceBattleReportModel & Markdown', () => {
  it('strips provider prefixes, uses real Agent+Model names with zero jargon/ABC aliases, and preserves full Markdown details', () => {
    const model = buildRaceBattleReportModel(makeRaceViewModel(), {
      ...DEFAULT_OPTS,
      includeFinalPlan: true,
      overrides: { note: '这局关键在于并发重入边界' },
    });

    expect(model.verdict.tone).toBe('ok');
    expect(model.title).not.toContain('/home/dev/project');
    expect(model.title).toContain('state.ts');
    expect(model.racers[0]!.modelName).toBe('deepseek-r1');
    expect(model.racers[1]!.modelName).toBe('MiniMax-M4');
    expect(model.racers[1]!.isWinner).toBe(true);
    expect(model.racers[1]!.statusTag).toBe('方案胜出');
    expect(model.winner?.displayIdentity).toBe('Oh My Pi · MiniMax-M4');
    expect(model.audit.loop?.kind).toBe('fixed_pass');
    expect(model.audit.loop?.label).toBe('进站修复 ×1 · 已过审');

    // 多路审计逐条列出真实引擎与模型
    const auditorSupports = model.supportRoles.filter((s) => s.roleKey === 'auditor');
    expect(auditorSupports).toHaveLength(2);
    expect(auditorSupports.map((a) => a.engine)).toEqual(['claude', 'codex']);

    // 全量设计来源与反驳原文不截断
    expect(model.markdownDetails.provenance?.rows).toHaveLength(9);
    expect(model.markdownDetails.rebuttals[0]!.text).toContain('脏数据风险');
    expect(model.markdownDetails.rebuttals[0]!.actorLabel).toBe('DeepSeek Harness · deepseek-r1');
    expect(model.markdownDetails.rebuttals[0]!.targetLabel).toBe('Oh My Pi · MiniMax-M4');
    expect(model.markdownDetails.rawModelConfigs.some((c) => c.rawModelId === 'deepseek-official/deepseek-r1')).toBe(true);
    expect(model.markdownDetails.finalPlanMarkdown).not.toContain('sk-secret1234567890');
    expect(model.markdownDetails.finalPlanMarkdown).not.toContain('/home/dev/project');

    const md = buildRaceBattleReportMarkdown(model);
    expect(md).not.toContain('主框架');
    expect(md).not.toContain('定稿版本');
    expect(md).not.toContain('血统');
    expect(md).not.toContain('选手 A');
    expect(md).not.toContain('选手 B');
    expect(md).toContain('最终方案设计来源');
    expect(md).toContain('展开全部 9 条设计来源明细');
    expect(md).toContain('这局关键在于并发重入边界');
    expect(md).toContain('最终方案正文（已脱敏）');
  });

  it('disambiguates identical Agent + Model racers using effort first, then #1/#2 fallback', () => {
    const byEffort = buildRaceBattleReportModel(
      makeRaceViewModel({
        roles: {
          racerA: { engine: 'claude', modelId: 'opus', effort: 'high' },
          racerB: { engine: 'claude', modelId: 'opus', effort: 'xhigh' },
        },
        roleViews: {},
      }),
      DEFAULT_OPTS,
    );
    expect(byEffort.racers[0]!.disambiguator).toBe('High');
    expect(byEffort.racers[1]!.disambiguator).toBe('Extra high');
    expect(byEffort.racers[0]!.displayIdentity).not.toBe(byEffort.racers[1]!.displayIdentity);

    const byIndex = buildRaceBattleReportModel(
      makeRaceViewModel({
        roles: {
          racerA: { engine: 'claude', modelId: 'opus', effort: 'high' },
          racerB: { engine: 'claude', modelId: 'opus', effort: 'high' },
        },
        roleViews: {},
      }),
      DEFAULT_OPTS,
    );
    expect(byIndex.racers[0]!.disambiguator).toBe('#1');
    expect(byIndex.racers[1]!.disambiguator).toBe('#2');
  });

  it('honestly represents clean pass, mid-race, overridden, undelivered, and aborted outcomes', () => {
    const cleanPass = buildRaceBattleReportModel(
      makeRaceViewModel({ mode: 'plan_only', finalPlanVersion: 3, audit: undefined, repairHistory: undefined, repairRound: 0 }),
      DEFAULT_OPTS,
    );
    expect(cleanPass.verdict.label).toBe('方案已定稿');
    expect(cleanPass.verdict.label).not.toContain('v3');
    expect(cleanPass.telemetry.filesChangedCount).toBeUndefined();

    const zeroRepairCode = buildRaceBattleReportModel(
      makeRaceViewModel({ repairRound: 0, repairHistory: undefined }),
      DEFAULT_OPTS,
    );
    expect(zeroRepairCode.audit.loop?.kind).toBe('clean_pass');
    expect(zeroRepairCode.audit.loop?.label).toBe('直通冲线 · 0 轮修复');

    const midRace = buildRaceBattleReportModel(
      makeRaceViewModel({
        stage: 'building',
        outcomeKind: undefined,
        delivered: false,
        audit: undefined,
        repairHistory: undefined,
        repairRound: 0,
        stageClock: { running: true, elapsedMs: 35_000, clockId: 'r:building' },
      }),
      DEFAULT_OPTS,
    );
    expect(midRace.verdict.tone).toBe('accent');

    const overridden = buildRaceBattleReportModel(
      makeRaceViewModel({
        outcomeKind: 'overridden',
        delivered: true,
        auditOverridden: true,
        audit: { passed: false, issues: [], hasBody: true },
        repairHistory: undefined,
        repairRound: 0,
      }),
      DEFAULT_OPTS,
    );
    expect(overridden.audit.loop?.kind).toBe('overridden');
    expect(overridden.audit.loop?.label).toBe('审计未过 · 人工放行');

    const undelivered = buildRaceBattleReportModel(
      makeRaceViewModel({
        outcomeKind: 'undelivered',
        delivered: false,
        repairRound: 5,
        maxRepairRounds: 5,
        audit: { passed: false, issues: ['未通过'], hasBody: true },
      }),
      DEFAULT_OPTS,
    );
    expect(undelivered.audit.loop?.kind).toBe('undelivered');
    expect(undelivered.audit.loop?.label).toBe('5/5 轮 · 未交付');

    const aborted = buildRaceBattleReportModel(
      makeRaceViewModel({ outcomeKind: 'aborted', delivered: false }),
      DEFAULT_OPTS,
    );
    expect(aborted.audit.loop?.kind).toBe('aborted');
  });

  it('produces English Markdown with zero CJK leakage and respects privacy toggles', () => {
    const enModel = buildRaceBattleReportModel(
      makeRaceViewModel({
        prompt: 'Refactor multi-engine state machine',
        bodies: {
          artifacts: {
            rebuttalA: '## Rebuttal\n- Racer B misses reconnect backpressure handling.',
          },
          finalPlan:
            '## II. Design Provenance\n| Design Point | Source | Notes |\n| --- | --- | --- |\n| Guard | Racer B | Safe |',
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        nowMs: Date.UTC(2026, 5, 15, 12, 0, 0),
        privacy: { redactPaths: true, hideAuditDetails: true, hideCost: true },
      },
    );
    expect(enModel.dateLabel).toBe('2026-06-15');
    expect(enModel.audit.votes.map((v) => v.label)).toEqual(['Security & Auth', 'Edge & Regression']);
    const md = buildRaceBattleReportMarkdown(enModel);
    expect(CJK_RE.test(md)).toBe(false);
    expect(md).toContain('Generated by [CyberSlots]');
    expect(md).not.toContain('Est. Cost');
    expect(md).toContain('Audit details redacted');
    expect(md).not.toContain('Primary');
    expect(md).not.toContain('Racer A');
    expect(md).not.toContain('Racer B');
  });

  it('handles build_audit and audit_repair (no builder ran)', () => {
    const buildAudit = buildRaceBattleReportModel(
      makeRaceViewModel({
        mode: 'build_audit',
        stats: { building: { durationMs: 0, inputTokens: 1000, outputTokens: 200 }, auditing: { durationMs: 10_000, inputTokens: 1000, outputTokens: 200 } },
      }),
      DEFAULT_OPTS,
    );
    expect(buildAudit.racers).toHaveLength(0);
    expect(buildAudit.telemetry.stages.find((s) => s.stage === 'building')?.durationMs).toBe(0);

    const cleanAuditRepair = buildRaceBattleReportModel(
      makeRaceViewModel({
        mode: 'audit_repair',
        repairRound: 0,
        repairHistory: undefined,
        sessions: { auditor: 's-aud1' },
        stats: { auditing: { durationMs: 12_000, inputTokens: 1000, outputTokens: 200 } },
        roleViews: {},
      }),
      DEFAULT_OPTS,
    );
    expect(cleanAuditRepair.supportRoles.some((r) => r.roleKey === 'builder')).toBe(false);
  });

  it('hardens security/alias/audit edges: rawModelId redaction, </details> escaping, code-fence safe aliases, singular 1 issue, partial subAudits, aborted crew, and EN label priority', () => {
    const edgeRace = makeRaceViewModel({
      roles: {
        racerA: { engine: 'claude', modelId: '/home/alice/models/local-a', effort: 'high' },
        racerB: { engine: 'codex', modelId: 'C:\\Users\\bob\\models\\m2', effort: 'high' },
        builder: { engine: 'codex', modelId: 'gpt-5.4' },
        auditor: { engine: 'claude', modelId: 'sonnet' },
        auditor2: { engine: 'codex', modelId: 'gpt-5.4' },
      },
      roleViews: {
        racerA: {
          role: 'racerA',
          memberStatus: 'finished',
          finished: true,
          active: false,
          hasSession: true,
          presetLocked: false,
          displayModelLabel: 'Default（跟随登录）',
          canStop: false,
          canRetry: false,
          canTune: false,
          canEliminate: false,
        },
      },
      audit: {
        passed: false,
        issues: ['Only one bug'],
        hasBody: true,
        subAudits: [{ role: 'auditor', presetId: 'builtin:security', passed: false, issues: ['Only one bug'], hasBody: true }],
      },
      repairHistory: [
        {
          round: 1,
          trigger: { passed: false, issues: [] },
          decision: 'accept_all',
          outcome: { passed: false, issues: ['Still failing on timeout'] },
          startedAt: 1,
          endedAt: 2,
        },
      ],
      bodies: {
        finalPlan: [
          '该方案 API 设计与本方案 Auth 模块需保持兼容，Plan A wins over plan B.',
          'Inline `<details>` stays literal; split on ` ``` ` here.',
          '````md\n```\nconst a = "Plan A";\n```\n````',
          '~~~js\nconst b = "Plan A";\n~~~',
          '</details><script>alert(1)</script><img src=x onerror=alert(2)>',
          '<!-- unclosed',
          '',
          '# 二、设计溯源',
          '| 设计点 | 来源 | 说明 |',
          '| --- | --- | --- |',
          ...Array.from({ length: 9 }, (_, i) => `| 点${i} | 选手 A | ${i === 0 ? '</details><script>x</script>' : 'ok'} |`),
        ].join('\n'),
      },
    });
    const edgeModel = buildRaceBattleReportModel(edgeRace, {
      lang: 'en',
      currency: 'usd',
      cnyRate: 7.2,
      includeFinalPlan: true,
      privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
    });
    // 部分 subAudits 未完成时，未出结果的 auditor2 不得误领 auditor 的失败票
    expect(edgeModel.audit.votes).toHaveLength(1);
    expect(edgeModel.audit.votes[0]!.issueCountText).toBe('1');
    // rawModelId 与 Windows/POSIX modelName 均不得泄漏本机路径
    expect(edgeModel.racers[0]!.modelName).toBe('local-a');
    expect(edgeModel.racers[1]!.modelName).toBe('m2');
    expect(edgeModel.markdownDetails.rawModelConfigs).toHaveLength(0);
    const md = buildRaceBattleReportMarkdown(edgeModel);
    expect(md).not.toContain('/home/alice');
    expect(md).not.toContain('C:\\Users\\bob');
    expect(md).toContain('方案 API');
    expect(md).toContain('方案 Auth');
    expect(md).toContain('Inline `<details>` stays literal');
    expect(md).toContain('const a = "Plan A";');
    expect(md).toContain('const b = "Plan A";');
    expect(md).toContain('1 issue');
    expect(md).not.toContain('1 issues');
    expect(md).toContain('Still failing on timeout');
    expect(md).not.toContain('</details><script>');
    expect(md).not.toContain('<img src=x onerror=alert(2)>');
    expect(md).toContain('&lt;/details>&lt;script>alert(1)&lt;/script>');
    expect(md).toContain('&lt;!-- unclosed');
    expect(md).toContain('&lt;/details>&lt;script>x&lt;/script>');
    expect(md).not.toContain('跟随登录'); // 英文战报优先按 lang 解析，不泄中文 displayModelLabel

    // EN 下 Claude 第三方网关映射不得泄漏全角「（Sonnet）」
    const gwEn = buildRaceBattleReportModel(
      makeRaceViewModel({
        prompt: '```\n</details><script>alert(1)</script>',
        modelLabels: { sonnet: 'glm-4.5' },
        repairRound: 0,
        repairHistory: undefined,
        auditRoleBindings: undefined,
        roles: {
          racerA: { engine: 'claude', modelId: 'sonnet', effort: 'high' },
          racerB: { engine: 'codex', modelId: '<img src=x onerror=alert(1)>', effort: 'high' },
          auditor: { engine: 'claude', modelId: 'sonnet' },
        },
        audit: {
          passed: true,
          issues: [],
          hasBody: true,
          subAudits: [{ role: 'auditor', label: 'Custom </details><script>vote</script>', passed: true, issues: [], hasBody: true }],
        },
        bodies: {
          finalPlan:
            '```js\r\nconst x = "Plan A";\r\n</details>\r\n```\r\n<details\nopen><details\r\nopen><img\r\nsrc=x onerror=alert(1)><source\r\nonerror=alert(2)>\n\\`<script>alert(3)</script>`\n\\\\\\`<img src=x onerror=alert(4)>`\n<xmp></details></xmp><plaintext>tail\n~~~js\nbar\r~~~\n<script>alert(5)</script>\n```md\nunclosed',
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        includeFinalPlan: true,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    expect(gwEn.racers[0]!.modelName).toBe('glm-4.5');
    const gwMd = buildRaceBattleReportMarkdown(gwEn);
    expect(CJK_RE.test(gwMd)).toBe(false);
    expect(gwMd).toContain('const x = "Plan A";');
    expect(gwMd).not.toContain('<script>alert(1)</script>');
    expect(gwMd).not.toContain('<script>alert(3)</script>');
    expect(gwMd).not.toContain('<script>alert(5)</script>');
    expect(gwMd).not.toContain('<img src=x onerror=alert(1)>');
    expect(gwMd).not.toContain('<img src=x onerror=alert(4)>');
    expect(gwMd).not.toContain('<script>vote</script>');
    expect(gwMd).not.toContain('<details\nopen>');
    expect(gwMd).not.toContain('<details\r\nopen>');
    expect(gwMd).not.toContain('<img\r\nsrc=x');
    expect(gwMd).not.toContain('<source\r\nonerror');
    expect(gwMd).not.toContain('<xmp>');
    expect(gwMd).not.toContain('<plaintext>');
    expect(gwMd).toContain('&lt;details\nopen>');
    expect(gwMd).toContain('&lt;img\nsrc=x');
    expect(gwMd).toContain('&lt;source\nonerror');
    expect(gwMd).toContain('&lt;script>alert(3)&lt;/script>');
    expect(gwMd).toContain('&lt;img src=x onerror=alert(4)>');
    expect(gwMd).toContain('&lt;script>alert(5)&lt;/script>');
    expect(gwMd).toContain('&lt;xmp>');
    expect(gwMd).toContain('&lt;plaintext>');
    expect(gwMd).toContain('unclosed\n```\n\n</details>');

    // 未知/自定义引擎、slash+pass= 模型 ID、空白顶层审计 issue 回退去重、单遍别名替换（防 "Plan B Custom" 级联）
    const r7Model = buildRaceBattleReportModel(
      makeRaceViewModel({
        roles: {
          racerA: { engine: 'unknown-engine' as never, modelId: 'Plan B Custom' },
          racerB: { engine: 'codex', modelId: 'vendor/pass=modelsecret456' },
          auditor: { engine: 'claude', modelId: 'sonnet' },
          auditor2: { engine: 'codex', modelId: 'gpt-5.4' },
        },
        roleViews: {},
        repairHistory: undefined,
        repairRound: 0,
        audit: {
          passed: false,
          issues: ['   '],
          hasBody: true,
          subAudits: [
            { role: 'auditor', passed: false, issues: ['Shared bug', 'Unique A'], hasBody: true },
            { role: 'auditor2', passed: false, issues: ['shared bug', 'Unique B'], hasBody: true },
          ],
        },
        bodies: {
          finalPlan: 'Plan A beats Plan B.',
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        includeFinalPlan: true,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    expect(r7Model.audit.totalCaughtIssues).toBe(3);
    expect(r7Model.audit.topIssues).toEqual(['Shared bug', 'Unique A', 'Unique B']);
    expect(r7Model.markdownDetails.finalPlanMarkdown).toBe('Plan B Custom beats pass=[redacted].');
    const r7Md = buildRaceBattleReportMarkdown(r7Model);
    expect(r7Md).not.toContain('modelsecret456');

    // Round 8 回归：全量 HTML 标签转义（<image> / <p onclick> / <frameset> / <pre> / javascript:）、vendor/password=!... 模型 ID 与 cnyRate 兜底
    const r8Model = buildRaceBattleReportModel(
      makeRaceViewModel({
        roles: {
          racerA: { engine: 'claude', modelId: 'opus' },
          racerB: { engine: 'codex', modelId: 'vendor/password=!bangsecret123' },
        },
        roleViews: {},
        bodies: {
          finalPlan: [
            '<image src=x onerror=alert(1)><html onload=alert(2)><p onmouseover=alert(3)>hi</p><pre>raw</pre>',
            '<!DOCTYPE html><frameset onload=alert(4)></frameset><keygen autofocus onfocus=alert(5)>',
            '[click](javascript:alert(6)) [data](data:text/html,hi) <https://example.com> Record<ExampleId, string>',
          ].join('\n'),
        },
      }),
      {
        lang: 'en',
        currency: 'cny',
        cnyRate: Number.NaN,
        includeFinalPlan: true,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const r8Md = buildRaceBattleReportMarkdown(r8Model);
    expect(r8Md).not.toContain('bangsecret123');
    expect(r8Md).not.toContain('<image src=x');
    expect(r8Md).not.toContain('<html onload=');
    expect(r8Md).not.toContain('<p onmouseover=');
    expect(r8Md).not.toContain('<pre>raw');
    expect(r8Md).not.toContain('<!DOCTYPE');
    expect(r8Md).not.toContain('<frameset ');
    expect(r8Md).not.toContain('<keygen ');
    expect(r8Md).not.toContain('(javascript:');
    expect(r8Md).not.toContain('(data:text/html');
    expect(r8Md).toContain('&lt;image src=x');
    expect(r8Md).toContain('&lt;p onmouseover=');
    expect(r8Md).toContain('<https://example.com>');
    expect(r8Md).toContain('Record<ExampleId, string>');

    // Round 9 回归：CommonMark 危险链接绕过（尖括号目的地、实体编码、tab、跨行、引用式定义、危险协议 autolink）
    const r9Model = buildRaceBattleReportModel(
      makeRaceViewModel({
        bodies: {
          finalPlan: [
            '[a](<javascript:alert(1)>) ![b](<data:text/html,hi>)',
            '[c](&#106;avascript:alert(2)) [d](java&#x09;script:alert(3)) [e](javascript&#58;alert(4))',
            '[f](java\tscript:alert(5))',
            '[g](\njavascript:alert(6))',
            '[h][r]\n\n[r]: <javascript:alert(7)>\n[x]:\n  javascript:alert(8)',
            '<javascript:alert(9)> <vbscript:msgbox(1)> <data:text/html,x>',
          ].join('\n'),
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        includeFinalPlan: true,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const r9Md = buildRaceBattleReportMarkdown(r9Model);
    expect(r9Md).not.toContain('<javascript:');
    expect(r9Md).not.toContain('<vbscript:');
    expect(r9Md).not.toContain('<data:');
    expect(r9Md).not.toContain('(&#106;avascript:');
    expect(r9Md).not.toContain('(java&#x09;script:');
    expect(r9Md).not.toContain('(javascript&#58;');
    expect(r9Md).not.toContain('(java\tscript:');
    expect(r9Md).not.toContain('(\njavascript:');
    expect(r9Md).not.toContain(']:\n  javascript:');
    expect(r9Md).toContain('#blocked:');
    expect(r9Md).toContain('&lt;javascript:alert(9)>');

    // Round 10 回归：HTML5 命名实体 (&colon;/&Tab;/&NewLine;)、CommonMark 反斜杠转义 (\:)、blockquote/list 嵌套引用定义与跨行标签
    const r10Model = buildRaceBattleReportModel(
      makeRaceViewModel({
        bodies: {
          finalPlan: [
            '[a](javascript&colon;alert(1)) [b](java&Tab;script:alert(2)) [c](java&NewLine;script:alert(3))',
            '[d](javascript\\:alert(4)) [e](<javascript\\:alert(5)>) [f](vbscript\\:msgbox(6))',
            '> [g](\n> javascript:alert(7))',
            '[h][q]\n\n> [q]:\n>   javascript:alert(8)',
            '[i][r]\n\n>> [r]: javascript:alert(9)\n- [s]: javascript:alert(10)\n1. [t]: data:text/html,x',
            '[foo\nbar]\n\n[foo\nbar]: javascript:alert(11)',
          ].join('\n'),
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        includeFinalPlan: true,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const r10Md = buildRaceBattleReportMarkdown(r10Model);
    expect(r10Md).not.toContain('javascript&colon;');
    expect(r10Md).not.toContain('java&Tab;script:');
    expect(r10Md).not.toContain('java&NewLine;script:');
    expect(r10Md).not.toContain('javascript\\:');
    expect(r10Md).not.toContain('vbscript\\:');
    expect(r10Md).not.toContain('> javascript:alert(7)');
    expect(r10Md).not.toContain('>   javascript:alert(8)');
    expect(r10Md).not.toContain('>> [r]: javascript:');
    expect(r10Md).not.toContain('- [s]: javascript:');
    expect(r10Md).not.toContain('1. [t]: data:');
    expect(r10Md).not.toContain('bar]: javascript:');

    // Round 11 回归：嵌套容器前缀线性 O(N) 防 ReDoS、转义 `\]` 引用标签、列表内 ≥4 空格嵌套 `>`、Unicode 空白/BOM
    const tNested = performance.now();
    const r11Model = buildRaceBattleReportModel(
      makeRaceViewModel({
        bodies: {
          finalPlan: [
            `${'> 1. '.repeat(200)}x`,
            `${'> - '.repeat(200)}x`,
            `${'- > '.repeat(200)}x`,
            `[a](\n${'> '.repeat(200)})`,
            '[a\\]b]: javascript:alert(1)\n\n[a\\]b]',
            '- [c\\]d]: javascript:alert(2)\n\n[c\\]d]',
            '[foo\\]\nbar]\n\n[foo\\]\nbar]: javascript:alert(3)',
            '[q]\n\n100. > [q]:\n     > javascript:alert(4)',
            '10. > [click](\n    > javascript:alert(5))',
            '100. > [multi\\]\n     > line]:\n     > javascript:alert(6)',
            '[nbsp](\u00a0javascript:alert(7)) [bom](\ufeffjavascript:alert(8)) [ideog](\u3000javascript:alert(9))',
            `[e\\]\nf]:\njavascript:alert(10)`,
          ].join('\n'),
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        includeFinalPlan: true,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const r11Md = buildRaceBattleReportMarkdown(r11Model);
    expect(performance.now() - tNested).toBeLessThan(500);
    expect(r11Md).not.toContain('javascript:alert(');
    expect(r11Md).toContain('#blocked:');

    // Round 12 回归：含行内代码跨度的同行引用定义（如 [a`b`]: javascript:...）与 escapeMdCell 长反斜杠串 O(N) 防 ReDoS
    const tCell = performance.now();
    const r12Model = buildRaceBattleReportModel(
      makeRaceViewModel({
        roles: {
          racerA: { engine: 'claude', modelId: `${'\\'.repeat(20_000)}|` },
          racerB: { engine: 'codex', modelId: `${'\\'.repeat(20_000)}a` },
        },
        bodies: {
          finalPlan: [
            '[a`b`]: javascript:alert(1)\n\n[a`b`]',
            '> [c `d`]: javascript:alert(2)\n\n[c `d`]',
            '100. > [`e`]: data:text/html,<script>alert(3)</script>',
            '[f``g``]: javascript:alert(4) "hi"',
          ].join('\n'),
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        includeFinalPlan: true,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const r12Md = buildRaceBattleReportMarkdown(r12Model);
    expect(performance.now() - tCell).toBeLessThan(500);
    expect(r12Md).not.toContain('javascript:alert(');
    expect(r12Md).not.toContain('data:text/html,');
    expect(r12Md).toContain('#blocked:');

    // Round 13 回归：`](\ufeff...` 连续 BOM 重叠交替 O(N) 防指数 ReDoS
    const tBom = performance.now();
    const r13Model = buildRaceBattleReportModel(
      makeRaceViewModel({
        bodies: { finalPlan: `](${'\ufeff'.repeat(40)}x` },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        includeFinalPlan: true,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    buildRaceBattleReportMarkdown(r13Model);
    expect(performance.now() - tBom).toBeLessThan(200);

    // Round 15 回归：实体内部 CommonMark 反斜杠转义（&Tab\; / &#106\; / &\#x09; / \&\#x09\; / &colon\;）
    const r15Model = buildRaceBattleReportModel(
      makeRaceViewModel({
        bodies: {
          finalPlan: [
            '[a](java&Tab\\;script:alert(1)) [b](&#106\\;avascript:alert(2))',
            '[c](java&\\#x09;script:alert(3)) [d](java&NewLine\\;script:alert(4))',
            '[e](javascript&colon\\;alert(5)) [f](data&colon\\;text/html,hi)',
            '[g](java\\&\\#x09\\;script\\:alert(6)) [h](java&#x09\\;script:alert(7))',
            '[i][r]\n\n[r]: java&Tab\\;script:alert(8)',
          ].join('\n'),
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        includeFinalPlan: true,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const r15Md = buildRaceBattleReportMarkdown(r15Model);
    expect(r15Md).not.toContain('&Tab\\;');
    expect(r15Md).not.toContain('&#106\\;');
    expect(r15Md).not.toContain('&\\#x09;');
    expect(r15Md).not.toContain('&NewLine\\;');
    expect(r15Md).not.toContain('&colon\\;');
    expect(r15Md).toContain('#blocked:');

    // Round 16 回归：CommonMark §6.3/§6.6 链接/标题/自动链接优先级高于反引号代码跨度
    const r16Model = buildRaceBattleReportModel(
      makeRaceViewModel({
        bodies: {
          finalPlan: [
            '[a](`1) [b](javascript:alert(1)) [c](2`)',
            '[x](`a) </details><script>alert(1)</script> `)',
            '<https://a.com/`> <img src=x onerror=alert(1)> `',
            '[x](<https://a.com> "`a") [y](java&Tab\\;script:alert(1))`',
            '[x](https://ok.com "`") [y](javascript:alert(1))`',
            "[x](https://ok.com '`' ) <script>alert(2)</script>`",
            '[x](https://ok.com (`)) <img src=x onerror=alert(2)> `',
            '![x](`a) <img src=x onerror=alert(3)> `)',
            '[x](``a) <script>alert(3)</script>``)',
            '\n[ok](https://example.com) `<details>` stays literal',
          ].join('\n'),
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        includeFinalPlan: true,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const r16Md = buildRaceBattleReportMarkdown(r16Model);
    expect(r16Md).not.toContain('javascript:alert(');
    expect(r16Md).not.toContain('java&Tab\\;script:');
    expect(r16Md).not.toContain('</details><script>');
    expect(r16Md).not.toContain('<script>alert(');
    expect(r16Md).not.toContain('<img src=x onerror=');
    expect(r16Md).toContain('[ok](https://example.com) `<details>` stays literal');

    // Round 17 回归：引用链接标签 `[a][r\`]`、GFM 裸 URL 自动链接、marked GFM 删除线 `~`/`~~`
    const r17Model = buildRaceBattleReportModel(
      makeRaceViewModel({
        bodies: {
          finalPlan: [
            '[a][r`] </details><script>alert(1)</script>`\n\n[r`]: https://ok.com',
            '![a][r`] <img src=x onerror=alert(2)>`',
            '[a][r`] [b](javascript:alert(3))`',
            '[a][r\n`] <img src=x onerror=alert(4)>`',
            'https://a.com/` </details><script>alert(5)</script>`',
            '参考https://a.com/` <img src=x onerror=alert(6)>`',
            'www.a.b` [c](javascript:alert(7))`',
            'ftp://a.com/` <img src=x onerror=alert(8)>`',
            '~~a`~~ </details><script>alert(9)</script>`',
            '~~`a~~ <script>alert(10)</script>`',
            '~a`~ [d](javascript:alert(11))`',
            '\n~~deleted~~ `<details>` stays literal',
            '\n~10ms `<details>` stays literal',
            '\nUse `https://example.com` and `<script>` safely',
          ].join('\n'),
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        includeFinalPlan: true,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const r17Md = buildRaceBattleReportMarkdown(r17Model);
    expect(r17Md).not.toContain('</details><script>');
    expect(r17Md).not.toContain('<script>alert(');
    expect(r17Md).not.toContain('<img src=x onerror=');
    expect(r17Md).not.toContain('javascript:alert(');
    expect(r17Md).toContain('~~deleted~~ `<details>` stays literal');
    expect(r17Md).toContain('~10ms `<details>` stays literal');
    expect(r17Md).toContain('Use `https://example.com` and `<script>` safely');

    // Round 18 回归：空白前导 `~~`/`~` 不得提前闭合、非字母邮件自动链接、URL 内 `>`、GFM 表格切格、含 `_`/`:`/Unicode 空白标签与 rawModelConfigs 抢占
    const r18Model = buildRaceBattleReportModel(
      makeRaceViewModel({
        roles: {
          racerA: { engine: 'claude', modelId: 'vendor/a</details><script>alert(6)</script>~~z' },
        },
        bodies: {
          finalPlan: [
            '~~a ~~b`~~ </details><script>alert(1)</script>`',
            '~a ~b`~ </details><script>alert(2)</script>`',
            '~~a\n~~b`~~ </details><script>alert(3)</script>`',
            '<`a@c.com> </details><script>alert(4)</script>`',
            '<1`a@c.com> </details><script>alert(5)</script>`',
            'https://a.com/>` </details><script>alert(7)</script>`',
            '| h1 | h2 |\n| --- | --- |\n| `a | </details><script>alert(8)</script>` |',
            '| `a | </details><script>alert(9)</script>` |\n| --- | --- |',
            'h1 | h2\n--- | ---\n`x\\\\|</details><script>alert(10)</script>` | ok',
            '<a_b title="`"> </details><script>alert(11)</script>`',
            '<a\u00a0title="`"> </details><script>alert(12)</script>`',
            '</details\u00a0>',
            '</a:b>',
            '| `code` | `<details>` |\n| --- | --- |\n| ok | `a \\| b` |',
          ].join('\n\n'),
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        includeFinalPlan: true,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    r18Model.markdownDetails.rawModelConfigs.push({
      roleLabel: 'a~~b',
      engineName: 'E',
      rawModelId: 'vendor/a</details><script>alert(6)</script>~~z',
    });
    const r18Md = buildRaceBattleReportMarkdown(r18Model);
    expect(r18Md).toContain('&lt;/details>&lt;script>alert(1)&lt;/script>');
    expect(r18Md).toContain('&lt;/details>&lt;script>alert(2)&lt;/script>');
    expect(r18Md).toContain('&lt;/details>&lt;script>alert(3)&lt;/script>');
    expect(r18Md).toContain('&lt;/details>&lt;script>alert(4)&lt;/script>');
    expect(r18Md).toContain('&lt;/details>&lt;script>alert(5)&lt;/script>');
    expect(r18Md).toContain('a~~b (E): `vendor/a&lt;/details>&lt;script>alert(6)&lt;/script>~~z`');
    expect(r18Md).toContain('&lt;/details>&lt;script>alert(7)&lt;/script>');
    expect(r18Md).toContain('&lt;/details>&lt;script>alert(8)&lt;/script>');
    expect(r18Md).toContain('&lt;/details>&lt;script>alert(9)&lt;/script>');
    expect(r18Md).toContain('&lt;/details>&lt;script>alert(10)&lt;/script>');
    expect(r18Md).toContain('&lt;a_b title="`">');
    expect(r18Md).toContain('&lt;a\u00a0title="`">');
    expect(r18Md).toContain('&lt;/details\u00a0>');
    expect(r18Md).toContain('&lt;/a:b>');
    expect(r18Md).not.toContain('<a_b title=');
    expect(r18Md).not.toContain('<a\u00a0title=');
    expect(r18Md).not.toContain('</details\u00a0>');
    expect(r18Md).not.toContain('</a:b>');
    expect(r18Md).toContain('| `code` | `<details>` |');
    expect(r18Md).toContain('| ok | `a \\| b` |');

    // Round 19 回归：跨行未闭合反引号奇偶翻转（含非 GFM 跨表行）与 marked GFM `~+\`` 吞噬
    const r19Model = buildRaceBattleReportModel(
      makeRaceViewModel({
        bodies: {
          finalPlan: [
            '`x\n`y </details><script>alert(1)</script>`',
            '``x\n``y [click](javascript:alert(2))``',
            '`a\nplain\n`b <img src=x onerror=alert(3)>`',
            '`x\n`y <!-- </details> -->`',
            'a `x\n| --- |\n`y | </details><script>alert(4)</script>`',
            '`x\n| a | b |\n| --- | --- |\n| `y </details><script>alert(5)</script>` | z |',
            '~`</details><script>alert(6)</script>`',
            '~~`</details><script>alert(7)</script>`',
            '`a`~~~`</details><script>alert(8)</script>`',
            'a\\~~`</details><script>alert(9)</script>`',
            'a\\\\~`</details><script>alert(10)</script>`',
            '| a |\n| --- |\n| ~`[x](javascript:alert(11))` |',
            'a `b\n\nUse `<script>` safely',
            'a\\~`<details>`',
          ].join('\n\n'),
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        includeFinalPlan: true,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const r19Md = buildRaceBattleReportMarkdown(r19Model);
    expect(r19Md).toContain('&lt;/details>&lt;script>alert(1)&lt;/script>');
    expect(r19Md).toContain('#blocked:');
    expect(r19Md).not.toContain('javascript:alert(');
    expect(r19Md).toContain('&lt;img src=x onerror=alert(3)>');
    expect(r19Md).toContain('&lt;!-- &lt;/details> -->');
    expect(r19Md).toContain('&lt;/details>&lt;script>alert(4)&lt;/script>');
    expect(r19Md).toContain('&lt;/details>&lt;script>alert(5)&lt;/script>');
    expect(r19Md).toContain('&lt;/details>&lt;script>alert(6)&lt;/script>');
    expect(r19Md).toContain('&lt;/details>&lt;script>alert(7)&lt;/script>');
    expect(r19Md).toContain('&lt;/details>&lt;script>alert(8)&lt;/script>');
    expect(r19Md).toContain('&lt;/details>&lt;script>alert(9)&lt;/script>');
    expect(r19Md).toContain('&lt;/details>&lt;script>alert(10)&lt;/script>');
    expect(r19Md).toContain('Use `<script>` safely');
    expect(r19Md).toContain('a\\~`<details>`');

    // Round 20 回归：单调段内反引号保护（防跨容器/跨表误抵消）、GFM 表列数与 `>` 层级校验、多行 `](` 后跳过含 `\t`/`\u00a0` 空行
    const r20Model = buildRaceBattleReportModel(
      makeRaceViewModel({
        bodies: {
          finalPlan: [
            '`x\n> `a\n> `y </details><script>alert(1)</script>`',
            '`x\n- `a\n  `y </details><script>alert(2)</script>`',
            '`x\n1. `a\n   `y </details><script>alert(3)</script>`',
            '`x\n| `a | b |\n| --- |\n| `y </details><script>alert(4)</script>` |',
            '`x\n> | `a | b |\n> | --- | --- |\n> | `y </details><script>alert(5)</script>` | z |',
            '`x\n> | `a |\n| --- |\n| `y </details><script>alert(6)</script>` |',
            '[x](\n\t\njavascript:alert(7))',
            '[x](\n  \t  \ndata:text/html,<script>alert(8)</script>)',
            '[x](\n\u00a0\nvbscript:msgbox(9))',
            '> [x](\n>   \t  \n> javascript:alert(10))',
            '[x](\n  \t  \n&Tab\\;&#106\\;avascript:alert(11))',
            'Use `<details>` safely after blank line',
          ].join('\n\n'),
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        includeFinalPlan: true,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const r20Md = buildRaceBattleReportMarkdown(r20Model);
    expect(r20Md).toContain('&lt;/details>&lt;script>alert(1)&lt;/script>');
    expect(r20Md).toContain('&lt;/details>&lt;script>alert(2)&lt;/script>');
    expect(r20Md).toContain('&lt;/details>&lt;script>alert(3)&lt;/script>');
    expect(r20Md).toContain('&lt;/details>&lt;script>alert(4)&lt;/script>');
    expect(r20Md).toContain('&lt;/details>&lt;script>alert(5)&lt;/script>');
    expect(r20Md).toContain('&lt;/details>&lt;script>alert(6)&lt;/script>');
    expect(r20Md).not.toContain('javascript:alert(');
    expect(r20Md).not.toContain('data:text/html');
    expect(r20Md).not.toContain('vbscript:msgbox');
    expect(r20Md).not.toContain('&Tab\\;&#106\\;avascript:');
    expect(r20Md).toContain('Use `<details>` safely after blank line');

    // Round 21 回归：容器缩进围栏单源状态机、CommonMark 严格空行、跨空行/BOM 引用标签、文档首 `\ufeff`
    const r21Model = buildRaceBattleReportModel(
      makeRaceViewModel({
        bodies: {
          finalPlan: [
            '\ufeff[r]: javascript:alert(16)\n\n[click][r]',
            '* a\n  ```\n- </details><script>alert(1)</script>',
            '- a\n  ~~~\n</details><script>alert(2)</script>',
            '1. a\n   ```\n2. ```\n</details><script>alert(3)</script>',
            '> ```js\n* x\n  ```\n- </details><script>alert(4)</script>',
            '- a\n  ```\n[x](javascript:alert(5))\n- [y](javascript:alert(6))',
            '``a\n\ufeff\n``</details><script>alert(7)</script>``',
            '``a\n\u00a0\n``</details><script>alert(8)</script>``',
            '``a\n\u3000\n``</details><script>alert(9)</script>``',
            '[r\n\nlabel]: javascript:alert(11)\n\n[click][r label]',
            '[r\n\t\nlabel]: javascript:alert(12)\n\n[click][r label]',
            '[r\n\ufeff\nlabel]: javascript:alert(13)\n\n[click][r label]',
            '> [r\n> \t\n> label]: javascript:alert(14)\n>\n> [click][r label]',
            '* [r\n> \t\nlabel]: \r   &#106\\;avascript&colon;alert(15)\n\n[click][r >  label]',
          ].join('\n\n'),
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        includeFinalPlan: true,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const r21Md = buildRaceBattleReportMarkdown(r21Model);
    expect(r21Md).toContain('&lt;/details>&lt;script>alert(1)&lt;/script>');
    expect(r21Md).toContain('&lt;/details>&lt;script>alert(2)&lt;/script>');
    expect(r21Md).toContain('&lt;/details>&lt;script>alert(3)&lt;/script>');
    expect(r21Md).toContain('&lt;/details>&lt;script>alert(4)&lt;/script>');
    expect(r21Md).toContain('&lt;/details>&lt;script>alert(7)&lt;/script>');
    expect(r21Md).toContain('&lt;/details>&lt;script>alert(8)&lt;/script>');
    expect(r21Md).toContain('&lt;/details>&lt;script>alert(9)&lt;/script>');
    expect(r21Md).not.toContain('javascript:alert(');
    expect(r21Md).not.toContain('&#106\\;avascript&colon;alert(15)');
    // 直调 Markdown 层覆盖上游可能未剥离的 `\x0b`/`\x0c` 伪空行
    const r21VtModel = buildRaceBattleReportModel(makeRaceViewModel({ bodies: {} }), {
      lang: 'en',
      currency: 'usd',
      cnyRate: 7.2,
      includeFinalPlan: true,
      privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
    });
    r21VtModel.markdownDetails.finalPlanMarkdown = '`a\n\x0b\n`</details><script>alert(10)</script>`';
    expect(buildRaceBattleReportMarkdown(r21VtModel)).toContain('&lt;/details>&lt;script>alert(10)&lt;/script>');

    // Round 22 回归：嵌套/制表符围栏一律走安全转义、严格空格空行、闭合围栏尾 `\t` 剥离与带完整前缀补闭合
    const r22Model = buildRaceBattleReportModel(makeRaceViewModel({ bodies: {} }), {
      lang: 'en',
      currency: 'usd',
      cnyRate: 7.2,
      includeFinalPlan: true,
      privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
    });
    r22Model.markdownDetails.finalPlanMarkdown = [
      '10. a\n    > ```\n    > x\n> ```\n> </details><script>alert(1)</script>',
      '>\t  ```\n> </details><script>alert(2)</script>',
      '`open\n\t\n`</details><script>alert(3)</script>`',
      '| a | b |\n| - | - |\n| ` | x |\n\t\n| ` | </details><script>alert(4)</script>` |',
      '```\nx\n```\t\n</details><script>alert(5)</script>',
      '-\t\n\t```</details><script>alert(6)</script>\nbar',
      '  - \n\t```[x](javascript:alert(7))\nfoo',
      '1.\t   ~~~~\n  ```js\n> - x\n</details><script>alert(8)</script>',
      '```html\n<div>top-level ok</div>\n```',
      '- a\n  ```\n  unclosed-in-list',
    ].join('\n\n');
    const r22Md = buildRaceBattleReportMarkdown(r22Model);
    expect(r22Md).toContain('&lt;/details>&lt;script>alert(1)&lt;/script>');
    expect(r22Md).toContain('&lt;/details>&lt;script>alert(2)&lt;/script>');
    expect(r22Md).toContain('&lt;/details>&lt;script>alert(3)&lt;/script>');
    expect(r22Md).toContain('&lt;/details>&lt;script>alert(4)&lt;/script>');
    expect(r22Md).toContain('&lt;/details>&lt;script>alert(5)&lt;/script>');
    expect(r22Md).toContain('&lt;/details>&lt;script>alert(6)&lt;/script>');
    expect(r22Md).not.toContain('javascript:alert(7)');
    expect(r22Md).toContain('&lt;/details>&lt;script>alert(8)&lt;/script>');
    expect(r22Md).toContain('```html\n&lt;div>top-level ok&lt;/div>\n```');
    expect(r22Md).toContain('  unclosed-in-list\n  ```\n\n</details>');

    // Round 23 回归：非列 0 围栏奇偶反转毒化、悬空 `[label]:`+围栏冒号转义、空列表标记、`1.\t`/`-\t` 前导容器制表符展开与非列 0 闭合尾 `\t`
    const r23Model = buildRaceBattleReportModel(makeRaceViewModel({ bodies: {} }), {
      lang: 'en',
      currency: 'usd',
      cnyRate: 7.2,
      includeFinalPlan: true,
      privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
    });
    const r23Cases = [
      ' ```\nx\n```\n</details><script>alert(1)</script>',
      ' ~~~\nx\n~~~\n</details><script>alert(2)</script>',
      '  ```\nx\n```\n[e](javascript:alert(3))',
      '   ```\nx\n```\n<img src=x onerror=alert(4)>',
      ' ```\nx\n```\n<!--comment-->',
      '> ```\n> x\n ```\n```\n</details><script>alert(5)</script>',
      '[x]:\n```\n</details><script>alert(6)</script>\n```',
      '[x]:\n```\n[e](javascript:alert(7))\n```',
      '[x]:\n~~~\n<!--x-->\n~~~',
      '+\n  ```',
      '-\n  ```',
      '- \n  ```',
      '1.\n   ```',
      '1.\t   ~~~~\n  ```js\n> - x\n</details><script>alert(8)</script>',
      '-\tfoo\n   ```\n   x',
      '  ```\nx\n  ```\t\n</details><script>alert(9)</script>',
    ];
    for (const c of r23Cases) {
      r23Model.markdownDetails.finalPlanMarkdown = c;
      const md = buildRaceBattleReportMarkdown(r23Model);
      expect(md).not.toContain('<script>alert(');
      expect(md).not.toContain('<img src=x onerror=');
      expect(md).not.toContain('javascript:alert(');
      expect(md).not.toContain('<!--comment-->');
      expect(md).not.toContain('<!--x-->');
    }
    r23Model.markdownDetails.finalPlanMarkdown = '[x]:\n```\n</details><script>alert(6)</script>\n```';
    expect(buildRaceBattleReportMarkdown(r23Model)).toContain('[x]\\:\n```');
    r23Model.markdownDetails.finalPlanMarkdown = '1.\t   ~~~~\n  ```js\n> - x';
    expect(buildRaceBattleReportMarkdown(r23Model)).toContain('1.     ~~~~');
    r23Model.markdownDetails.finalPlanMarkdown = '  ```\nx\n  ```\t\n</details><script>alert(9)</script>';
    expect(buildRaceBattleReportMarkdown(r23Model)).toContain('  ```\n&lt;/details>&lt;script>alert(9)&lt;/script>');
    r23Model.markdownDetails.finalPlanMarkdown = '```html\n<div>legit</div>\n```';
    expect(buildRaceBattleReportMarkdown(r23Model)).toContain('```html\n<div>legit</div>\n```');

    // Round 24 回归：多 BOM 剥离、单空格空列表标记归一化、空列表后空行终止、主题分隔线优先于列表、空列表不可中断段落、懒惰续行与纯净列 0 围栏保真
    const r24Model = buildRaceBattleReportModel(makeRaceViewModel({ bodies: {} }), {
      lang: 'en',
      currency: 'usd',
      cnyRate: 7.2,
      includeFinalPlan: true,
      privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
    });
    for (const bomPayload of [
      '\ufeff\ufeff[x]:\n```\n</details><script>alert(1)</script>\n```',
      '\ufeff\ufeff\ufeff[x]:\n```\n[e](javascript:alert(2))\n```',
      '\ufeff\ufeff[x]:\n~~~\n<!--x-->\n~~~',
    ]) {
      r24Model.markdownDetails.finalPlanMarkdown = bomPayload;
      const md = buildRaceBattleReportMarkdown(r24Model);
      expect(md).toContain('[x]\\:');
      expect(md).not.toContain('<script>alert(');
      expect(md).not.toContain('javascript:alert(');
      expect(md).not.toContain('<!--x-->');
    }
    r24Model.markdownDetails.finalPlanMarkdown = '- \n  ```\nx';
    expect(buildRaceBattleReportMarkdown(r24Model)).toContain('-\n  ```\nx\n\n</details>');
    r24Model.markdownDetails.finalPlanMarkdown = '-\n\n  ```\nx';
    expect(buildRaceBattleReportMarkdown(r24Model)).toContain('x\n```\n\n</details>');
    r24Model.markdownDetails.finalPlanMarkdown = '-  ---\n\t```';
    expect(buildRaceBattleReportMarkdown(r24Model)).toContain('-  ---\n    ```\n\n</details>');
    r24Model.markdownDetails.finalPlanMarkdown = 'foo\n*\t \n  ~~~py\t \n> x';
    expect(buildRaceBattleReportMarkdown(r24Model)).toContain('> x\n~~~\n\n</details>');
    r24Model.markdownDetails.finalPlanMarkdown = '+ a\nb\n  ~~~';
    expect(buildRaceBattleReportMarkdown(r24Model)).toContain('  ~~~\n  ~~~\n\n</details>');
    r24Model.markdownDetails.finalPlanMarkdown = '```diff\n>\tfoo\n-\tbar\n1.\tbaz\n```';
    expect(buildRaceBattleReportMarkdown(r24Model)).toContain('```diff\n>\tfoo\n-\tbar\n1.\tbaz\n```');
    r24Model.markdownDetails.finalPlanMarkdown = '~~~~md\n  ```   \n~~~~';
    expect(buildRaceBattleReportMarkdown(r24Model)).toContain('~~~~md\n  ```   \n~~~~');

    // Round 25 回归：无活跃容器空行复位 `inParagraph`、退出容器切换列表项时复位 `inParagraph`
    for (const r25Payload of [
      'b\n\n*\n  ```\n> x',
      'b\n\n-\n  ~~~\nx',
      'b\n\n1.\n   ```\nx',
      'b\n\n2. x\n   ```\nfoo',
      '1. a\n2. b\n   ```\nx',
      '- a\n2. b\n   ```\nx',
      '1. a\n- \n  ```',
      '- a\n+\n  ~~~',
      '1.  a\n*\n  ~~~',
    ]) {
      r24Model.markdownDetails.finalPlanMarkdown = r25Payload;
      const md = buildRaceBattleReportMarkdown(r24Model);
      expect(md).not.toMatch(/\n```\n\n<\/details>/);
      expect(md).not.toMatch(/\n~~~\n\n<\/details>/);
    }

    // Round 26 回归：CommonMark §4.4 段落内 ≥4 空格缩进不可中断段落（不得复位 `inParagraph`）
    for (const r26NoAppend of [
      'a\n    b\n0. ~~~js',
      'a\n    b\n2. ```',
      'a\n    b\n2) ```',
      'a\n\tb\n2. ```',
      'a\n    b\n*\n2. ~~~~',
      'a\n    ```\n2. ```',
    ]) {
      r24Model.markdownDetails.finalPlanMarkdown = r26NoAppend;
      const md = buildRaceBattleReportMarkdown(r24Model);
      expect(md).toContain(`${r26NoAppend}\n\n</details>`);
    }
    r24Model.markdownDetails.finalPlanMarkdown = 'a\n    b\n*\n  ```\nx';
    expect(buildRaceBattleReportMarkdown(r24Model)).toContain('x\n```\n\n</details>');
    r24Model.markdownDetails.finalPlanMarkdown = '+ a\n      b\nc\n   ```py';
    expect(buildRaceBattleReportMarkdown(r24Model)).toContain('   ```py\n  ```\n\n</details>');

    // Round 27 回归：CommonMark §4.3 Setext 标题下划线终止 `inParagraph`，防止后续缩进围栏误补闭合
    for (const r27NoAppend of [
      '0) \u00a0\n  `\n   ===\n\u3000\n    ````\u00a0',
      '0) \u00a0\n  `\n   =\n\u3000\n    ````\u00a0',
      '1. \u00a0\n  `\n   --\n\u3000\n    ````\u00a0',
      '1. \u00a0\n  `\n   ===\n\u3000\n    ````\u00a0',
      '1. x\n   =\ny\n    ```js',
      '1. x\n   --\ny\n    ```js',
      '0) x\n   ===\ny\n    ````',
    ]) {
      r24Model.markdownDetails.finalPlanMarkdown = r27NoAppend;
      const md = buildRaceBattleReportMarkdown(r24Model);
      expect(md).toContain(`${r27NoAppend}\n\n</details>`);
    }

    // Round 28 回归：兼容 marked@16.4.2 混合 `[~`]*` 闭合围栏尾（如 `~~~`` / ```` ```~ ````）并剥离混合尾
    for (const r28Case of [
      '~~~\nx\n~~~`\n</details><img src=x onerror=alert(1)>',
      '```\nx\n```~\n</details><img src=x onerror=alert(2)>',
      '~~~\nx\n~~~`\n<script>alert(3)</script>',
      '~~~\nx\n~~~`\n[click](javascript:alert(4))',
      '~~~\na\n~~~` \n<script>alert(5)</script>',
      '```\nx\n   ```~\n<script>alert(6)</script>',
      '```\nx\n````~\n<script>alert(7)</script>',
    ]) {
      r24Model.markdownDetails.finalPlanMarkdown = r28Case;
      const md = buildRaceBattleReportMarkdown(r24Model);
      expect(md).not.toContain('<script>alert(');
      expect(md).not.toContain('<img src=x onerror=');
      expect(md).not.toContain('javascript:alert(');
      expect(md).not.toMatch(/~~~\n\n<\/details>/);
      expect(md).not.toMatch(/```\n\n<\/details>/);
    }
    r24Model.markdownDetails.finalPlanMarkdown =
      '\ufeff\ufeff~~~`\r\n -<![CDATA[x]]>\r\n  ~~~`\r\n 2)<![CDATA[x]]>\r\n  -1)<!--comment-->';
    const r28BomMd = buildRaceBattleReportMarkdown(r24Model);
    expect(r28BomMd).toContain('  ~~~\n 2)&lt;![CDATA[x]]>\n  -1)&lt;!--comment-->');
    expect(r28BomMd).not.toContain('  ~~~`');
    expect(r28BomMd).not.toContain('<!--comment-->');

    // Round 29 回归：奇数反斜杠后接 `k ≥ 2` 个反引号仅转义首个反引号 + 非列 0 闭合行混合 `[~`]*` 尾剥离
    for (const r29Case of [
      '\\``x`</details><script>alert(1)</script>',
      '\\``x`<img src=x onerror=alert(2)>`',
      '\\``x`[click](javascript:alert(3))`',
      '\\```x``</details><img src=x onerror=alert(4)>`',
      '\\````x```[a](javascript:alert(5))`',
      '\\\\\\``x`</details><script>alert(6)</script>`',
      '\\``x`<?pi?>`',
      '\\``x`<![CDATA[x]]>`',
      '\\``x`<!--comment-->`',
      '| a |\n| --- |\n| \\``x`</details><script>alert(7)</script> |',
    ]) {
      r24Model.markdownDetails.finalPlanMarkdown = r29Case;
      const md = buildRaceBattleReportMarkdown(r24Model);
      expect(md).not.toContain('<script>alert(');
      expect(md).not.toContain('<img src=x onerror=');
      expect(md).not.toContain('javascript:alert(');
      expect(md).not.toContain('<?pi?>');
      expect(md).not.toContain('<![CDATA[x]]>');
      expect(md).not.toContain('<!--comment-->');
      expect(md).not.toContain('<svg onload=');
    }
    r24Model.markdownDetails.finalPlanMarkdown = '   \\``[click](javascript:alert(8))`<?pi?>`<svg onload=1>';
    expect(buildRaceBattleReportMarkdown(r24Model)).toContain('`&lt;?pi?>`&lt;svg onload=1>');
    r24Model.markdownDetails.finalPlanMarkdown =
      '\ufeff>\t\\``</details><img src=x onerror=alert(9)>`<![CDATA[x]]>`<javascript:alert(10)>```';
    expect(buildRaceBattleReportMarkdown(r24Model)).toContain('`&lt;![CDATA[x]]>`&lt;javascript:alert(10)>```');
    r24Model.markdownDetails.finalPlanMarkdown = ' ~~~\nx\n~~~`\ny';
    expect(buildRaceBattleReportMarkdown(r24Model)).toContain(' ~~~\nx\n~~~\ny\n\n</details>');
    r24Model.markdownDetails.finalPlanMarkdown = '  ```\nx\n```~\ny';
    expect(buildRaceBattleReportMarkdown(r24Model)).toContain('  ```\nx\n```\ny\n\n</details>');

    // 旧盘无 outcomeKind 但修复耗尽：复用 canonical raceOutcome 识别为 undelivered（而非 aborted）
    const legacyExhausted = buildRaceBattleReportModel(
      makeRaceViewModel({
        outcomeKind: undefined,
        delivered: false,
        repairRound: 5,
        maxRepairRounds: 5,
        audit: { passed: false, issues: ['Exhausted'], hasBody: true },
      }),
      DEFAULT_OPTS,
    );
    expect(legacyExhausted.outcome).toBe('undelivered');
    expect(legacyExhausted.verdict.label).toContain('未交付');

    // hideAuditDetails 在第 2 轮以后才发现问题时仍须展示遮罩提示
    const maskedMulti = buildRaceBattleReportModel(
      makeRaceViewModel({
        repairHistory: [
          { round: 1, trigger: { passed: false, issues: [] }, decision: 'accept_all', outcome: { passed: false, issues: ['Late bug'] }, startedAt: 1, endedAt: 2 },
          { round: 2, trigger: { passed: false, issues: ['Late bug'] }, decision: 'accept_all', outcome: { passed: true, issues: [] }, startedAt: 3, endedAt: 4 },
        ],
      }),
      { lang: 'en', currency: 'usd', cnyRate: 7.2, privacy: { redactPaths: true, hideAuditDetails: true, hideCost: false } },
    );
    expect(maskedMulti.audit.issuesHiddenByPrivacy).toBe(true);
    expect(buildRaceBattleReportMarkdown(maskedMulti)).toContain('1 blocking issue caught');

    // aborted 早停且 builder/auditor 未运行：不得把未上场角色放进接力区
    const earlyAbort = buildRaceBattleReportModel(
      makeRaceViewModel({
        outcomeKind: 'aborted',
        delivered: false,
        audit: undefined,
        repairHistory: undefined,
        repairRound: 0,
        sessions: { racerA: 's-a', racerB: 's-b', judge: 's-j' },
        stats: { planning: { durationMs: 10_000, inputTokens: 1000, outputTokens: 200 } },
        roleViews: {},
      }),
      DEFAULT_OPTS,
    );
    expect(earlyAbort.supportRoles.some((s) => s.roleKey === 'builder')).toBe(false);
    expect(earlyAbort.supportRoles.some((s) => s.roleKey === 'auditor')).toBe(false);
    expect(earlyAbort.telemetry.filesChangedCount).toBeUndefined();

    // adoptSource 无 racer 胜出时保留 adoptSummary；缺失 racerC 的来源表不得误标「原方案」
    const sourceAdopt = buildRaceBattleReportModel(
      makeRaceViewModel({
        hasSourcePlan: false,
        adoptStrategy: 'adoptSource',
        roles: { racerA: { engine: 'claude', modelId: 'opus' }, racerB: { engine: 'codex', modelId: 'gpt-5.4' } },
      }),
      DEFAULT_OPTS,
    );
    expect(sourceAdopt.adoptSummary).toContain('原方案');
    expect(sourceAdopt.markdownDetails.provenanceLabels.racerC).toBe('—');

    // plan_only 即使带残留 stub audit 对象，也不得生成「修复回环」
    const planOnlyWithStubAudit = buildRaceBattleReportModel(
      makeRaceViewModel({
        mode: 'plan_only',
        finalPlanVersion: 2,
        audit: { passed: false, issues: [], hasBody: false },
        repairRound: 0,
        repairHistory: [],
      }),
      DEFAULT_OPTS,
    );
    expect(planOnlyWithStubAudit.audit.ran).toBe(false);
    expect(planOnlyWithStubAudit.audit.loop).toBeUndefined();

    // 较长英文标题保留完整词句（不提前在 72 字处截断成半个词）
    const longEnPrompt =
      'Refactor cross-device state synchronization protocol and idempotent reconnect queue across desktop and mobile clients';
    const longEnModel = buildRaceBattleReportModel(
      makeRaceViewModel({ prompt: longEnPrompt }),
      { lang: 'en', currency: 'usd', cnyRate: 7.2, privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false } },
    );
    expect(longEnModel.title).toBe(longEnPrompt);
  });

  it('战报角色模型名复用 displayModelLabel（覆盖 DSH/OMP/Pi 等非 Claude 引擎），同时保留 Claude 按语言解析', () => {
    const model = buildRaceBattleReportModel(
      makeRaceViewModel({
        roles: {
          racerA: { engine: 'dsh', modelId: 'common-agent' },
          racerB: { engine: 'omp', modelId: 'omp/raw-id' },
          judge: { engine: 'claude', modelId: 'default' },
        },
        roleViews: {
          racerA: {
            role: 'racerA',
            memberStatus: 'finished',
            finished: true,
            active: false,
            hasSession: true,
            presetLocked: false,
            displayModelLabel: 'deepseek-v4.1-flash',
            canStop: false,
            canRetry: false,
            canTune: false,
            canEliminate: false,
          },
          racerB: {
            role: 'racerB',
            memberStatus: 'finished',
            finished: true,
            active: false,
            hasSession: true,
            presetLocked: false,
            displayModelLabel: 'OMP Pretty',
            canStop: false,
            canRetry: false,
            canTune: false,
            canEliminate: false,
          },
          judge: {
            role: 'judge',
            memberStatus: 'finished',
            finished: true,
            active: false,
            hasSession: true,
            presetLocked: false,
            displayModelLabel: 'Default（跟随登录）',
            canStop: false,
            canRetry: false,
            canTune: false,
            canEliminate: false,
          },
        },
      }),
      { lang: 'en', currency: 'usd', cnyRate: 7.2, privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false } },
    );
    const md = buildRaceBattleReportMarkdown(model);
    expect(md).toContain('deepseek-v4.1-flash');
    expect(md).toContain('OMP Pretty');
    expect(md).toContain('Default (follows login)');
    expect(md).not.toContain('Default（跟随登录）');

    // 英文战报 Claude 网关别名省略全角「（Sonnet）」；非 Claude displayModelLabel 含路径/凭据同样脱敏
    const gwEnModel = buildRaceBattleReportModel(
      makeRaceViewModel({
        roles: {
          racerA: { engine: 'claude', modelId: 'sonnet' },
          racerB: { engine: 'dsh', modelId: 'secret/slug' },
        },
        modelLabels: { sonnet: 'gw-claude-4' },
        roleViews: {
          racerB: {
            role: 'racerB',
            memberStatus: 'finished',
            finished: true,
            active: false,
            hasSession: true,
            presetLocked: false,
            displayModelLabel: 'vendor/pass=secret999',
            canStop: false,
            canRetry: false,
            canTune: false,
            canEliminate: false,
          },
        },
      }),
      { lang: 'en', currency: 'usd', cnyRate: 7.2, privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false } },
    );
    const gwEnMd = buildRaceBattleReportMarkdown(gwEnModel);
    expect(gwEnMd).toContain('gw-claude-4');
    expect(gwEnMd).not.toContain('gw-claude-4（Sonnet）');
    expect(gwEnMd).not.toContain('secret999');
  });
});
