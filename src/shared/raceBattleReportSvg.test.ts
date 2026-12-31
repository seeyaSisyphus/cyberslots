import { describe, expect, it } from 'vitest';

import { buildRaceBattleReportModel } from './raceBattleReport';
import { renderRaceBattleReportSvg } from './raceBattleReportSvg';
import { BATTLE_REPORT_THEME_IDS } from './raceBattleReportTheme';
import type { RaceViewModel } from './raceViewModel';
import type { EngineId } from './types';

function sampleRace(
  engines: [EngineId, EngineId, EngineId?] = ['dsh', 'omp', 'opencode'],
  overrides: Partial<RaceViewModel> = {},
): RaceViewModel {
  return {
    head: { producerEpoch: 1, seq: 1, revision: 1 },
    id: 'svg-race-1',
    mode: 'full',
    prompt: '\u001b[31mRefactor <State> & "Projection"\u0000 Engine \ud83d',
    stage: 'done',
    circuitRank: 5,
    fillRank: 6,
    stageClock: { running: false, elapsedMs: 0, clockId: 'svg-race-1:done' },
    outcomeKind: 'delivered',
    delivered: true,
    running: false,
    needsAttention: false,
    canResumeDirectly: false,
    awaitingDecision: false,
    awaitingFinalize: false,
    preJudgeReviewing: false,
    adoptStrategy: 'preferB',
    annotationsCount: 0,
    artifacts: { planA: true, planB: true, rebuttalA: true, rebuttalB: true },
    finalPlanVersion: 1,
    hasFinalPlan: true,
    audit: {
      passed: true,
      issues: [],
      hasBody: true,
      subAudits: [
        { role: 'auditor', presetId: 'builtin:security', passed: true, issues: [], hasBody: true },
        { role: 'auditor2', presetId: 'builtin:edge', passed: true, issues: [], hasBody: true },
        { role: 'auditor3', presetId: 'builtin:architecture', passed: true, issues: [], hasBody: true },
      ],
    },
    auditRoleBindings: {
      auditor: { presetId: 'builtin:security', focusPrompt: '', isBuiltinText: true },
      auditor2: { presetId: 'builtin:edge', focusPrompt: '', isBuiltinText: true },
      auditor3: { presetId: 'builtin:architecture', focusPrompt: '', isBuiltinText: true },
    },
    repairRound: 1,
    maxRepairRounds: 5,
    repairHistory: [
      {
        round: 1,
        trigger: { passed: false, issues: ['Missing null check in <parser>'] },
        decision: 'accept_all',
        outcome: { passed: true, issues: [] },
        startedAt: 1000,
        endedAt: 2000,
      },
    ],
    roles: {
      racerA: { engine: engines[0], modelId: 'deepseek-official/deepseek-r1', effort: 'high' },
      racerB: { engine: engines[1], modelId: 'minimax-cn/MiniMax-M4', effort: 'xhigh' },
      ...(engines[2] ? { racerC: { engine: engines[2], modelId: 'relay-hub/gateway-agent-x', effort: 'medium' } } : {}),
      judge: { engine: 'omp', modelId: 'minimax-cn/MiniMax-M4' },
      builder: { engine: 'codex', modelId: 'gpt-5.4' },
      auditor: { engine: 'claude', modelId: 'sonnet' },
      auditor2: { engine: 'codex', modelId: 'gpt-5.4' },
      auditor3: { engine: 'pi', modelId: 'audit-pi-3' },
    },
    sessions: {},
    eliminated: [],
    availableRoles: ['racerA', 'racerB', 'judge', 'builder', 'auditor', 'auditor2', 'auditor3'],
    pitRoles: ['racerA', 'racerB'],
    roleViews: {
      builder: {
        role: 'builder',
        memberStatus: 'finished',
        finished: true,
        active: false,
        hasSession: true,
        presetLocked: false,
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
    noticeSignature: 'done',
    stats: {
      planning: { durationMs: 60_000, inputTokens: 30_000, outputTokens: 4_000, costUsd: 0.2 },
      building: { durationMs: 80_000, inputTokens: 50_000, outputTokens: 5_000, costUsd: 0.3 },
      auditing: { durationMs: 40_000, inputTokens: 20_000, outputTokens: 2_000, costUsd: 0.1 },
    },
    bodies: {
      artifacts: {
        rebuttalA: '## ⚔ 反驳\n- 选手 B 缺少空值保护。',
      },
      finalPlan:
        '## 二、设计溯源\n| 设计点 | 来源 | 说明 |\n| --- | --- | --- |\n| 核心方案 | 选手 B | 主干 |\n| 校验层 | 选手 A | 补充 |\n',
    },
    createdAt: 1_735_344_000_000,
    updatedAt: 1_735_344_200_000,
    ...overrides,
  };
}

function extractTextY(svg: string, needle: string): number {
  const m = new RegExp(`<text x="[0-9.]+" y="([0-9.]+)"[^>]*>${needle}</text>`).exec(svg);
  if (!m) throw new Error(`Missing text node: ${needle}`);
  return Number(m[1]);
}

describe('renderRaceBattleReportSvg (dual-style: broadcast default + editorial trophy)', () => {
  it('renders broadcast style by default with clean XML, NO faster/cheaper badges, Agent icons, gradient stripe, and dark-on-light QR', () => {
    const model = buildRaceBattleReportModel(sampleRace(['dsh', 'omp', 'opencode']), {
      lang: 'zh',
      currency: 'cny',
      cnyRate: 7.2,
      privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      overrides: { note: '这是一句简洁点评' },
    });

    for (const theme of BATTLE_REPORT_THEME_IDS) {
      const rendered = renderRaceBattleReportSvg(model, {
        theme,
        idPrefix: `t-${theme}`,
        qrMatrix: { size: 3, data: [1, 0, 1, 0, 1, 0, 1, 0, 1] },
      });

      expect(rendered.svg.startsWith('<svg ')).toBe(true);
      expect(rendered.svg.endsWith('</svg>')).toBe(true);
      expect(() => encodeURIComponent(rendered.svg)).not.toThrow();
      expect(rendered.svg).not.toContain('\u0000');
      expect(rendered.svg).not.toContain('\u001b');
      expect(rendered.svg).toContain('&lt;State&gt; &amp; &quot;Projection&quot;');
      expect(rendered.svg).toContain('方案胜出');
      expect(rendered.svg).toContain('CYBERSLOTS');
      expect(rendered.svg).toContain('linearGradient');
      expect(rendered.svg).toContain('feTurbulence');
      expect(rendered.svg).toContain('赛马冲线对比');
      expect(rendered.svg).toContain('stroke-dasharray="2.5 2.5"');
      expect(rendered.svg).toContain('deepseek-r1');
      expect(rendered.svg).toContain('MiniMax-M4');
      expect(rendered.svg).toContain('gateway-agent-x');
      expect(rendered.svg).toContain('这是一句简洁点评');

      // 反例守卫：确保旧文案、浮夸提速/降本签、争宠荧光黄绿与噪声绝不回流
      expect(rendered.svg).not.toContain('#D4FF00');
      expect(rendered.svg).not.toContain('P1 · 胜出');
      expect(rendered.svg).not.toContain('头马胜出');
      expect(rendered.svg).not.toMatch(/>(快|省) \d+%</);
      expect(rendered.svg).not.toContain('bg-dots');
      expect(rendered.svg).not.toContain('height="3.5"');
      expect(rendered.svg).not.toContain('>VS<');
      expect(rendered.svg).not.toContain('主框架');
      expect(rendered.svg).not.toContain('定稿版本');
      expect(rendered.svg).not.toContain('血统');
      expect(rendered.svg).not.toContain('deepseek-official/');
      expect(rendered.svg).not.toContain('minimax-cn/');
      expect(rendered.svg).not.toContain('选手 B');
      expect(rendered.svg).not.toContain('2×');

      if (theme === 'onyx-gold') {
        expect(rendered.svg).toMatch(
          /<rect [^>]*fill="#E8E8EC" stroke="#3A3A40"[^>]*\/><rect [^>]*fill="#161618"\/>/,
        );
      }
    }
  });

  it('supports broadcast build_audit (untruncated Repair Loop), undelivered (no #1 watermark), plan_only, unknown engines, and proto keys', () => {
    const buildAuditModel = buildRaceBattleReportModel(
      sampleRace(['claude', 'codex'], {
        mode: 'build_audit',
        repairRound: 2,
        roles: {
          racerA: { engine: 'claude', modelId: 'claude-opus-4-6' },
          racerB: { engine: 'codex', modelId: 'gpt-5.4' },
          judge: { engine: 'claude', modelId: 'claude-opus-4-6' },
          builder: { engine: 'codex', modelId: 'gpt-5.4', effort: 'high' },
          auditor: { engine: 'claude', modelId: 'claude-sonnet-4-6' },
          auditor2: { engine: 'antigravity', modelId: 'gemini-2.5-pro' },
          auditor3: { engine: 'kimi', modelId: 'kimi-k2' },
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const buildAuditSvg = renderRaceBattleReportSvg(buildAuditModel, { theme: 'pure-studio' }).svg;
    expect(buildAuditSvg).toContain('>High</text>');
    expect(buildAuditSvg).toContain('2 Repair Loops · Passed');
    expect(buildAuditSvg).toContain('agy-');
    expect(buildAuditSvg).not.toContain('Winning Plan');

    // 胜出者动态皮肤切换：antigravity 极光蓝 / claude 熔岩橙 / codex 翡翠绿
    const agyWinSvg = renderRaceBattleReportSvg(
      buildRaceBattleReportModel(sampleRace(['antigravity', 'claude'], { adoptStrategy: 'preferA' }), {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      }),
      { theme: 'onyx-gold' },
    ).svg;
    expect(agyWinSvg).toContain('#7DD3FC');
    expect(agyWinSvg).toContain('feGaussianBlur');

    const codexWinSvg = renderRaceBattleReportSvg(
      buildRaceBattleReportModel(sampleRace(['codex', 'claude'], { adoptStrategy: 'preferA' }), {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      }),
      { theme: 'onyx-gold' },
    ).svg;
    expect(codexWinSvg).toContain('#6EE7B7');

    const undelivModel = buildRaceBattleReportModel(
      sampleRace(['dsh', 'omp', 'opencode'], {
        eliminated: ['racerC'],
        adoptStrategy: 'adoptSource',
        repairRound: 8,
        maxRepairRounds: 10,
        outcomeKind: 'undelivered',
        delivered: false,
        audit: { passed: false, issues: ['Still failing'], hasBody: true },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const undelivSvg = renderRaceBattleReportSvg(undelivModel, { theme: 'onyx-gold' }).svg;
    expect(undelivSvg).toContain('stroke-dasharray="2.5 2.5"');
    expect(undelivSvg).toContain('text-decoration="line-through"');
    expect(undelivSvg).toContain('8/10 Rounds · Undelivered');
    expect(undelivSvg).not.toContain('feGaussianBlur');
    expect(undelivSvg).not.toContain('#7DD3FC');

    const unknownEngineModel = buildRaceBattleReportModel(
      sampleRace(['unknown-engine' as EngineId, 'acp:custom' as EngineId], {
        stats: { planning: { durationMs: Number.POSITIVE_INFINITY, inputTokens: 1000, outputTokens: 200 } },
        repairRound: Number.NaN,
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const unknownSvg = renderRaceBattleReportSvg(unknownEngineModel, { theme: 'editorial-light' }).svg;
    expect(unknownSvg).toContain('<svg ');
    expect(unknownSvg).not.toContain('Infinity');
    expect(unknownSvg).not.toContain('NaN');

    const protoModel = buildRaceBattleReportModel(
      sampleRace(['toString' as EngineId, '__proto__' as EngineId]),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const protoSvg = renderRaceBattleReportSvg(protoModel, { theme: 'toString' as never }).svg;
    expect(protoSvg).toContain('<svg ');
    expect(protoSvg).not.toContain('function toString');
  });

  it('coexists with editorial trophy style: zero-text gold trophy, NO faster/cheaper badges, Winning Plan copy, and hidden trophy on undelivered', () => {
    const winA = buildRaceBattleReportModel(
      sampleRace(['antigravity', 'kimi', 'acp'], { adoptStrategy: 'adoptA', mode: 'plan_only', finalPlanVersion: 2 }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: true },
      },
    );
    const svgA = renderRaceBattleReportSvg(winA, { style: 'editorial', theme: 'pure-studio' });
    expect(svgA.svg).toContain('agy-');
    expect(svgA.svg).toContain('Winning Plan');
    expect(svgA.svg).not.toContain('P1 · Winner');
    expect(svgA.svg).not.toMatch(/\b(Faster|Cheaper) \d+%/);
    expect(svgA.svg).toContain('Plan Finalized');
    const textContentA = svgA.svg.replace(/<[^>]+>/g, ' ');
    expect(textContentA).not.toMatch(/\bv2\b/);
    expect(svgA.svg).not.toContain('Est. Cost');
    expect(svgA.svg).not.toContain('Primary');

    // 竖版海报：胜出主角位于 challengers 列表上方，且右侧渲染零字样雕塑奖杯
    expect(extractTextY(svgA.svg, 'deepseek-r1')).toBeLessThan(extractTextY(svgA.svg, 'MiniMax-M4'));
    const trophyMatch = /<svg [^>]*viewBox="0 0 160 152"[^>]*>([\s\S]*?)<\/svg>/.exec(svgA.svg);
    expect(trophyMatch).toBeTruthy();
    expect(trophyMatch![1]).not.toContain('<text');
    expect(trophyMatch![1]).not.toMatch(/\bF1\b|\bP1\b/);

    const buildAuditModel = buildRaceBattleReportModel(
      sampleRace(['claude', 'codex'], { mode: 'build_audit' }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const baSvg = renderRaceBattleReportSvg(buildAuditModel, { style: 'editorial', theme: 'editorial-light' });
    expect(baSvg.svg).toContain('gpt-5.4');
    expect(baSvg.svg).toContain('audit-pi-3');
    expect(baSvg.svg).not.toContain('Winning Plan');
  });

  it('keeps editorial trophy safeguards: no opacity dimming, >6 round overflow +N, proto-key guard, sheen gradient, and split CJK file unit', () => {
    const eliminatedRace = buildRaceBattleReportModel(
      sampleRace(['dsh', 'omp', 'opencode'], {
        eliminated: ['racerC'],
        preJudgeMode: 'suggest',
        repairRound: 8,
        maxRepairRounds: 10,
        outcomeKind: 'undelivered',
        delivered: false,
        roles: {
          racerA: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'high' },
          racerB: { engine: 'omp', modelId: 'MiniMax-M4', effort: 'high' },
          racerC: { engine: 'opencode', modelId: 'very-long-model-name-for-two-line-wrap', effort: 'high' },
          judge: { engine: 'claude', modelId: 'opus' },
          preJudge: { engine: 'kimi', modelId: 'kimi-k2' },
          builder: { engine: 'codex', modelId: 'gpt-5.4' },
          auditor: { engine: 'claude', modelId: 'sonnet' },
          auditor2: { engine: 'claude', modelId: 'sonnet' },
        },
        audit: {
          passed: false,
          issues: ['Still failing'],
          hasBody: true,
          subAudits: [
            { role: 'auditor', presetId: 'builtin:security', passed: false, issues: ['Still failing'], hasBody: true },
            { role: 'auditor2', presetId: 'builtin:edge', passed: true, issues: [], hasBody: true },
          ],
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const out = renderRaceBattleReportSvg(eliminatedRace, { style: 'editorial', theme: 'editorial-light' });
    expect(out.svg).not.toContain('opacity="0.6"');
    expect(out.svg).toContain('stroke-dasharray="4 3"');
    expect(out.svg).toContain('Security &amp; Auth');
    expect(out.svg).toContain('Edge &amp; Regression');
    expect(out.svg).toContain('>8/10 Rounds · Undelivered<');
    expect(out.svg).toContain('>+5<');
    expect(out.svg).toContain('Pre-Judge');
    expect(out.svg).not.toContain('viewBox="0 0 160 152"');
    const elimLine = /<text x="([0-9.]+)" y="([0-9.]+)"[^>]*>very-long-model[^<]*<\/text>/.exec(out.svg);
    const statsLine = /<text x="([0-9.]+)" y="[0-9.]+" text-anchor="end"[^>]*>—<\/text>/.exec(out.svg);
    expect(elimLine).not.toBeNull();
    expect(statsLine).not.toBeNull();
    expect(Number(elimLine![1])).toBeLessThan(Number(statsLine![1]));

    const twoRacer = buildRaceBattleReportModel(
      sampleRace(['claude', 'codex'], { adoptStrategy: 'adoptB' }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const svg2 = renderRaceBattleReportSvg(twoRacer, { style: 'editorial', theme: 'pure-studio' });
    expect(svg2.svg).toContain('Winning Plan');
    expect(svg2.svg).toContain('viewBox="0 0 160 152"');
    expect(extractTextY(svg2.svg, 'MiniMax-M4')).toBeLessThan(extractTextY(svg2.svg, 'deepseek-r1'));

    const dualJudge = buildRaceBattleReportModel(
      sampleRace(['claude', 'codex'], {
        mode: 'plan_only',
        preJudgeMode: 'suggest',
        roles: {
          racerA: { engine: 'claude', modelId: 'opus' },
          racerB: { engine: 'codex', modelId: 'gpt-5.4' },
          preJudge: { engine: 'dsh', modelId: 'very-long-prejudge-model-identifier-0123456789' },
          judge: { engine: 'omp', modelId: 'very-long-judge-model-identifier-0123456789' },
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const djSvg = renderRaceBattleReportSvg(dualJudge, { style: 'editorial', theme: 'editorial-light' });
    expect(djSvg.svg).toContain('Pre-Judge');
    expect(djSvg.svg).toContain('Judge');

    const partialUndeliv = buildRaceBattleReportModel(
      sampleRace(['claude', 'codex'], {
        repairRound: 2,
        maxRepairRounds: 5,
        outcomeKind: 'undelivered',
        delivered: false,
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    expect(renderRaceBattleReportSvg(partialUndeliv, { style: 'editorial', theme: 'editorial-light' }).svg).toContain(
      'fill="none" stroke="#B4322B"',
    );

    const protoModel = buildRaceBattleReportModel(
      sampleRace(['toString' as EngineId, '__proto__' as EngineId]),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const protoSvg = renderRaceBattleReportSvg(protoModel, { style: 'editorial', theme: 'toString' as never }).svg;
    expect(protoSvg).toContain('<svg ');
    expect(protoSvg).not.toContain('function toString');

    const polishModel = buildRaceBattleReportModel(
      sampleRace(['claude', 'codex'], {
        adoptStrategy: 'preferB',
        roleViews: {
          builder: {
            role: 'builder',
            memberStatus: 'finished',
            finished: true,
            active: false,
            hasSession: true,
            presetLocked: false,
            canStop: false,
            canRetry: false,
            canTune: false,
            canEliminate: false,
            builderChangeSummary: { fileCount: 7, canRollback: true },
          },
        },
      }),
      {
        lang: 'zh',
        currency: 'cny',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const polishSvg = renderRaceBattleReportSvg(polishModel, { style: 'editorial', theme: 'editorial-light' }).svg;
    expect(polishSvg).toContain('方案胜出');
    expect(polishSvg).not.toContain('P1 · 胜出');
    expect(polishSvg).toContain('p1-sheen-');
    expect(polishSvg).toContain('>7<tspan dx="4"');
    expect(polishSvg).toContain('>个</tspan>');
    const auditDotMatch = polishSvg.match(/<circle cx="([\d.]+)" cy="[\d.]+" r="3\.2" fill="#1A6B40"\/>/);
    expect(auditDotMatch).toBeTruthy();
    expect(Number(auditDotMatch![1])).toBeLessThan(690);
  });

  it('places total duration label before elapsed time and renders full cache rate label without truncation', () => {
    const cachedRace = sampleRace(['dsh', 'omp'], {
      stats: {
        planning: { durationMs: 60_000, inputTokens: 800_000, outputTokens: 12_000, cachedTokens: 96_000, costUsd: 0.2 },
        building: { durationMs: 120_000, inputTokens: 50_000, outputTokens: 5_300, costUsd: 0.03 },
      },
    });
    const model = buildRaceBattleReportModel(cachedRace, {
      lang: 'zh',
      currency: 'cny',
      cnyRate: 7.2,
      privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
    });

    const broadcastSvg = renderRaceBattleReportSvg(model, {
      theme: 'onyx-gold',
      qrMatrix: { size: 3, data: [1, 0, 1, 0, 1, 0, 1, 0, 1] },
    }).svg;
    const lblMatch = /<text x="([0-9.]+)"[^>]*>总耗时<\/text>/.exec(broadcastSvg);
    const valMatch = /<text x="([0-9.]+)"[^>]*>3m 00s<\/text>/.exec(broadcastSvg);
    expect(lblMatch).not.toBeNull();
    expect(valMatch).not.toBeNull();
    expect(Number(lblMatch![1])).toBeLessThan(Number(valMatch![1]));
    expect(broadcastSvg).toContain('缓存率 11%');
    expect(broadcastSvg).not.toMatch(/缓\d+%/);

    // 典藏奖杯 4 列 KPI + 二维码：Token 副行完整保留「缓存率 11%」不截断
    const editorialSvg = renderRaceBattleReportSvg(model, {
      style: 'editorial',
      theme: 'editorial-light',
      qrMatrix: { size: 3, data: [1, 0, 1, 0, 1, 0, 1, 0, 1] },
    }).svg;
    expect(editorialSvg).toContain('缓存率 11%');
    expect(editorialSvg).not.toMatch(/缓\d+%/);
  });
});
