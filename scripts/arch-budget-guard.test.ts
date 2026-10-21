/**
 * arch-budget-guard 契约测试（契约 344 / 205 / 203）。
 *
 * 两层判据：
 * 1. 纯函数：指标口径、policy 边界、历史重放、判定（新增/增长/收紧/失效）、
 *    基线校验、更新计划、接受路径校验、并发原子写；
 * 2. 门禁真的能跑：`--selftest` 通过（A–Z 封闭夹具），且接线后位置/参数正确。
 *
 * 契约 203（能红）：本文件至少有一条用例会在「删掉新增越界检测」时变红 —— 见
 * `evaluate：基线外越界必须逐指标报违规`。实现时另对手工删掉 evaluate 的
 * new-over-policy 分支、planBaselineUpdate 的上涨拒绝、writeBaselineAtomic 的
 * 并发比较三处做过变异验证（删规则 → 对应用例红）。
 *
 * 只跑定向：`npx vitest run scripts/arch-budget-guard.test.ts`（契约 417，未跑全量）。
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  MAX_REASON,
  POLICY,
  analyzeSource,
  assertUniquePaths,
  evaluate,
  inPolicy,
  isValidBaselineKey,
  loadScanOrThrow,
  normalizePath,
  parseBaseline,
  planBaselineUpdate,
  policyOf,
  renameWithRetry,
  replayHistory,
  samePolicy,
  scanRoot,
  seedBaseline,
  serializeBaseline,
  validatePolicyHistory,
  validateRegression,
  writeBaselineAtomic,
} from './arch-budget-guard.mjs';

const GUARD = fileURLToPath(new URL('./arch-budget-guard.mjs', import.meta.url));
const PKG_ROOT = join(dirname(GUARD), '..');
const ZERO = { branches: 0, statements: 0, bytes: 0 };

function state(grandfathered: Record<string, { branches: number; statements: number; bytes: number }>, opts: any = {}) {
  const history =
    opts.history ??
    Object.entries(grandfathered)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, m]) => ({ date: '2026-01-01', path, action: 'seed', from: { ...ZERO }, to: { ...m }, reason: 'test seed' }));
  return { policy: opts.policy ?? policyOf(POLICY), grandfathered, history, policyHistory: opts.policyHistory ?? [] };
}

function entry(path: string, branches: number, statements: number, bytes: number) {
  return { path, branches, statements, bytes };
}

/** 建一棵最小 product-source 树（src + mobile/src）；emptyMobile 用于测「根为空」。 */
function makeRoot(files: Record<string, string>, opts: { emptyMobile?: boolean } = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'arch-budget-root-'));
  for (const [rel, text] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text, 'utf8');
  }
  if (opts.emptyMobile) mkdirSync(join(root, 'mobile', 'src'), { recursive: true });
  return root;
}

describe('analyzeSource 指标口径', () => {
  const cases: Array<[string, number, number, string]> = [
    ['if (a) {}', 1, 2, 'a.ts'],
    ['if (a) {} else {}', 1, 3, 'a.ts'],
    ['const x = a && b || c ?? d;', 3, 1, 'a.ts'],
    ['const x = a ? b : c;', 1, 1, 'a.ts'],
    ['switch (a) { case 1: break; default: break; }', 2, 3, 'a.ts'],
    ['for (;;) {}', 1, 2, 'a.ts'],
    ['for (const x in y) {}', 1, 2, 'a.ts'],
    ['for (const x of y) {}', 1, 2, 'a.ts'],
    ['while (a) {}', 1, 2, 'a.ts'],
    ['do {} while (a);', 1, 2, 'a.ts'],
    ['try { f(); } catch (e) {}', 1, 2, 'a.ts'],
    ['try {} catch (e) {}', 1, 1, 'a.ts'],
    ['const f = (a) => a + 1;', 0, 1, 'a.ts'],
    // setParentNodes = true 的锚点：函数体 Block 不计语句（否则会误计为 3）。
    ['function f(){ x; }', 0, 2, 'a.ts'],
    ['const A = () => <div>{a ? b : c}{x && y}</div>;', 2, 1, 'a.tsx'],
  ];

  it.each(cases)('%s → %i 分支 / %i 语句', (src, branches, statements, name) => {
    const m = analyzeSource(src, name);
    expect(m.branches).toBe(branches);
    expect(m.statements).toBe(statements);
    expect(m.bytes).toBe(Buffer.byteLength(src, 'utf8'));
  });

  it('functions 只报告：箭头函数计 1', () => {
    expect(analyzeSource('const f = (a) => a + 1;', 'a.ts').functions).toBe(1);
  });

  it('坏语法 parseDiagnostics 非零（调用方必须 fail-closed）', () => {
    expect(analyzeSource('function ( {', 'a.ts').parseDiagnostics).toBe(2);
  });
});

describe('inPolicy 边界（含边界值通过）', () => {
  it('400/2000/200000 通过', () => {
    expect(inPolicy({ branches: 400, statements: 2000, bytes: 200000 })).toBe(true);
  });

  it.each([
    [{ branches: 401, statements: 2000, bytes: 200000 }],
    [{ branches: 400, statements: 2001, bytes: 200000 }],
    [{ branches: 400, statements: 2000, bytes: 200001 }],
  ])('越一个点即失败 %o', (m) => {
    expect(inPolicy(m)).toBe(false);
  });
});

describe('normalizePath / 基线键', () => {
  it('反斜杠与前导 ./ 归一为 POSIX', () => {
    expect(normalizePath('src\\main\\A.ts')).toBe('src/main/A.ts');
    expect(normalizePath('./src/x.ts')).toBe('src/x.ts');
    expect(analyzeSource('const x = 1;', 'src\\main\\A.ts').path).toBe('src/main/A.ts');
  });

  it('合法文件名中的 .. 不误杀', () => {
    expect(isValidBaselineKey('src/foo..bar.ts')).toBe(true);
  });

  it.each(['/abs/x.ts', '../x.ts', 'C:/x.ts', 'src\\x.ts'])('非法键被拒绝：%s', (bad) => {
    expect(isValidBaselineKey(bad)).toBe(false);
  });

  it.each(['__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'notsrc/x.ts', 'src//x.ts', 'src/./x.ts', 'src/', 'src/../x.ts'])(
    '原型链/宇宙外/非规范整键被拒绝：%s',
    (bad) => {
      expect(isValidBaselineKey(bad)).toBe(false);
    },
  );

  it.each(['src/prototype/big.ts', 'mobile/src/constructor/x.ts', 'src/__proto__/big.ts'])(
    '嵌套的原型名段是合法产品路径，不得误杀：%s',
    (good) => {
      expect(isValidBaselineKey(good)).toBe(true);
    },
  );
});

describe('replayHistory 历史账本', () => {
  it('seed → lower 重放为投影', () => {
    const history = [
      { date: '2026-01-01', path: 'src/a.ts', action: 'seed', from: ZERO, to: { branches: 10, statements: 20, bytes: 30 }, reason: 'seed' },
      { date: '2026-01-02', path: 'src/a.ts', action: 'lower', from: { branches: 10, statements: 20, bytes: 30 }, to: { branches: 9, statements: 20, bytes: 30 }, reason: 'lower' },
    ];
    const r = replayHistory(history);
    expect(r.errors).toEqual([]);
    expect(r.projection['src/a.ts']).toEqual({ branches: 9, statements: 20, bytes: 30 });
  });

  it('from 不接上一条 to → 报错', () => {
    const history = [
      { date: '2026-01-01', path: 'src/a.ts', action: 'seed', from: ZERO, to: { branches: 10, statements: 20, bytes: 30 }, reason: 'seed' },
      { date: '2026-01-02', path: 'src/a.ts', action: 'lower', from: { branches: 8, statements: 20, bytes: 30 }, to: { branches: 7, statements: 20, bytes: 30 }, reason: 'bad' },
    ];
    expect(replayHistory(history).errors.some((e: string) => e.includes('from'))).toBe(true);
  });

  it('seed 不是首行 → 报错', () => {
    const history = [
      { date: '2026-01-01', path: 'src/a.ts', action: 'accept', from: ZERO, to: { branches: 1, statements: 1, bytes: 1 }, reason: 'a' },
      { date: '2026-01-02', path: 'src/a.ts', action: 'seed', from: { branches: 1, statements: 1, bytes: 1 }, to: { branches: 2, statements: 2, bytes: 2 }, reason: 'bad' },
    ];
    expect(replayHistory(history).errors.some((e: string) => e.includes('seed'))).toBe(true);
  });

  it('lower 上涨 → 报错', () => {
    const history = [
      { date: '2026-01-01', path: 'src/a.ts', action: 'seed', from: ZERO, to: { branches: 10, statements: 20, bytes: 30 }, reason: 'seed' },
      { date: '2026-01-02', path: 'src/a.ts', action: 'lower', from: { branches: 10, statements: 20, bytes: 30 }, to: { branches: 11, statements: 20, bytes: 30 }, reason: 'bad' },
    ];
    expect(replayHistory(history).errors.some((e: string) => e.includes('lower'))).toBe(true);
  });

  it('prune 的 to 必须全 0', () => {
    const history = [
      { date: '2026-01-01', path: 'src/a.ts', action: 'seed', from: ZERO, to: { branches: 10, statements: 20, bytes: 30 }, reason: 'seed' },
      { date: '2026-01-02', path: 'src/a.ts', action: 'prune', from: { branches: 10, statements: 20, bytes: 30 }, to: { branches: 1, statements: 0, bytes: 0 }, reason: 'bad' },
    ];
    expect(replayHistory(history).errors.some((e: string) => e.includes('prune'))).toBe(true);
  });

  it('原型链路径 → 报错且不污染投影', () => {
    const r = replayHistory([
      { date: '2026-01-01', path: '__proto__', action: 'seed', from: ZERO, to: { branches: 1, statements: 1, bytes: 1 }, reason: 'x' },
    ]);
    expect(r.errors.some((e: string) => e.includes('非法路径'))).toBe(true);
    expect(Object.keys(r.projection)).toEqual([]);
  });
});

describe('evaluate 判定', () => {
  it('基线外越界必须逐指标报违规（契约 203 锚点：删掉检测本用例必红）', () => {
    const r = evaluate([entry('src/new.ts', 401, 10, 100)], {});
    expect(r.ok).toBe(false);
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0]).toMatchObject({ path: 'src/new.ts', kind: 'new-over-policy', metric: 'branches', current: 401, limit: 400 });
    expect(r.counts.newOverPolicy).toBe(1);
  });

  it('新增越界逐指标各一条（三项同时超限）', () => {
    const r = evaluate([entry('src/new.ts', 401, 2001, 200001)], {});
    expect(r.violations.map((v: any) => v.metric)).toEqual(['branches', 'statements', 'bytes']);
  });

  it('祖父路径任一指标上涨即违规（402 vs 401，即使仍在政策外）', () => {
    const r = evaluate([entry('src/a.ts', 402, 804, 100000)], { 'src/a.ts': { branches: 401, statements: 804, bytes: 100000 } });
    expect(r.ok).toBe(false);
    expect(r.violations[0]).toMatchObject({ kind: 'grandfathered-growth', metric: 'branches', current: 402, baseline: 401 });
  });

  it('三项均不涨且至少一项下降 → 可收紧告警、不失败', () => {
    const r = evaluate([entry('src/a.ts', 401, 802, 99000)], { 'src/a.ts': { branches: 401, statements: 804, bytes: 100000 } });
    expect(r.ok).toBe(true);
    expect(r.counts.tightenable).toBe(1);
    expect(r.warnings[0].kind).toBe('tightenable');
  });

  it('已落入政策的祖父条目 → 剪除候选告警', () => {
    const r = evaluate([entry('src/a.ts', 10, 20, 30)], { 'src/a.ts': { branches: 10, statements: 20, bytes: 30 } });
    expect(r.ok).toBe(true);
    expect(r.warnings[0].pruneCandidate).toBe(true);
  });

  it('基线路径消失 → 失效告警、不失败', () => {
    const r = evaluate([], { 'src/gone.ts': { branches: 500, statements: 500, bytes: 500 } });
    expect(r.ok).toBe(true);
    expect(r.counts.stale).toBe(1);
    expect(r.warnings[0].kind).toBe('stale');
  });

  it('parseDiagnostics 非空 → 违规（拒绝假绿）', () => {
    const r = evaluate([], {}, POLICY, [{ path: 'src/bad.ts', count: 2 }]);
    expect(r.ok).toBe(false);
    expect(r.violations[0]).toMatchObject({ kind: 'parse-error', path: 'src/bad.ts' });
  });

  it('parse error 的路径仍算「在扫描中」：只报解析失败，不得叠加失效告警', () => {
    const r = evaluate([], { 'src/a.ts': { branches: 401, statements: 10, bytes: 100 } }, POLICY, [
      { path: 'src/a.ts', count: 2 },
    ]);
    expect(r.counts.stale).toBe(0);
    expect(r.warnings.some((w: any) => w.kind === 'stale')).toBe(false);
    expect(r.violations.map((v: any) => v.kind)).toEqual(['parse-error']);
  });

  it('Object.prototype 名字不得被当成祖父条目（hasOwn 变异锚点）', () => {
    const r = evaluate([entry('hasOwnProperty', 401, 10, 100)], {});
    expect(r.ok).toBe(false);
    expect(r.violations[0]).toMatchObject({ path: 'hasOwnProperty', kind: 'new-over-policy' });
  });
});

describe('M1 口径：祖父条目即使已落入 policy，任一指标上涨仍然是违规', () => {
  // 这三项都在政策内（1<=400 / 41<=2000 / 远小于 200000），只有 statements 比基线多 1。
  const base = { 'src/p.ts': { branches: 1, statements: 40, bytes: 500 } };
  const current = [entry('src/p.ts', 1, 41, 500)];

  it('evaluate：政策内上涨 → grandfathered-growth', () => {
    const r = evaluate(current, base);
    expect(r.ok).toBe(false);
    expect(r.violations[0]).toMatchObject({ kind: 'grandfathered-growth', metric: 'statements', current: 41, baseline: 40 });
    expect(r.counts.grandfatheredGrowth).toBe(1);
  });

  it('evaluate：只有 bytes 上涨也算（bytes-only）', () => {
    const r = evaluate([entry('src/p.ts', 1, 40, 501)], base);
    expect(r.ok).toBe(false);
    expect(r.violations[0]).toMatchObject({ kind: 'grandfathered-growth', metric: 'bytes' });
  });

  it('planBaselineUpdate：未接受 → 整次拒绝', () => {
    const plan = planBaselineUpdate({ entries: current, baseline: state(base), accepts: [], reason: '' });
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(' ')).toContain('--accept-regression');
  });

  it('planBaselineUpdate：政策内上涨可被显式接受，且同一次 update 不得顺手剪除', () => {
    const plan = planBaselineUpdate({ entries: current, baseline: state(base), accepts: ['src/p.ts'], reason: 'in-policy raise' });
    expect(plan.ok).toBe(true);
    expect(plan.next!.history.at(-1)).toMatchObject({ action: 'accept', path: 'src/p.ts' });
    expect(plan.next!.grandfathered['src/p.ts']).toEqual({ branches: 1, statements: 41, bytes: 500 });
    expect(plan.counts.pruned).toBe(0);
  });
});

describe('fail-closed：parse error 不得参与 update / seed', () => {
  const parseErrors = [{ path: 'src/a.ts', count: 2 }];

  it('planBaselineUpdate：带 parse error → 整次拒绝（否则会把祖父条目当失效剪掉）', () => {
    const plan = planBaselineUpdate({
      entries: [],
      baseline: state({ 'src/a.ts': { branches: 401, statements: 10, bytes: 100 } }),
      accepts: [],
      reason: '',
      parseErrors,
    });
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(' ')).toContain('src/a.ts');
    expect(plan.errors.join(' ')).toContain('解析失败');
  });

  it('seedBaseline：带 parse error → 抛错且不产出基线', () => {
    expect(() => seedBaseline({ entries: [entry('src/big.ts', 401, 10, 100)], reason: 'seed', parseErrors })).toThrow(/解析失败/);
  });
});

describe('reason 长度硬上限（写出的基线必须被自身加载器接受）', () => {
  const long = 'x'.repeat(MAX_REASON + 1);

  it('planBaselineUpdate 超长理由 → 拒绝', () => {
    const plan = planBaselineUpdate({
      entries: [entry('src/a.ts', 402, 10, 100)],
      baseline: state({ 'src/a.ts': { branches: 401, statements: 10, bytes: 100 } }),
      accepts: ['src/a.ts'],
      reason: long,
    });
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(' ')).toContain(String(MAX_REASON));
  });

  it('seedBaseline 超长理由 → 抛错', () => {
    expect(() => seedBaseline({ entries: [entry('src/big.ts', 401, 10, 100)], reason: long })).toThrow(/500/);
  });

  it('seedBaseline 空理由 → 抛错（否则写出的 history 行会被自身加载器拒绝）', () => {
    expect(() => seedBaseline({ entries: [entry('src/big.ts', 401, 10, 100)], reason: '   ' })).toThrow(/非空/);
  });

  it('seedBaseline 非法日期 → 抛错', () => {
    expect(() =>
      seedBaseline({ entries: [entry('src/big.ts', 401, 10, 100)], reason: 'seed', date: '2026-99-99' }),
    ).toThrow(/YYYY-MM-DD/);
  });

  it('parseBaseline 拒绝不存在的日历日期（2026-99-99）', () => {
    const text = serializeBaseline(
      state(
        { 'src/a.ts': { branches: 401, statements: 10, bytes: 100 } },
        {
          history: [
            {
              date: '2026-99-99',
              path: 'src/a.ts',
              action: 'seed',
              from: { ...ZERO },
              to: { branches: 401, statements: 10, bytes: 100 },
              reason: 'test seed',
            },
          ],
        },
      ),
    );
    const parsed = parseBaseline(text);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.join(' ')).toContain('真实存在的日期');
  });

  it('grandfathered 空 + history 含 hasOwnProperty → 拒绝（不得被 Object.prototype 名字骗过）', () => {
    const text = serializeBaseline(
      state(
        {},
        {
          history: [
            {
              date: '2026-01-01',
              path: 'hasOwnProperty',
              action: 'seed',
              from: { ...ZERO },
              to: { branches: 1, statements: 1, bytes: 1 },
              reason: 'x',
            },
          ],
        },
      ),
    );
    const parsed = parseBaseline(text);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.join(' ')).toContain('非法路径');
  });

  it('恰好 MAX_REASON 字符可以写入，且写出的基线能被 parseBaseline 接受', () => {
    const seeded = seedBaseline({ entries: [entry('src/big.ts', 401, 10, 100)], reason: 'y'.repeat(MAX_REASON) });
    expect(seeded.history[0].reason).toHaveLength(MAX_REASON);
    expect(parseBaseline(serializeBaseline(seeded)).ok).toBe(true);
  });
});

describe('parseBaseline 校验', () => {
  const validText = () => serializeBaseline(state({ 'src/a.ts': { branches: 401, statements: 10, bytes: 100 } }));

  it('合法基线与 history 投影一致 → ok', () => {
    const r = parseBaseline(validText());
    expect(r.ok).toBe(true);
    expect(r.grandfathered['src/a.ts'].branches).toBe(401);
  });

  it('手改投影数字（不追加历史行）→ 不一致', () => {
    const raw = JSON.parse(validText());
    raw.grandfathered['src/a.ts'].branches += 1;
    const r = parseBaseline(JSON.stringify(raw));
    expect(r.ok).toBe(false);
    expect(r.errors.some((e: string) => e.includes('历史') || e.includes('不一致'))).toBe(true);
  });

  it('policy 阈值不一致 → 报两侧 policy', () => {
    const raw = JSON.parse(validText());
    raw.policy.maxBranches = 401;
    const r = parseBaseline(JSON.stringify(raw));
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toContain('401');
    expect(r.errors.join(' ')).toContain('400');
  });

  it('metricVersion / parserVersion 不一致 → fail-closed', () => {
    for (const patch of [{ metricVersion: 'other' }, { parserVersion: '0.0.0' }]) {
      const raw = JSON.parse(validText());
      Object.assign(raw.policy, patch);
      const r = parseBaseline(JSON.stringify(raw));
      expect(r.ok).toBe(false);
      expect(r.errors.join(' ')).toContain('policy 不一致');
    }
  });

  it('损坏 JSON → fail-closed', () => {
    expect(parseBaseline('{not json').ok).toBe(false);
  });

  it('非法基线键（绝对路径）→ fail-closed', () => {
    const raw = JSON.parse(validText());
    raw.grandfathered = { '/abs/a.ts': { branches: 401, statements: 10, bytes: 100 } };
    raw.history = [{ date: '2026-01-01', path: '/abs/a.ts', action: 'seed', from: ZERO, to: { branches: 401, statements: 10, bytes: 100 }, reason: 'x' }];
    expect(parseBaseline(JSON.stringify(raw)).ok).toBe(false);
  });

  it('allowPolicyMismatch 仅供 policy 变更读取旧基线（账本仍须自洽）', () => {
    const raw = JSON.parse(validText());
    raw.policy.maxBranches = 401;
    // 真实旧基线是「policy 变了但账本一致」：锚点与 policyHistory 同步指向 401。
    raw.initialPolicy.maxBranches = 401;
    const r = parseBaseline(JSON.stringify(raw), { allowPolicyMismatch: true });
    expect(r.ok).toBe(true);
    expect(r.policyMismatch).toBe(true);
  });
});

describe('policy 锚点与 policyHistory 链式校验（加载侧兜底）', () => {
  const oldPolicy = { ...policyOf(POLICY), maxBranches: 500 };
  const policyRow = (from: any, to: any, reason = 'policy change') => ({ date: '2026-01-02', from: policyOf(from), to: policyOf(to), reason });
  const anchored = () => JSON.parse(serializeBaseline(state({}, { policy: oldPolicy })));

  it('写入路径自动落 initialPolicy 锚点，且可被自身加载器接受', () => {
    const raw = anchored();
    expect(samePolicy(raw.initialPolicy, oldPolicy)).toBe(true);
    // 以写入时的 policy 作为期望值加载（否则命中的是 policy 不一致，而不是锚点规则）。
    expect(parseBaseline(JSON.stringify(raw), { expectedPolicy: oldPolicy }).ok).toBe(true);
  });

  it('缺 initialPolicy → fail-closed（否则阈值手改无从判定）', () => {
    const raw = anchored();
    delete raw.initialPolicy;
    const r = parseBaseline(JSON.stringify(raw));
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toContain('initialPolicy 缺失或形状非法');
  });

  it('手改 policy 却不追加 policyHistory → fail-closed（这是 M2 的加载侧兜底）', () => {
    const raw = anchored();
    raw.policy = policyOf(POLICY);
    const r = parseBaseline(JSON.stringify(raw));
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toContain('锚点');
  });

  it('policyHistory 首行 from 不接锚点 → fail-closed', () => {
    const raw = anchored();
    raw.policy = policyOf(POLICY);
    raw.policyHistory = [policyRow({ ...oldPolicy, maxBranches: 450 }, POLICY)];
    const r = parseBaseline(JSON.stringify(raw));
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toContain('initialPolicy');
  });

  it('policyHistory 末行 to 与 policy 不一致 → fail-closed', () => {
    const raw = anchored();
    raw.policy = policyOf(POLICY);
    raw.policyHistory = [policyRow(oldPolicy, { ...oldPolicy, maxBranches: 450 })];
    const r = parseBaseline(JSON.stringify(raw));
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toContain('末行');
  });

  it('锚点 + 合法 policyHistory 链 → ok', () => {
    const raw = anchored();
    raw.policy = policyOf(POLICY);
    raw.policyHistory = [policyRow(oldPolicy, POLICY)];
    expect(validatePolicyHistory(raw.policyHistory, raw.initialPolicy, raw.policy)).toEqual([]);
    expect(parseBaseline(JSON.stringify(raw)).ok).toBe(true);
  });

  it('planBaselineUpdate 原样保留 initialPolicy（锚点永不改写）', () => {
    const baseline = { ...state({}, { policy: oldPolicy }), initialPolicy: policyOf(oldPolicy) };
    const plan = planBaselineUpdate({ entries: [], baseline, accepts: [], acceptPolicyChange: true, reason: 'policy 500 -> 400' });
    expect(plan.ok).toBe(true);
    expect(samePolicy(plan.next!.initialPolicy, oldPolicy)).toBe(true);
    expect(samePolicy(plan.next!.policy, POLICY)).toBe(true);
    expect(parseBaseline(serializeBaseline(plan.next!)).ok).toBe(true);
  });
});

describe('planBaselineUpdate 更新计划', () => {
  const base = (grand: any) => ({ ...state(grand), history: state(grand).history });

  it('上涨且未接受 → 整次拒绝', () => {
    const plan = planBaselineUpdate({
      entries: [entry('src/a.ts', 402, 804, 100000)],
      baseline: base({ 'src/a.ts': { branches: 401, statements: 804, bytes: 100000 } }),
      accepts: [],
      reason: '',
    });
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(' ')).toContain('--accept-regression');
  });

  it('上涨 + 显式接受 → accept 行且投影更新', () => {
    const plan = planBaselineUpdate({
      entries: [entry('src/a.ts', 402, 804, 100000)],
      baseline: base({ 'src/a.ts': { branches: 401, statements: 804, bytes: 100000 } }),
      accepts: ['src/a.ts'],
      reason: 'approved',
    });
    expect(plan.ok).toBe(true);
    expect(plan.next!.grandfathered['src/a.ts']).toEqual({ branches: 402, statements: 804, bytes: 100000 });
    const last = plan.next!.history.at(-1);
    expect(last).toMatchObject({ action: 'accept', path: 'src/a.ts', reason: 'approved' });
    expect(last.from).toEqual({ branches: 401, statements: 804, bytes: 100000 });
  });

  it('下降 → 自动追加 lower 行', () => {
    const plan = planBaselineUpdate({
      entries: [entry('src/a.ts', 401, 802, 99000)],
      baseline: base({ 'src/a.ts': { branches: 401, statements: 804, bytes: 100000 } }),
      accepts: [],
      reason: '',
    });
    expect(plan.ok).toBe(true);
    expect(plan.counts.lowered).toBe(1);
    expect(plan.next!.history.at(-1)).toMatchObject({ action: 'lower', path: 'src/a.ts' });
  });

  it('非法日期 → 拒绝（写出的基线必须能被自身加载器接受）', () => {
    const plan = planBaselineUpdate({
      entries: [entry('src/a.ts', 402, 804, 100000)],
      baseline: base({ 'src/a.ts': { branches: 401, statements: 804, bytes: 100000 } }),
      accepts: ['src/a.ts'],
      reason: 'approved',
      date: '2026-99-99',
    });
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(' ')).toContain('YYYY-MM-DD');
  });

  it('扫描路径非法 → 整次拒绝（写/读同口径）', () => {
    const plan = planBaselineUpdate({
      entries: [entry('notsrc/x.ts', 401, 10, 100)],
      baseline: base({}),
      accepts: [],
      reason: '',
    });
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(' ')).toContain('合法基线键');
  });

  it('已落入政策 → prune 行并移出投影', () => {
    const plan = planBaselineUpdate({
      entries: [entry('src/a.ts', 10, 20, 30)],
      baseline: base({ 'src/a.ts': { branches: 10, statements: 20, bytes: 30 } }),
      accepts: [],
      reason: '',
    });
    expect(plan.ok).toBe(true);
    expect(plan.next!.grandfathered['src/a.ts']).toBeUndefined();
    expect(plan.next!.history.at(-1)?.action).toBe('prune');
  });

  it('基线路径消失 → prune 失效条目', () => {
    const plan = planBaselineUpdate({
      entries: [],
      baseline: base({ 'src/gone.ts': { branches: 500, statements: 500, bytes: 500 } }),
      accepts: [],
      reason: '',
    });
    expect(plan.ok).toBe(true);
    expect(plan.counts.pruned).toBe(1);
    expect(plan.next!.grandfathered['src/gone.ts']).toBeUndefined();
  });

  it('新增越界 + 接受 → accept from 0', () => {
    const plan = planBaselineUpdate({
      entries: [entry('src/new.ts', 401, 10, 100)],
      baseline: base({}),
      accepts: ['src/new.ts'],
      reason: 'new debt',
    });
    expect(plan.ok).toBe(true);
    expect(plan.next!.history.at(-1)).toMatchObject({ action: 'accept', from: ZERO });
  });

  it('未使用的接受 → 整次拒绝', () => {
    const plan = planBaselineUpdate({
      entries: [entry('src/a.ts', 10, 20, 30)],
      baseline: base({}),
      accepts: ['src/a.ts'],
      reason: 'x',
    });
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(' ')).toMatch(/无需接受|不需要接受/);
  });

  it('policy 不一致且未接受变更 → 拒绝；接受后写 policyHistory', () => {
    const oldPolicy = { ...policyOf(POLICY), maxBranches: 500 };
    const baseline = { ...state({}, { policy: oldPolicy }), policy: oldPolicy };
    const refused = planBaselineUpdate({ entries: [], baseline, accepts: [], reason: '' });
    expect(refused.ok).toBe(false);
    const accepted = planBaselineUpdate({
      entries: [],
      baseline,
      accepts: [],
      acceptPolicyChange: true,
      reason: 'policy 500 -> 400',
    });
    expect(accepted.ok).toBe(true);
    expect(samePolicy(accepted.next!.policy, POLICY)).toBe(true);
    expect(accepted.next!.policyHistory).toHaveLength(1);
    expect(accepted.next!.policyHistory[0]).toMatchObject({ reason: 'policy 500 -> 400' });
  });
});

describe('validateRegression 路径与前置条件', () => {
  const grand = { 'src/a.ts': { branches: 401, statements: 804, bytes: 100000 } };

  it('反斜杠路径归一后接受', () => {
    const r = validateRegression('src\\a.ts', entry('src/a.ts', 402, 804, 100000), grand);
    expect(r).toMatchObject({ ok: true, path: 'src/a.ts' });
  });

  it.each(['/abs/a.ts', '../a.ts', 'C:/a.ts'])('非法路径拒绝：%s', (p) => {
    expect(validateRegression(p, entry('src/a.ts', 402, 804, 100000), grand).ok).toBe(false);
  });

  it('未越界文件拒绝接受', () => {
    expect(validateRegression('src/a.ts', entry('src/a.ts', 10, 20, 30), grand).ok).toBe(false);
  });

  it('只接受严格高于基线的上涨', () => {
    expect(validateRegression('src/a.ts', entry('src/a.ts', 401, 804, 100000), grand).ok).toBe(false);
  });
});

describe('writeBaselineAtomic 原子写', () => {
  function tempDir() {
    return mkdtempSync(join(tmpdir(), 'arch-budget-atomic-'));
  }

  it('写入成功且不残留 tmp', () => {
    const dir = tempDir();
    try {
      const path = join(dir, 'baseline.json');
      writeFileSync(path, 'old');
      writeBaselineAtomic(path, 'new', 'old');
      expect(readFileSync(path, 'utf8')).toBe('new');
      expect(readdirSync(dir).filter((n) => n.includes('.tmp-'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('加载后被第三方改写 → 拒绝覆盖并保留第三方内容', () => {
    const dir = tempDir();
    try {
      const path = join(dir, 'baseline.json');
      writeFileSync(path, 'C');
      expect(() => writeBaselineAtomic(path, 'B', 'A')).toThrow(/拒绝覆盖|改写/);
      expect(readFileSync(path, 'utf8')).toBe('C');
      expect(readdirSync(dir).filter((n) => n.includes('.tmp-'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('注入占用类错误 → 重试后成功且无 tmp 残留', () => {
    const dir = tempDir();
    try {
      const path = join(dir, 'baseline.json');
      writeFileSync(path, 'old');
      let calls = 0;
      const rename = (from: string, to: string) => {
        calls += 1;
        if (calls === 1) {
          const err = new Error('busy') as Error & { code: string };
          err.code = 'EBUSY';
          throw err;
        }
        renameSync(from, to);
      };
      writeBaselineAtomic(path, 'new', 'old', rename as never, [0]);
      expect(readFileSync(path, 'utf8')).toBe('new');
      expect(calls).toBe(2);
      expect(readdirSync(dir).filter((n) => n.includes('.tmp-'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('注入持续占用类错误 → 有界抛出且无 tmp 残留', () => {
    const dir = tempDir();
    try {
      const path = join(dir, 'baseline.json');
      writeFileSync(path, 'old');
      let calls = 0;
      const rename = () => {
        calls += 1;
        const err = new Error('busy') as Error & { code: string };
        err.code = 'EPERM';
        throw err;
      };
      expect(() => writeBaselineAtomic(path, 'new', 'old', rename as never, [0, 0])).toThrow(/busy/);
      expect(calls).toBe(3); // 初次 + 2 次重试
      expect(readFileSync(path, 'utf8')).toBe('old');
      expect(readdirSync(dir).filter((n) => n.includes('.tmp-'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('清理失败不得掩盖原始 rename 错误（catch 兜底路径）', () => {
    const dir = tempDir();
    try {
      const path = join(dir, 'baseline.json');
      writeFileSync(path, 'old');
      const rename = () => {
        const err = new Error('busy') as Error & { code: string };
        err.code = 'EPERM';
        throw err;
      };
      const remove = () => {
        const err = new Error('cleanup') as Error & { code: string };
        err.code = 'EISDIR';
        throw err;
      };
      let caught: Error | null = null;
      try {
        writeBaselineAtomic(path, 'new', 'old', rename as never, [], remove as never);
      } catch (err) {
        caught = err as Error;
      }
      expect(caught?.message).toMatch(/busy/);
      expect(caught?.message).not.toMatch(/cleanup/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('renameWithRetry 占用类错误退避', () => {
  function busyError(code: string) {
    const err = new Error(`rename ${code}`) as Error & { code: string };
    err.code = code;
    return err;
  }

  it('占用类错误重试后成功', () => {
    let calls = 0;
    const rename = () => {
      calls += 1;
      if (calls < 3) throw busyError('EBUSY');
    };
    renameWithRetry('tmp', 'dst', rename, [0, 0, 0]);
    expect(calls).toBe(3);
  });

  it('非占用类错误立即抛出（不重试）', () => {
    let calls = 0;
    const rename = () => {
      calls += 1;
      throw busyError('ENOENT');
    };
    expect(() => renameWithRetry('tmp', 'dst', rename, [0, 0])).toThrow(/ENOENT/);
    expect(calls).toBe(1);
  });

  it('持续占用类错误有界抛出（不会死循环）', () => {
    let calls = 0;
    const rename = () => {
      calls += 1;
      throw busyError('EPERM');
    };
    expect(() => renameWithRetry('tmp', 'dst', rename, [0, 0])).toThrow(/EPERM/);
    expect(calls).toBe(3); // 初次 + 2 次重试
  });
});

describe('seedBaseline', () => {
  it('只收越界文件，每个路径一行 seed', () => {
    const seeded = seedBaseline({
      entries: [entry('src/big.ts', 401, 10, 100), entry('src/small.ts', 1, 1, 10)],
      reason: 'seed',
      date: '2026-10-21',
    });
    expect(Object.keys(seeded.grandfathered)).toEqual(['src/big.ts']);
    expect(seeded.history).toHaveLength(1);
    expect(seeded.history[0]).toMatchObject({ action: 'seed', date: '2026-10-21', reason: 'seed' });
  });

  it.each(['src/prototype/big.ts', 'src/__proto__/big.ts'])(
    '嵌套原型名段的合法路径可 seed 并 round-trip（写/读同口径）：%s',
    (path) => {
      const seeded = seedBaseline({
        entries: [entry(path, 401, 10, 100)],
        reason: 'seed',
        date: '2026-10-21',
      });
      expect(seeded.grandfathered[path]).toEqual({ branches: 401, statements: 10, bytes: 100 });
      const parsed = parseBaseline(serializeBaseline(seeded));
      expect(parsed.ok).toBe(true);
      expect(Object.getPrototypeOf(parsed.grandfathered)).toBeNull();
    },
  );

  it('非法扫描键 → 整次拒绝（不得写出加载器拒绝的基线）', () => {
    expect(() => seedBaseline({ entries: [entry('notsrc/big.ts', 401, 10, 100)], reason: 'seed' })).toThrow(
      /合法基线键/,
    );
  });
});

describe('assertUniquePaths', () => {
  it('重复扫描路径 → 抛错', () => {
    expect(() => assertUniquePaths([{ path: 'a.ts' }, { path: 'a.ts' }])).toThrow(/重复路径/);
  });
});

describe('扫描根完整性', () => {
  it('scanRoot：两个根各自计数（rootCounts）', () => {
    const root = makeRoot({ 'src/a.ts': 'const a = 1;', 'mobile/src/b.ts': 'const b = 1;' });
    try {
      const scan = scanRoot({ root });
      expect(scan.scanned).toBe(2);
      expect(Object.values(scan.rootCounts).sort()).toEqual([1, 1]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('loadScanOrThrow：任一扫描根为空必须拒绝（不得静默少扫半个应用）', () => {
    const root = makeRoot({ 'src/a.ts': 'const a = 1;' }, { emptyMobile: true });
    try {
      expect(() => loadScanOrThrow({ root })).toThrow(/未产出任何产品文件/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('scanRoot：.mts/.cts 纳入产品源码，.d.mts/.d.cts 计为声明文件且不进入 entries', () => {
    const root = makeRoot({
      'src/a.mts': 'const a = 1;',
      'src/b.cts': 'const b = 1;',
      'src/types.d.mts': 'declare const t: number;',
      'src/types.d.cts': 'declare const u: number;',
      'mobile/src/m.ts': 'const m = 1;',
    });
    try {
      const scan = scanRoot({ root });
      expect(scan.scanned).toBe(3);
      expect(scan.skipped.declarations).toBe(2);
      expect(scan.entries.map((e) => e.path)).toEqual(['mobile/src/m.ts', 'src/a.mts', 'src/b.cts']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('CLI report / usage 出口', () => {
  it('--report --json：reportOnly 载荷完整、functions 取真实值且 exit 0', () => {
    const root = makeRoot({
      'src/a.ts': 'if (a) {}\nconst f = (x) => x + 1;\n',
      'mobile/src/b.ts': 'const b = 1;',
    });
    const baseline = join(root, 'baseline.json');
    try {
      execFileSync(
        process.execPath,
        [GUARD, '--root', root, '--baseline', baseline, '--update-baseline', '--reason', 'test seed'],
        { encoding: 'utf8' },
      );
      const out = execFileSync(
        process.execPath,
        [GUARD, '--root', root, '--baseline', baseline, '--report', '--json'],
        { encoding: 'utf8' },
      );
      const payload = JSON.parse(out);
      expect(payload.reportOnly).toBe(true);
      expect(Array.isArray(payload.grandfatheredEntries)).toBe(true);
      expect(Array.isArray(payload.headroom)).toBe(true);
      // 精确值（不是 typeof）：把 functionsTotal 硬编码 0、或删掉 headroom 的 functions
      // 字段，本用例必须变红（契约 203）。
      expect(payload.functionsTotal).toBe(1);
      expect(payload.headroom[0]).toMatchObject({ path: 'src/a.ts', functions: 1 });
      expect(payload.headroom.find((h: any) => h.path === 'mobile/src/b.ts')?.functions).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('--accept-policy-change 不带 --update-baseline → exit 2', () => {
    const root = makeRoot({ 'src/a.ts': 'const a = 1;', 'mobile/src/b.ts': 'const b = 1;' });
    try {
      let status = 0;
      try {
        execFileSync(process.execPath, [GUARD, '--root', root, '--accept-policy-change'], {
          encoding: 'utf8',
          stdio: 'pipe',
        });
      } catch (err) {
        status = (err as { status?: number }).status ?? -1;
      }
      expect(status).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('--report 在有违规时仍 exit 0（REPORT ONLY）', () => {
    const root = makeRoot({ 'src/a.ts': 'if (a) {}'.repeat(401), 'mobile/src/b.ts': 'const b = 1;' });
    const baseline = join(root, 'baseline.json');
    try {
      execFileSync(
        process.execPath,
        [GUARD, '--root', root, '--baseline', baseline, '--update-baseline', '--reason', 'seed'],
        { encoding: 'utf8' },
      );
      writeFileSync(join(root, 'src', 'a.ts'), 'if (a) {}'.repeat(402));
      const out = execFileSync(
        process.execPath,
        [GUARD, '--root', root, '--baseline', baseline, '--report'],
        { encoding: 'utf8' },
      );
      expect(out).toContain('REPORT ONLY');
      expect(out).toContain('基线增长 1');
      // functions 只报告：余量榜每行必须带它（删掉该字段时本断言变红）。
      expect(out).toMatch(/functions \d+/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('裸 -- 被接受并忽略（-- --help 仍打印用法）', () => {
    const out = execFileSync(process.execPath, [GUARD, '--', '--help'], { encoding: 'utf8' });
    expect(out).toContain('用法');
  });
});

describe('arch-budget-guard 门禁自检', () => {
  // 自检内部约 60 次串行 spawnSync（每次加载 typescript），实测 ~21s；满载下会被
  // I/O 争用顶到 20-30s，全局 60s 存在假红风险。显式 180s，符合 ≥60s 口径。
  it('--selftest 通过', { timeout: 180_000 }, () => {
    const out = execFileSync(process.execPath, [GUARD, '--selftest'], { encoding: 'utf8' });
    expect(out).toContain('--selftest 通过');
    // 计数下限：删掉一整节自检（如原型键/日期/重试）会掉到 242 以下。
    const match = out.match(/通过：(\d+) 项/);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeGreaterThanOrEqual(242);
  });
});

/**
 * 接线不变量（契约 344「声明只有一份」/ 契约 205「新增门禁必须接进 npm run typecheck 链路」）。
 * 这里是**硬断言**，不是「出现即正确」：删掉 package.json / run-gates 里任一处接线，
 * 本组用例必须变红（契约 203）。
 */
describe('接线不变量', () => {
  const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'));
  const typecheckWeb: string = pkg.scripts['typecheck:web'] ?? '';
  const guards = readFileSync(join(PKG_ROOT, 'scripts', 'run-gates.mjs'), 'utf8');
  const GUARD_CMD = 'node scripts/arch-budget-guard.mjs';

  it('typecheck:web 必须执行本守卫，且位于 ui-guard 之后、agents-md 之前', () => {
    const arch = typecheckWeb.indexOf(GUARD_CMD);
    const ui = typecheckWeb.indexOf('node scripts/ui-guard.mjs');
    const agents = typecheckWeb.indexOf('node scripts/agents-md.mjs check');
    expect(ui).toBeGreaterThanOrEqual(0);
    expect(arch).toBeGreaterThanOrEqual(0);
    expect(agents).toBeGreaterThanOrEqual(0);
    expect(ui).toBeLessThan(arch);
    expect(arch).toBeLessThan(agents);
    // 精确到「该段就是 check 调用」：追加 --report / --selftest 会把门禁静默降级
    // （--report 对违规也 exit 0），仅断言子串与顺序拦不住。
    const segment = typecheckWeb
      .split('&&')
      .map((s: string) => s.trim())
      .find((s: string) => s.includes('arch-budget-guard.mjs'));
    expect(segment).toBe(GUARD_CMD);
    // 重复接线（跑两次）也会让计数变成 2；这里一并拦。
    expect(typecheckWeb.match(/node scripts\/arch-budget-guard\.mjs/g)).toHaveLength(1);
  });

  it('package.json 必须声明精确的 arch:report（只读清单）', () => {
    expect(pkg.scripts['arch:report']).toBe(`${GUARD_CMD} --report`);
  });

  it('run-gates 必须声明 arch-budget:selftest（硬门禁、参数精确）', () => {
    expect(guards).toContain("'arch-budget:selftest': {");
    expect(guards).toContain("args: ['scripts/arch-budget-guard.mjs', '--selftest']");
    const archIdx = guards.indexOf("'arch-budget:selftest'");
    const airIdx = guards.indexOf("'airspace:selftest'");
    expect(archIdx).toBeGreaterThanOrEqual(0);
    expect(airIdx).toBeGreaterThan(archIdx);
    const block = guards.slice(archIdx, airIdx);
    expect(block).not.toContain('allowFailure');
    expect(block).not.toContain('needs');
    expect(guards.match(/'arch-budget:selftest': \{/g)).toHaveLength(1);
    // label 少报会误导维护者以为该链没跑本门禁。
    const typecheckBlock = guards.slice(guards.indexOf("'typecheck:web': {"), guards.indexOf("'typecheck:mobile': {"));
    expect(typecheckBlock).toContain('arch-budget');
  });

  it('arch-budget:selftest 必须在 ci-static 聚合内', () => {
    const ciStatic = guards.slice(guards.indexOf("'ci-static': ["), guards.indexOf("'ci-behavior':"));
    expect(ciStatic).toContain("'arch-budget:selftest'");
  });
});
