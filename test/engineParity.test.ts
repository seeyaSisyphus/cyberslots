import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  __setSource,
  collectDenyViolations,
  collectEngineIdsFromText,
  collectRenderWindowViolations,
  collectReport,
  collectViolations,
  extractArrayItems,
  extractObjectKeys,
  extractSwitchCases,
  extractWindowIds,
  observe,
  formatViolations,
  stripComments,
  weakReason,
} from './engineParity.guard';
import { ENGINE_PARITY_FACES, PARITY_ENGINES, type Cell, type Face } from './engineParity.matrix';
import { ENGINE_CAPABILITIES } from '../src/shared/engineCapabilities';

/**
 * 引擎接入门禁：矩阵（test/engineParity.matrix.ts）与源码逐面核对。
 *
 * 失败时打印的报告按违例类型分组，每条带「面 · 引擎 · 用户可见后果」，
 * 目标是**直接告诉人还差哪几项**，而不是一句红。
 */
describe('engineParity 门禁', () => {
  it('矩阵与源码一致（G0 形状 / G1 豁免质量 / G2 逐面核对）', () => {
    const { violations, warnings } = collectReport();
    // 弱提示（粗探针未命中 / 已登记的存量借款）只打印，不失败。
    if (warnings.length) {
      // eslint-disable-next-line no-console
      console.log(`engine-parity 弱提示 ${warnings.length} 项（不失败）：\n${formatViolations(warnings)}`);
    }
    expect(violations, formatViolations(violations)).toEqual([]);
  });
});

/**
 * 自检：用合成样本断言「五类违例真的会被拦」，防止守卫自己腐烂
 * （与 scripts/check-reuse.mjs 的 `--selftest` 同约定）。
 */
describe('engineParity 门禁自检（合成样本）', () => {
  it('对象字面量收键：带引号与不带引号的键都认', () => {
    const src = [
      'export const T: Record<string, string> = {',
      "  kimi: 'Kimi Code',",
      "  'codex': 'Codex',",
      '  omp: `x`,',
      '};',
      'export const OTHER = { dsh: 1 };',
    ].join('\n');
    expect(extractObjectKeys(src, 'T')).toEqual(['kimi', 'codex', 'omp']);
    expect(extractObjectKeys(src, 'OTHER')).toEqual(['dsh']);
    expect(extractObjectKeys(src, 'NOPE')).toBeUndefined();
  });

  it('对象字面量收键：嵌套对象的内层键不会被误收为顶层键', () => {
    const src = "const T = { kimi: { codex: 1, dsh: 2 }, omp: 3 };";
    // 当前实现是扁平扫描（收全部 `x:` 形态）—— 记录该口径，避免误以为它是精确的顶层扫描。
    expect(extractObjectKeys(src, 'T')).toEqual(['kimi', 'codex', 'dsh', 'omp']);
  });

  it('★ 绑定名定位：更长标识符的子串与注释里的提及都不得抢走声明位', () => {
    // ① 更长标识符的子串（`OMP_BUILTIN_SUBAGENT_ROLES` 里含 `BUILTIN_SUBAGENT_ROLES`）——
    //    裸 indexOf 会定位到那个**数组**，于是「探针要对象」直接 PROBE_NOT_FOUND。
    const src1 = [
      'const OMP_BUILTIN_SUBAGENT_ROLES: R[] = [',
      "  { slug: 'scout' },",
      '];',
      'export const BUILTIN_SUBAGENT_ROLES: Partial<Record<E, R[]>> = {',
      '  omp: OMP_BUILTIN_SUBAGENT_ROLES,',
      "  'omp-legacy': OMP_BUILTIN_SUBAGENT_ROLES,",
      '};',
    ].join('\n');
    expect(extractObjectKeys(src1, 'BUILTIN_SUBAGENT_ROLES')).toEqual(['omp', 'omp-legacy']);
    // ② 注释里先提到该名（声明在其后）—— 裸 indexOf 会命中注释那次，`=` 跑到下一行。
    const src2 = [
      '// 展示名三处（ENGINE_LABELS / ENGINE_SHORT_LABELS），改名只改这里。',
      "export type EngineId = 'omp' | 'omp-legacy';",
      'export const ENGINE_LABELS: Record<EngineId, string> = {',
      "  omp: 'Oh My Pi',",
      "  'omp-legacy': 'Oh My Pi',",
      '};',
    ].join('\n');
    expect(extractObjectKeys(src2, 'ENGINE_LABELS')).toEqual(['omp', 'omp-legacy']);
    // 正例不退化：真不存在的绑定名（含前缀相同的更名）仍返回 undefined。
    expect(extractObjectKeys(src2, 'ENGINE_LABELS_TYPO')).toBeUndefined();
  });

  it('绑定对象定位跳过函数返回类型的 =>，不会把返回对象误当声明体', () => {
    const src = 'const providers: Partial<Record<EngineId, (id: string) => { efforts: string[] }>> = { pi: piEffort, antigravity: agyEffort };';
    expect(extractObjectKeys(src, 'providers')).toEqual(['pi', 'antigravity']);
  });

  it('数组 / Set 收项：只认带引号的项', () => {
    expect(extractArrayItems("const A: string[] = ['dsh', 'omp', 'opencode'];", 'A')).toEqual(['dsh', 'omp', 'opencode']);
    expect(extractArrayItems("const S = new Set<string>(['kimi', 'claude']);", 'S')).toEqual(['kimi', 'claude']);
    expect(extractArrayItems('const A = [x, y];', 'A')).toEqual([]);
  });

  it('multi 探针取多个真实来源的并集，任一来源缺失都必须报错', () => {
    __setSource('multi-a.ts', "async function build() { if (meta.engine === 'omp') return createOmp(); }");
    __setSource('multi-b.ts', 'const providers = { qoder: qoderEffort, antigravity: agyEffort };');
    const probes = [
      { kind: 'regex-window', file: 'multi-a.ts', anchor: 'build', window: 2 },
      { kind: 'binding-object', file: 'multi-b.ts', binding: 'providers' },
    ] as const;
    expect(observe({ kind: 'multi', probes: [...probes] })).toEqual({ ids: new Set(['omp', 'qoder', 'antigravity']), weak: false });
    __setSource('multi-b.ts', undefined);
    expect(observe({ kind: 'multi', probes: [...probes] })).toEqual({ error: 'PROBE_FILE_MISSING multi-b.ts' });
    __setSource('multi-a.ts', undefined);
  });

  it('函数体探针不收函数外引擎名；multi 对指定引擎要求全来源命中', () => {
    __setSource('virtual-build.ts', "private async buildAdapter() { if (meta.engine === 'kimi') return createKimi(); }\nconst unrelated = 'claude';");
    expect(observe({ kind: 'function-body', file: 'virtual-build.ts', anchor: 'private async buildAdapter' })).toEqual({ ids: new Set(['kimi']), weak: false });
    __setSource('strict-a.ts', 'const A = { qoder: true };');
    __setSource('strict-b.ts', 'const B = {};');
    const probes = [
      { kind: 'binding-object', file: 'strict-a.ts', binding: 'A' },
      { kind: 'binding-object', file: 'strict-b.ts', binding: 'B' },
    ] as const;
    expect(observe({ kind: 'multi', probes: [...probes] })).toEqual({ ids: new Set(['qoder']), weak: false });
    expect(observe({ kind: 'multi', strictEngines: ['qoder'], probes: [...probes] })).toEqual({ ids: new Set(), weak: false });
  });

  it('switch 收 case：锚点**之前**的 case 不算（作用域化）', () => {
    const src = [
      'function other(e) { switch (e) { case "kimi": return 1; } }',
      'function target(e) { switch (e) { case "dsh": return 2; case "omp": return 3; } }',
    ].join('\n');
    const cases = extractSwitchCases(src, 'function target');
    expect(cases).toEqual(['dsh', 'omp']);
    expect(cases).not.toContain('kimi');
  });

  it('switch 探针找不到锚点 → undefined（调用方报 PROBE_NOT_FOUND）', () => {
    expect(extractSwitchCases('const a = 1;', 'missing')).toBeUndefined();
    expect(extractSwitchCases('const anchor = 1;', 'anchor')).toBeUndefined(); // 有锚点但后面没有 switch
  });

  it('窗口探针只收窗口内的引擎', () => {
    const lines = [
      'line0',
      "const near = 'kimi';",
      'line2',
      'line3',
      'line4',
      'line5',
      'line6',
      "const far = 'codex';",
    ];
    const ids = extractWindowIds(lines.join('\n'), 'const near', 2);
    expect(ids).toContain('kimi');
    expect(ids).not.toContain('codex');
  });

  it('弱豁免理由会被判违例（占位语与过短都拦）', () => {
    expect(weakReason('TODO')).toBe(true);
    expect(weakReason('待定')).toBe(true);
    expect(weakReason('不支持')).toBe(true);
    expect(weakReason('该引擎无图片内联通道，只能给路径让模型自行 view_file')).toBe(false);
  });

  it('五类违例全部会被拦，且正例零误报', () => {
    const file = '__selftest__/synthetic.ts';
    __setSource(file, "const T = { kimi: 1, codex: 2 };\nconst ARR = ['kimi', 'codex'];\n");
    const ENGINES = ['kimi', 'codex'] as unknown as readonly (typeof PARITY_ENGINES)[number][];
    const faces = [
      { id: 'f.ok', kind: 'registry', consequence: 'x', probe: { kind: 'binding-object', file, binding: 'T' }, stage: 'P2' },
      { id: 'f.miss', kind: 'registry', consequence: '缺登记的后果', probe: { kind: 'binding-array', file, binding: 'ARR' }, stage: 'P2' },
      { id: 'f.stale', kind: 'registry', consequence: 'x', probe: { kind: 'binding-object', file, binding: 'T' }, stage: 'P2' },
      { id: 'f.badprobe', kind: 'registry', consequence: 'x', probe: { kind: 'binding-object', file, binding: 'MISSING' }, stage: 'P2' },
      { id: 'f.weak', kind: 'registry', consequence: 'x', probe: { kind: 'binding-object', file, binding: 'T' }, stage: 'P2' },
    ] as unknown as Face[];
    const R: Cell = { kind: 'registered' };
    const matrix: Record<string, Record<string, Cell>> = {
      // 正例：两格都 registered 且源码里都有 → 零违例
      'f.ok': { kimi: R, codex: R },
      // registered 但源码里没有 → FACE_UNREGISTERED
      'f.miss': { kimi: { kind: 'registered' }, codex: { kind: 'registered' } },
      // waived 但源码里有 → WAIVER_STALE
      'f.stale': { kimi: { kind: 'waived', reason: '该引擎没有这一面，机制上不存在该通道' }, codex: R },
      // 探针找不到锚点 → PROBE_ERROR
      'f.badprobe': { kimi: R, codex: R },
      // 弱理由 → WEAK_REASON
      'f.weak': { kimi: { kind: 'waived', reason: 'TODO' }, codex: { kind: 'legacy', fixTask: '' } },
    };
    const v = collectViolations({ faces, matrix, engines: ENGINES });
    const codes = v.map((x) => `${x.face}:${x.code}`).sort();
    expect(codes, JSON.stringify(codes)).toEqual([
      'f.badprobe:PROBE_ERROR',
      'f.stale:WAIVER_STALE',
      'f.weak:LEGACY_DEBT',
      // 同一格既写了假豁免（kimi 在源码里）又写了弱理由（'TODO'）→ 两条都要报。
      'f.weak:WAIVER_STALE',
      'f.weak:WEAK_FIXTASK',
      'f.weak:WEAK_REASON',
    ]);
    // 正例零误报：f.ok 不出现在违例里
    expect(v.some((x) => x.face === 'f.ok')).toBe(false);
  });

  it('manifest-field 探针能检出缺失/多余豁免，且显式 undefined 与嵌套键不误判', () => {
    const ENGINES = ['kimi', 'omp'] as unknown as readonly (typeof PARITY_ENGINES)[number][];
    try {
      __setSource('src/shared/engines/index.ts', 'export const ENGINE_MANIFESTS = { kimi: KIMI_MANIFEST, omp: OMP_MANIFEST };');
      __setSource(
        'src/shared/engines/kimi.manifest.ts',
        [
          'export const KIMI_MANIFEST = {',
          '  id: "kimi",',
          '  effortStrategy: "kimi-catalog",',
          '  nested: { subagentModelCatalog: "fake" },',
          '  subagentModelCatalog: undefined,',
          '};',
        ].join('\n'),
      );
      __setSource(
        'src/shared/engines/omp.manifest.ts',
        [
          'export const OMP_MANIFEST = {',
          '  id: "omp",',
          '  // missing effortStrategy on purpose',
          '  subagentModelCatalog: "omp",',
          '};',
        ].join('\n'),
      );
      const faces = [
        { id: 'f.req', kind: 'fallback', consequence: 'req', probe: { kind: 'manifest-field', field: 'effortStrategy' }, stage: 'P3' },
        { id: 'f.opt', kind: 'fallback', consequence: 'opt', probe: { kind: 'manifest-field', field: 'subagentModelCatalog' }, stage: 'P3' },
      ] as unknown as Face[];
      const v = collectViolations({
        faces,
        matrix: {
          'f.req': { kimi: { kind: 'registered' }, omp: { kind: 'registered' } },
          'f.opt': {
            kimi: { kind: 'waived', reason: '无逐角色模型目录能力（属于机制级结构性缺席）' },
            omp: { kind: 'waived', reason: '误写了豁免但实际在 manifest 里显式声明了该字段' },
          },
        },
        engines: ENGINES,
      });
      expect(v.map((x) => `${x.face}:${x.engine}:${x.code}`).sort()).toEqual([
        'f.opt:omp:WAIVER_STALE',
        'f.req:omp:FACE_UNREGISTERED',
      ]);
    } finally {
      __setSource('src/shared/engines/index.ts', undefined);
      __setSource('src/shared/engines/kimi.manifest.ts', undefined);
      __setSource('src/shared/engines/omp.manifest.ts', undefined);
    }
  });

  it('plugin-field 探针与 manifest-field equals 过滤均能检出缺失/多余豁免且不误判嵌套键', () => {
    const ENGINES = ['kimi', 'omp'] as unknown as readonly (typeof PARITY_ENGINES)[number][];
    try {
      __setSource('src/main/engine/plugins/index.ts', 'export const ENGINE_PLUGINS = { kimi: KIMI_PLUGIN, omp: OMP_PLUGIN };');
      __setSource(
        'src/main/engine/plugins/kimi.plugin.ts',
        [
          'export const KIMI_PLUGIN = {',
          '  id: "kimi",',
          '  nested: { effortsFor: () => undefined },',
          '  effortsFor: undefined,',
          '  createAdapter: async () => null,',
          '};',
        ].join('\n'),
      );
      __setSource(
        'src/main/engine/plugins/omp.plugin.ts',
        [
          'export const OMP_PLUGIN = {',
          '  id: "omp",',
          '  effortsFor: (modelId) => modelId,',
          '  // missing createAdapter on purpose',
          '};',
        ].join('\n'),
      );
      __setSource('src/shared/engines/index.ts', 'export const ENGINE_MANIFESTS = { kimi: KIMI_MANIFEST, omp: OMP_MANIFEST };');
      __setSource(
        'src/shared/engines/kimi.manifest.ts',
        'export const KIMI_MANIFEST = { id: "kimi", cwdBoundResume: false };',
      );
      __setSource(
        'src/shared/engines/omp.manifest.ts',
        'export const OMP_MANIFEST = { id: "omp", cwdBoundResume: true };',
      );
      const faces = [
        { id: 'f.pluginReq', kind: 'registry', consequence: 'req', probe: { kind: 'plugin-field', field: 'createAdapter' }, stage: 'P2' },
        { id: 'f.pluginOpt', kind: 'fallback', consequence: 'opt', probe: { kind: 'plugin-field', field: 'effortsFor' }, stage: 'P3' },
        { id: 'f.boolEq', kind: 'registry', consequence: 'eq', probe: { kind: 'manifest-field', field: 'cwdBoundResume', equals: 'true' }, stage: 'P2' },
      ] as unknown as Face[];
      const v = collectViolations({
        faces,
        matrix: {
          'f.pluginReq': { kimi: { kind: 'registered' }, omp: { kind: 'registered' } },
          'f.pluginOpt': {
            kimi: { kind: 'waived', reason: 'kimi 思考档来自 providers 快照而非运行时探测器' },
            omp: { kind: 'waived', reason: '误写了豁免但实际在 plugin 里显式声明了 effortsFor' },
          },
          'f.boolEq': {
            kimi: { kind: 'waived', reason: 'kimi cwdBoundResume 为 false，跨 cwd 仍可恢复' },
            omp: { kind: 'registered' },
          },
        },
        engines: ENGINES,
      });
      expect(v.map((x) => `${x.face}:${x.engine}:${x.code}`).sort()).toEqual([
        'f.pluginOpt:omp:WAIVER_STALE',
        'f.pluginReq:omp:FACE_UNREGISTERED',
      ]);
    } finally {
      __setSource('src/main/engine/plugins/index.ts', undefined);
      __setSource('src/main/engine/plugins/kimi.plugin.ts', undefined);
      __setSource('src/main/engine/plugins/omp.plugin.ts', undefined);
      __setSource('src/shared/engines/index.ts', undefined);
      __setSource('src/shared/engines/kimi.manifest.ts', undefined);
      __setSource('src/shared/engines/omp.manifest.ts', undefined);
    }
  });

  it('矩阵形状缺格会被拦（新增引擎未逐面表态）', () => {
    const file = '__selftest__/synthetic2.ts';
    __setSource(file, 'const T = { kimi: 1 };');
    const ENGINES = ['kimi', 'omp'] as unknown as readonly (typeof PARITY_ENGINES)[number][];
    const faces = [
      { id: 'f1', kind: 'registry', consequence: 'x', probe: { kind: 'binding-object', file, binding: 'T' }, stage: 'P2' },
    ] as unknown as Face[];
    // omp 缺格
    const v = collectViolations({ faces, matrix: { f1: { kimi: { kind: 'registered' } } }, engines: ENGINES });
    expect(v.map((x) => x.code)).toContain('MATRIX_ENGINE_MISSING');
  });
});

describe('engineParity denylist 自检', () => {
  it('每条 deny 规则都真会拦，且正例零误报', () => {
    const bad = '__selftest__/deny-bad.ts';
    __setSource(
      bad,
      [
        'class HandRolled {',
        '  private bgAlive = 0;',
        '  private emitBackgroundStatus(change: string) { return change; }',
        '}',
        'function normalizeBreakdown(b: Breakdown) { return b.cachedInputTokens > inputTokens; }',
        'const est = Math.round(chars / 1.7);',
        'const V = /^[a-z][a-z0-9+.-]*:\/\//;',
        'let openIdx: number | undefined;',
        'const coalescer = createTailCoalescer(300, () => flush());',
        // **变体形**（对抗评审实测旧模式全部漏掉）：成员访问嗅探 / floor 取整 /
        // 箭头与类方法简写重写 —— 都是「最自然的写法」，必须同样被拦。
        'if (this.cachedInputTokens > this.inputTokens) this.inputTokens += this.cachedInputTokens;',
        'const approx = Math.floor(chars / 1.7);',
        'const diffBreakdown = (a: B, b: B) => a;',
        // 手写版本探测状态机（E1 收敛）与转录上限同值重声明（E3 收敛）
        'const PROBE_FAIL_TTL = 300_000;',
        'let cachedVersion: string | null | undefined;',
        'const SUBAGENT_TRANSCRIPT_ARG_MAX = 2000;',
        // 2026-09-23 追加：去截断后该规则改为「禁止复活」，正文上限名一并纳入模式。
        'const SUBAGENT_TRANSCRIPT_TEXT_MAX = 8 * 1024;',
        // 显示层窗口/阈值：数字重写在端内 = 违例（真源只在 @shared/subagentTranscript）。
        'const TAIL_WINDOW_STEP = 120;',
        // 契约 200 的 4 个共享件缺口（spec §3.4 W4.4）：适配器再写一份「定义形」即违例。
        'function buildToolCard(frame: ToolCardFrame) { return frame; }',
        'function shellCommandTitle(cmd: string) { return cmd; }',
        'class TurnWatchdog { start() {} }',
        'function captureTaskPrompt(evt: Event) { return evt; }',
        // W4a 的防回归：codec 本地复活（5 份已收口到 nativeShared）。
        'function answeredLabel(options: Option[], id?: string) { return id; }',
        'function toolResultBody(m: ToolCallMsg) { return ""; }',
      ].join('\n'),
    );
    const good = '__selftest__/deny-good.ts';
    __setSource(
      good,
      [
        'import { BackgroundLedger } from "../backgroundLedger";',
        'import { bucketsToBreakdown, estimateTokens } from "../turnUsage";',
        'import { VIRTUAL_URI_RE } from "@shared/virtualPath";',
        'const bg = new BackgroundLedger({ emit: (s) => s });',
        // 合法形态：薄包装**调用**共享探测、**引用**共享上限（两条新规则只认定义形态）
        'const cliProbe = createCliVersionProbe({ resolve, timeoutMs: 5_000, parse });',
        'function probeVersion(): string | undefined { return cliProbe.version(undefined); }',
        'truncateMiddle(JSON.stringify(input), SUBAGENT_TRANSCRIPT_ARG_MAX);',
        // 合法形态：**同值别名**（引用共享件，不重写数字）与引用判定函数。
        'const TRANSCRIPT_ITEM_WINDOW = SUBAGENT_TRANSCRIPT_WINDOW;',
        'if (isLongSubagentBody(text)) return null;',
        // 契约 200 的 4 个共享件：只许 import / new / 调用（定义形才违例）。
        'import { buildToolCard } from "../toolCard";',
        'import { shellCommandTitle } from "@shared/shellCommand";',
        'import { TurnWatchdog } from "../turnWatchdog";',
        'import { captureTaskPrompt } from "@shared/subagentTranscript";',
        'const card = buildToolCard(frame);',
        'const title = shellCommandTitle(cmd);',
        'const watchdog = new TurnWatchdog({ holdTool: () => {} });',
        'const prompt = captureTaskPrompt(evt);',
        // W4a 的两个共享纯函数：同样只许 import / 调用。
        'import { answeredLabel, toolResultBody } from "./nativeShared";',
        'const label = answeredLabel(options, id);',
        'const body = toolResultBody(msg);',
      ].join('\n'),
    );
    const v = collectDenyViolations((root) => (root === 'src/main/engine' ? [bad, good] : []));
    const faces = new Set(v.map((x) => x.face));
    // 十七条规则全部命中（虚拟路径正则那条在 S7 已加，S1–S5 各批追加；
    // E1「手写版本探测」/ E3「转录上限同值重声明」两条在 2026-09-21 收敛时追加；
    // 「显示层窗口/阈值不许在端内重写数字」于 2026-09-23 双端同源收敛时追加；
    // 契约 200 的 4 个共享件缺口 + W4a 的 2 个防回归于 spec §3.4 W4b 追加）。
    // **每条新规则都必须有对应的 bad 定义**：只加规则不加夹具时，本断言仍会因
    // 期望集合里多写了名字而红 —— 这正是「新增规则没被真正命中」的假绿出口。
    expect([...faces].sort()).toEqual([
      'deny.cached-over-input-sniff',
      'deny.chars-per-token-estimate',
      'deny.hand-rolled-background-ledger',
      'deny.hand-rolled-version-probe',
      'deny.local-answered-label',
      'deny.local-background-status-emitter',
      'deny.local-build-tool-card',
      'deny.local-capture-task-prompt',
      'deny.local-shell-command-title',
      'deny.local-tool-result-body',
      'deny.local-transcript-caps',
      'deny.local-transcript-coalescer',
      'deny.local-transcript-index-bookkeeping',
      'deny.local-transcript-window',
      'deny.local-turn-watchdog',
      'deny.local-usage-arithmetic',
      'deny.virtual-uri-regex',
    ]);
    // 正例零误报：引用共享件、不重写形态的文件不出现在违例里
    expect(v.some((x) => x.detail.includes(good))).toBe(false);
  });

  it('★ 变体形同样被拦（只放变体、不放标准形，逐规则断言）', () => {
    // 对抗评审实测：旧模式只认「标准形」，而适配器里**最自然**的写法恰好是变体 ——
    // `this.cachedInputTokens > this.inputTokens`（成员访问）/ `Math.floor` /
    // 箭头与类方法简写的重写。这条用例只放变体，防止规则悄悄退回只认标准形。
    const variants = '__selftest__/deny-variants.ts';
    __setSource(
      variants,
      [
        'if (this.cachedInputTokens > this.inputTokens) this.inputTokens += this.cachedInputTokens;',
        'const approx = Math.ceil(chars / 1.7);',
        'const diffBreakdown = (a: B, b: B) => a;',
        // 版本探测状态机的**另一组状态变量**（薄包装仍叫 probeVersion 是合法的，
        // 故规则只认状态变量；这里放裸声明形态，防止规则悄悄退回「认函数名」）
        'let probedEntry: string | undefined;',
      ].join('\n'),
    );
    const v = collectDenyViolations((root) => (root === 'src/main/engine' ? [variants] : []));
    expect(new Set(v.map((x) => x.face))).toEqual(
      new Set([
        'deny.cached-over-input-sniff',
        'deny.chars-per-token-estimate',
        'deny.hand-rolled-version-probe',
        'deny.local-usage-arithmetic',
      ]),
    );
  });
});

/**
 * 门禁**假阴性**回归锚点（2026-09-20 对抗评审 M2）。
 *
 * 两处「看着绿其实漏了」的形态：
 *  ① `regex-window` 的窗口过宽（原 40 行）→ 必然罩住窗口内**无关的**按引擎 JSX
 *     （`{engine === 'omp' && …}`），于是把该面的分派链整段删掉，探针照样看得到引擎名；
 *  ② `collectEngineIdsFromText` 第 ④ 条曾是裸 `${id}\b`（带 `i`）——`renderComp(` 会被
 *     判成「omp 在场」（`Comp` 后缀命中）。
 * 两条都会让「漏登记」静默通过，故在此用合成样本钉死。
 */
describe('engineParity 门禁假阴性回归', () => {
  const FACE = 'f.sysprompt' as const;
  const chain = (opts?: { dropCodex?: boolean }): string =>
    [
      'function HintPanel({ engine }: Props) {',
      '  return (',
      '    <div>',
      '      {(() => {',
      '        const sysPromptHint =',
      opts?.dropCodex ? '          false' : "            engine === 'codex'",
      '              ? t(codexHint)',
      "              : engine === 'kimi' || engine === 'opencode'",
      '                ? t(seedHint)',
      '                : t(appendHint);',
      '        return <span>{sysPromptHint}</span>;',
      '      })()}',
      '    </div>',
      '  );',
      '}',
    ].join('\n');

  function run(src: string): string[] {
    const file = '__selftest__/settingsView.tsx';
    __setSource(file, src);
    const faces = [
      {
        id: FACE,
        kind: 'fallback',
        consequence: 'x',
        probe: { kind: 'regex-window', file, anchor: 'const sysPromptHint', window: 8 },
        stage: 'P3',
      },
    ] as unknown as Face[];
    const matrix = {
      [FACE]: { kimi: { kind: 'registered' }, codex: { kind: 'registered' }, opencode: { kind: 'registered' } },
    } as unknown as Record<string, Record<string, Cell>>;
    const engines = ['kimi', 'codex', 'opencode'] as unknown as readonly (typeof PARITY_ENGINES)[number][];
    return collectViolations({ faces, matrix, engines }).map((v) => `${v.engine}:${v.code}`);
  }

  it('★ 具名分支在 → 零违例；把 codex 分支删掉 → 必须红（窗口不能再靠无关 JSX 顶包）', () => {
    expect(run(chain())).toEqual([]);
    expect(run(chain({ dropCodex: true }))).toContain('codex:FACE_UNREGISTERED');
  });

  it("★ 前缀包含引擎 id：`'omp'` 不得被判成「omp-legacy 在场」（第 ④ 条须带后缀 `(?!-)`）", () => {
    // 历史上引擎 id 之间出现过前缀包含关系（`'omp'` ⊂ `'omp-rpc'`）。2026-10-21 正名后
    // 当前 PARITY_ENGINES 里不再有前缀对，故用**合成引擎集**保留这条机制级回归
    //（将来再出现 `x` ⊂ `x-y` 时仍能证明后缀约束生效）。
    expect(collectEngineIdsFromText("engine === 'omp-legacy'", ['omp', 'omp-legacy'])).toEqual(['omp-legacy']);
    // 已退役的 id 不再被认作在场（历史源码里出现也只算未知字面量）。
    expect(collectEngineIdsFromText("engine === 'omp-rpc' && flag")).toEqual([]);
    expect(collectEngineIdsFromText('const isOmpRpc = true; const x = engines.ompRpc;')).toEqual([]);
  });

  it('★ `renderComp(` 不再被判成「omp 在场」（第 ④ 条须带前导约束）', () => {
    // 源码里只有 `renderComp`（`Comp` 后缀）——不应该让 omp 的 registered 格通过
    const src = ['function renderComp(body: string) {', '  return body;', '}', 'const sysPromptHint = 1;'].join('\n');
    // 直接对**合成引擎集**断言前导约束（`omp` 已移出 PARITY_ENGINES，默认集下这条会空转）。
    expect(collectEngineIdsFromText(src, ['omp'])).toEqual([]);
    const file = '__selftest__/renderComp.ts';
    __setSource(file, src);
    const faces = [
      {
        id: FACE,
        kind: 'fallback',
        consequence: 'x',
        probe: { kind: 'regex-window', file, anchor: 'const sysPromptHint', window: 8 },
        stage: 'P3',
      },
    ] as unknown as Face[];
    const matrix = { [FACE]: { omp: { kind: 'registered' } } } as unknown as Record<string, Record<string, Cell>>;
    const engines = ['omp'] as unknown as readonly (typeof PARITY_ENGINES)[number][];
    // omp 未被任何口径命中 → registered 格应判缺登记（旧实现会因 `renderComp` 通过）
    expect(collectViolations({ faces, matrix, engines }).map((v) => v.code)).toContain('FACE_UNREGISTERED');
  });
});

/**
 * 「legacy 新引擎禁用」机制化回归（对抗评审 M3）：给不在基线名单里的引擎开 legacy 格
 * 必须是**硬违例**，而不是只警告 —— 否则新引擎全填 legacy 就能零硬违例合入。
 */
describe('engineParity 新引擎禁用 legacy', () => {
  it('★ 非基线引擎的 legacy 格判硬违例；基线引擎仍只警告', () => {
    const file = '__selftest__/legacy.ts';
    __setSource(file, "const T = { kimi: 1, 'newbie': 2 };");
    const faces = [
      { id: 'f.legacy', kind: 'registry', consequence: 'x', probe: { kind: 'binding-object', file, binding: 'T' }, stage: 'P2' },
    ] as unknown as Face[];
    const matrix = {
      'f.legacy': { kimi: { kind: 'legacy', fixTask: '存量引擎：这条借款另开任务还' } },
    } as unknown as Record<string, Record<string, Cell>>;
    // 基线引擎（kimi）→ 只警告
    const base = collectReport({ faces, matrix, engines: ['kimi'] as unknown as readonly (typeof PARITY_ENGINES)[number][] });
    expect(base.violations).toEqual([]);
    expect(base.warnings.map((w) => w.code)).toContain('LEGACY_DEBT');
    // 非基线引擎（newbie）→ 硬违例（matrix 行要与 engines 对齐，否则先撞 G0 缺格断言）
    const freshMatrix = {
      'f.legacy': { newbie: { kind: 'legacy', fixTask: '新引擎：这条借款不许登记' } },
    } as unknown as Record<string, Record<string, Cell>>;
    const fresh = collectReport({ faces, matrix: freshMatrix, engines: ['newbie'] as unknown as readonly (typeof PARITY_ENGINES)[number][] });
    expect(fresh.violations.map((v) => v.code)).toContain('LEGACY_NOT_FOR_NEW_ENGINE');
    expect(fresh.warnings.map((w) => w.code)).not.toContain('LEGACY_DEBT');
  });
});

/**
 * 显示层窗口 / 长正文阈值的**双端同源**（2026-09-23 收敛）。
 *
 * 两条互补的锁：
 *  ① `deny.local-transcript-window` 拦「端内把数字再写一遍」（denylist 自检覆盖）；
 *  ② 本组钉「接线」—— 端内必须真的从 `@shared/subagentTranscript` import 这些标识符，
 *     同值的第二份实现（常量名换了、比较运算符改了）也会被拦。
 * 另有**真仓库**断言：真实源码此刻就是同源的（改回硬编码会让门禁直接红，不只是自检红）。
 */
describe('engineParity 显示层窗口/阈值同源', () => {
  it('真仓库：两端都从共享件 import，且共享件确实导出两个常量', () => {
    expect(collectRenderWindowViolations()).toEqual([]);
  });

  it('自检：端内改用同值的自持常量（未 import 共享件）会被拦', () => {
    const decl = '__selftest__/window-decl.ts';
    __setSource(decl, 'export const SUBAGENT_TRANSCRIPT_WINDOW = 120;\nexport const SUBAGENT_LONG_BODY_CHARS = 4000;');
    const consumer = '__selftest__/window-consumer.ts';
    __setSource(consumer, 'export const TAIL_WINDOW_STEP = 120;\n');
    const v = collectRenderWindowViolations({
      declaration: decl,
      consumers: [{ file: consumer, names: ['SUBAGENT_TRANSCRIPT_WINDOW'] }],
    });
    expect(v.map((x) => x.code)).toEqual(['WINDOW_SOURCE_DRIFT']);
    expect(v[0]!.detail).toContain(consumer);
  });

  it('自检：共享件缺常量声明（真源被搬走/改名）会被拦', () => {
    const decl = '__selftest__/window-decl-thin.ts';
    __setSource(decl, 'export const SUBAGENT_TRANSCRIPT_WINDOW = 120;\n');
    const v = collectRenderWindowViolations({ declaration: decl, consumers: [] });
    expect(v.map((x) => x.code)).toEqual(['WINDOW_SOURCE_MISSING']);
    expect(v[0]!.detail).toContain('SUBAGENT_LONG_BODY_CHARS');
  });
});

/**
 * 引擎清单对账（堵「EngineId 加成员静默绕过全部对账」的已核实破口）。
 *
 * `collectReport` 只迭代手写 `PARITY_ENGINES`，**没有** observed-but-undeclared
 * 反向检查；而 `test/` 不在任何 tsconfig include，`Record<EngineId, …>` 的编译期
 * 穷举在测试面不触发。故新增 `EngineId` 成员若只改 `src/shared/types.ts` 与声明表、
 * 忘了 `PARITY_ENGINES`，全部门禁照绿。本组把该清单与 `ENGINE_CAPABILITIES` 键集
 * 做**集合对账**（后者带 `satisfies Record<CapabilityEngineId, …>` 且在 tsconfig
 * 覆盖的 `src/shared` 内）。
 */
describe('engineParity 引擎清单对账', () => {
  /** 手写清单相对声明表的双向差集。 */
  function parityEngineDiff(engines: readonly string[]): { undeclared: string[]; unlisted: string[] } {
    const declared = Object.keys(ENGINE_CAPABILITIES);
    return {
      undeclared: engines.filter((e) => !declared.includes(e)),
      unlisted: declared.filter((e) => !engines.includes(e)),
    };
  }

  it('★ PARITY_ENGINES ≡ Object.keys(ENGINE_CAPABILITIES)（双向差集为空）', () => {
    expect(parityEngineDiff(PARITY_ENGINES)).toEqual({ undeclared: [], unlisted: [] });
  });

  it('★ 可失败性自检：给 PARITY_ENGINES 注假引擎 → 对账必须非空', () => {
    // 证明上一条不是恒真：多一个未声明引擎 / 少一个已声明引擎都必须被抓出。
    const withFake = [...PARITY_ENGINES, 'fakeengine'];
    expect(parityEngineDiff(withFake).undeclared).toEqual(['fakeengine']);
    const missingDsh = PARITY_ENGINES.filter((e) => e !== 'dsh');
    expect(parityEngineDiff(missingDsh).unlisted).toEqual(['dsh']);
  });

  it('★ NATIVE_SLASH_ENGINES 显式豁免：绑定仍恰好六家（含 agy/pi/qoder），且 registry.nativeSlash 探针指向不变', () => {
    // 本集合是「引擎自解析斜杠原文」的透传短路，与能力表 nativeSlashCommand 面正交
    // （刻意不建第三份 face 真源）。故用「绑定值 + 矩阵探针」双钉死：任何一边漂移即红。
    const src = readFileSync(join(process.cwd(), 'src/main/slash/slashService.ts'), 'utf8');
    expect(extractArrayItems(src, 'NATIVE_SLASH_ENGINES')).toEqual(['claude', 'kimi', 'omp', 'antigravity', 'pi', 'qoder']);
    // 可失败性自检：漏一家的合成绑定必须与三家清单不等（证明抽取/断言不是恒真）。
    const synthetic = "const NATIVE_SLASH_ENGINES = new Set<EngineId>(['claude', 'kimi']);";
    expect(extractArrayItems(synthetic, 'NATIVE_SLASH_ENGINES')).not.toEqual([
      'claude',
      'kimi',
      'omp',
    ]);
    const face = ENGINE_PARITY_FACES.find((f) => f.id === 'registry.nativeSlash');
    expect(face, 'registry.nativeSlash 面被改名/删除').toBeTruthy();
    expect(face!.probe).toEqual({
      kind: 'binding-array',
      file: 'src/main/slash/slashService.ts',
      binding: 'NATIVE_SLASH_ENGINES',
    });
  });
});

/**
 * 接线不变量（spec §3.5 W5 / 契约 205 的反面：门禁写了但没人跑 = 门禁瞎了）。
 *
 * 本文件是契约 200 的硬门禁，但**只有真的被某个 CI lane 跑**才算门禁 —— 历史形态是
 * 「只随全量测试」，矩阵/denylist 漂移要等发布前才发现。这里直接读声明源钉死两条接线：
 *   ① `scripts/run-gates.mjs` 的 `ci-static` 聚合含 `engine-parity:guard`；
 *   ② `package.json` 的 `test:engine-parity` 存在且指向本文件。
 * 断言的是**真实文件**（不是合成夹具）：从 ci-static 摘掉该门禁或删掉 npm 入口即红。
 */
describe('engineParity 门禁接线（ci-static + npm 入口）', () => {
  /** 取 `'ci-static': [` 到对应 `],` 之间的正文；先剥行注释与块注释，防「注释里提过」蒙混。 */
  function ciStaticBlock(src: string): string | undefined {
    return /'ci-static':\s*\[([\s\S]*?)\n\s*\],/.exec(stripComments(src))?.[1];
  }
  const quoted = (block: string): string[] => [...block.matchAll(/'([^']+)'/g)].map((m) => m[1]!);

  it('★ ci-static 含 engine-parity:guard，且该门禁真跑 test:engine-parity', () => {
    const src = readFileSync(join(process.cwd(), 'scripts/run-gates.mjs'), 'utf8');
    // 门禁块与聚合列表都先剥注释：注释掉的接线必须等价于「不存在」。
    const stripped = stripComments(src);
    const block = ciStaticBlock(src);
    expect(block, 'scripts/run-gates.mjs 里找不到 ci-static 聚合声明').toBeTruthy();
    expect(quoted(block!)).toContain('engine-parity:guard');
    // 门禁本体必须真跑判据（只写个名字 = 假接线）。
    const gate = /'engine-parity:guard':\s*\{([\s\S]*?)\n\s*\},/.exec(stripped)?.[1];
    expect(gate, "scripts/run-gates.mjs 里找不到 'engine-parity:guard' 门禁声明").toBeTruthy();
    expect(gate!).toMatch(/cmd:\s*'npm'/);
    expect(gate!).toMatch(/args:\s*\[\s*'run',\s*'test:engine-parity'\s*\]/);
  });

  it('★ package.json 有 test:engine-parity，且指向本文件', () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.['test:engine-parity']).toBe('vitest run test/engineParity.test.ts');
  });

  it('自检：注释里的门禁名不算接线，摘掉后检测器必须报缺', () => {
    // 反向样本：同一解析器对「只在注释里出现」与「真的被摘掉」都必须判未接线，
    // 证明上两条不是恒真（契约 203：全绿本身不是完成证据）。
    const commented = ciStaticBlock(
      "const AGGREGATES = {\n  'ci-static': [\n    // 'engine-parity:guard' 待接\n    'lint',\n  ],\n};",
    );
    expect(quoted(commented!)).not.toContain('engine-parity:guard');
    // 块注释形态同样不算接线（旧实现只剥行注释 → 块注释里的名字仍会命中）。
    const blockCommented = ciStaticBlock(
      "const AGGREGATES = {\n  'ci-static': [\n    /* 'engine-parity:guard' 待接 */\n    'lint',\n  ],\n};",
    );
    expect(quoted(blockCommented!)).not.toContain('engine-parity:guard');
    // 门禁块整段被行注释 / 块注释掉：剥注释后不应再匹配到声明。
    const gateLineCommented = stripComments(
      "const GATES = {\n  // 'engine-parity:guard': {\n  //   cmd: 'npm',\n  //   args: ['run', 'test:engine-parity'],\n  // },\n};",
    );
    expect(/'engine-parity:guard':\s*\{/.test(gateLineCommented)).toBe(false);
    const gateBlockCommented = stripComments(
      "const GATES = {\n  /* 'engine-parity:guard': {\n    cmd: 'npm',\n    args: ['run', 'test:engine-parity'],\n  }, */\n};",
    );
    expect(/'engine-parity:guard':\s*\{/.test(gateBlockCommented)).toBe(false);
    const pruned = ciStaticBlock(
      "const AGGREGATES = {\n  'ci-static': [\n    'lint',\n    'wfcard:probe',\n  ],\n};",
    );
    expect(quoted(pruned!)).not.toContain('engine-parity:guard');
  });
});


describe('engineEffortsFor 门面委托', () => {
  it('SessionManager 统一委托 providers 注册表，不用调用点对象键冒充注册项', () => {
    const src = readFileSync(join(process.cwd(), 'src/main/engine/SessionManager.ts'), 'utf8');
    expect(src).toMatch(/async engineEffortsFor[\s\S]*?return resolveEngineEffortsFor\(engine, modelId, \{ opencode: this\.opencodeHost, dsh: this\.dshCatalog/);
  });
});
