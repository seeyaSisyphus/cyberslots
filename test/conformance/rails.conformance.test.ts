/**
 * rails.conformance — 输入框上方行条栈的**架构不变量**（契约 80 / 443 / 492）。
 *
 * 背景：行条的同一批事实曾被平行维护多份 ——
 *   · 可见性枚举（容器空壳守卫）一份、`separator={!!a || !!b || ...}` 前缀 OR 链十份、
 *     渲染顺序一份；插一条行条要同步改 O(n) 处，漏一处就是「幽灵空壳」或「双重粗线」；
 *   · 行条行壳（34px / px-3 / 按压反馈 / 20px 图标槽 / 微箭头）在每个 pill 里各抄一遍，
 *     于是「去掉点击背景色」要扫 11 个文件（2026-10 实测）。
 *
 * 本文件把收口结果钉成判据（纯源码判据 + 反例自检，契约 203「测试必须能红」）：
 *   1. 行条行壳唯一实现 = `mobile/src/components/RailRow.tsx`（含按压反馈口径）；
 *   2. 行条文件不得再内联单向顶线字面量（唯一来源 `RAIL_TOP_LINE`）；
 *   3. 每个移动端行条都必须经行条壳（RailRow / RailRowButton / RailShell）；
 *   4. 两端各只有一份行条栈注册表（`railSlots` + `<RailStack>`），且不再手写 separator OR 链；
 *   5. 顺序 = 数组下标（契约 80 的期望序列在此显式冻结）；
 *   6. `RailStack` 是 shared-ui 唯一实现，两端只是薄包装器。
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { DESKTOP_RAIL_ALIGNMENT, type RailAlignmentSpec } from '../../src/renderer/src/test-utils/railAlignment';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

function read(rel: string): string {
  return readFileSync(path.join(ROOT, rel), 'utf8');
}

/** 移动端行条全部落位文件（行壳 / 顶线 / 分隔线判据的作用面）。 */
const MOBILE_RAIL_FILES = [
  'mobile/src/components/BackgroundRailPill.tsx',
  'mobile/src/components/ChangesStatusPill.tsx',
  'mobile/src/components/ContextOverflowPill.tsx',
  'mobile/src/components/CronRail.tsx',
  'mobile/src/components/GoalStatusPill.tsx',
  'mobile/src/components/LiveScreenPill.tsx',
  'mobile/src/components/PlanWidget.tsx',
  'mobile/src/components/RaceStatusPill.tsx',
  'mobile/src/components/ShadowGitPill.tsx',
  'mobile/src/components/SwipeRail.tsx',
  'mobile/src/components/TowerPill.tsx',
  'mobile/src/components/WorkflowRailPill.tsx',
  'mobile/src/pages/SessionPage.tsx',
] as const;

/** 必须走行条壳的「行条组件」本身（SessionPage / SwipeRail 是容器，不在列）。 */
const MOBILE_RAIL_COMPONENTS = MOBILE_RAIL_FILES.filter(
  (f) => !f.endsWith('/SessionPage.tsx') && !f.endsWith('/SwipeRail.tsx'),
);

const ROW_SHELL = 'mobile/src/components/RailRow.tsx';
const ROW_HEIGHT = 'min-h-[34px]';
const TOP_LINE_LITERAL = '1px solid color-mix(in srgb, var(--line) 40%, transparent)';
const RAIL_ROW_IMPORT = /from '\.\/RailRow'/;

/**
 * 剥掉注释再判：本文件守护的这些口径**在注释里被反复说明**（「严禁 active:bg-*」之类），
 * 不剥会被自己的文档打成违规 —— 判据必须只看真实代码位置。
 */
export function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
}

// ---------------------------------------------------------------- 纯判据（可反例自检）

/** ① 行壳口径：34px 行高只许出现在行壳文件里；行壳按压反馈只许 `active:opacity-*`。 */
export function rowShellViolations(files: Record<string, string>): string[] {
  const bad: string[] = [];
  for (const [file, src] of Object.entries(files)) {
    if (file === ROW_SHELL) continue;
    if (stripComments(src).includes(ROW_HEIGHT)) bad.push(`${file}: 手抄 34px 行高（应走 RailRow/RailRowButton）`);
  }
  const shell = stripComments(files[ROW_SHELL] ?? '');
  if (!shell.includes('active:opacity-70')) bad.push(`${ROW_SHELL}: 行壳丢失中性按压反馈 active:opacity-70`);
  if (/active:bg-/.test(shell)) bad.push(`${ROW_SHELL}: 行壳不得出点击背景色`);
  return bad;
}

/** ② 单向顶线唯一来源：行条文件不得再内联同一串 color-mix 字面量。 */
export function topLineViolations(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([file, src]) => file !== ROW_SHELL && stripComments(src).includes(TOP_LINE_LITERAL))
    .map(([file]) => `${file}: 内联了单向顶线字面量（应 import RAIL_TOP_LINE / 用 RailShell）`);
}

/** ③ 行条组件必须经行条壳。 */
export function rowShellUsageViolations(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([, src]) => !RAIL_ROW_IMPORT.test(stripComments(src)))
    .map(([file]) => `${file}: 未接行条壳（from './RailRow'）`);
}

/** ④ 行条栈注册表：两端各一份 `railSlots` + `<RailStack>`，且不再手写 separator OR 链。 */
export function registryViolations(files: Record<string, string>): string[] {
  const bad: string[] = [];
  for (const [file, src] of Object.entries(files)) {
    const code = stripComments(src);
    if (!code.includes('const railSlots: RailSlot[] = [')) bad.push(`${file}: 缺行条栈注册表 railSlots`);
    if (!code.includes('<RailStack slots={railSlots} />')) bad.push(`${file}: 未由 RailStack 渲染注册表`);
    if (/separator=\{[^}]*\|\|/.test(code)) bad.push(`${file}: 仍有手写 separator OR 链（应由 RailStack 推导）`);
  }
  return bad;
}

/**
 * ⑥ 类别图标不被 loading 覆盖（契约 49 修订）：有类别图标的行条，进行态必须用
 * 「图标 + 外侧星芒环绕」（手机 `RailOrbitIcon` / 桌面 `AgentOrbitRing`），
 * 严禁再把类别图标整颗换成 spinner。
 */
export function orbitIconViolations(files: Record<string, string>, symbol: string): string[] {
  const bad: string[] = [];
  for (const [file, src] of Object.entries(files)) {
    const code = stripComments(src);
    if (!code.includes(`<${symbol}`)) bad.push(`${file}: 未接 ${symbol}（进行态会覆盖类别图标）`);
    if (code.includes('<RailIconSlot') && /\?\s*<BrandSpinner/.test(code)) {
      bad.push(`${file}: 仍在用三元把类别图标换成 BrandSpinner`);
    }
  }
  return bad;
}

/** ⑤ 顺序 = 数组下标：注册表里的 id 序列即契约 80 的相对顺序。 */
export function railOrder(src: string): string[] {
  const start = src.indexOf('const railSlots: RailSlot[] = [');
  if (start < 0) return [];
  const end = src.indexOf('\n  ];', start);
  const body = src.slice(start, end < 0 ? undefined : end);
  // 两种登记写法都认：对象字面量 `{ id: 'x', ... }` 与 `slot('x', node)` 帮助函数。
  return [...body.matchAll(/(?:\bid: '|\bslot\(')([a-z]+)/g)].map((m) => m[1]!);
}

// ---------------------------------------------------------------- 判据

describe('rails.conformance · 移动端行条壳与顶线单一真源（契约 443 / 492）', () => {
  it('行条文件不再手抄 34px 行高 / 点击背景色，行壳保留中性按压反馈', () => {
    const files = Object.fromEntries([...MOBILE_RAIL_FILES, ROW_SHELL].map((f) => [f, read(f)]));
    expect(rowShellViolations(files)).toEqual([]);
  });

  it('单向顶线字面量只出现在 RAIL_TOP_LINE（行条文件一律 import / 走 RailShell）', () => {
    const files = Object.fromEntries([...MOBILE_RAIL_FILES, ROW_SHELL].map((f) => [f, read(f)]));
    expect(topLineViolations(files)).toEqual([]);
    expect(read(ROW_SHELL)).toContain(`export const RAIL_TOP_LINE = '${TOP_LINE_LITERAL}'`);
  });

  it('每个移动端行条都经行条壳（RailRow / RailRowButton / RailShell）', () => {
    const files = Object.fromEntries(MOBILE_RAIL_COMPONENTS.map((f) => [f, read(f)]));
    expect(rowShellUsageViolations(files)).toEqual([]);
  });

  it('反例自检：判据真的会红（手抄行高 / 出背景色 / 内联顶线 / 未接行壳）', () => {
    const bad = {
      [ROW_SHELL]: "export const RAIL_TOP_LINE = 'x';\nconst cls = 'min-h-[34px] active:opacity-70';\nconst line = '" + TOP_LINE_LITERAL + "';",
      'mobile/src/components/BadPill.tsx': "const cls = 'min-h-[34px]';\nconst line = '" + TOP_LINE_LITERAL + "';",
    };
    expect(rowShellViolations(bad).length).toBeGreaterThan(0);
    expect(topLineViolations(bad).length).toBeGreaterThan(0);
    expect(rowShellUsageViolations(bad).length).toBeGreaterThan(0);
    expect(
      rowShellViolations({
        [ROW_SHELL]: "const cls = 'active:bg-ink/[0.04]';",
      }).length,
    ).toBeGreaterThan(0);
    expect(
      registryViolations({
        'x.tsx': 'separator={!!mergeBar || !!cronRail}',
      }).length,
    ).toBeGreaterThan(0);
    expect(
      orbitIconViolations(
        { 'mobile/src/components/BadPill.tsx': 'const a = running ? <BrandSpinner size={12} /> : <Infinity />;' },
        'RailOrbitIcon',
      ).length,
    ).toBeGreaterThan(0);
  });
});

describe('rails.conformance · 两端行条栈注册表（契约 80 / 492）', () => {
  it('移动端 / 桌面端各只有一份 railSlots 注册表，且由 RailStack 渲染', () => {
    const files = {
      'mobile/src/pages/SessionPage.tsx': read('mobile/src/pages/SessionPage.tsx'),
      'src/renderer/src/components/Composer.tsx': read('src/renderer/src/components/Composer.tsx'),
    };
    expect(registryViolations(files)).toEqual([]);
  });

  it('移动端顺序冻结为契约 80 的相对序（数组下标即渲染顺序）', () => {
    expect(railOrder(read('mobile/src/pages/SessionPage.tsx'))).toEqual([
      'merge',
      'cron',
      'queue',
      'plan',
      'race',
      'workflow',
      'background',
      'goal',
      'live',
      'tower',
      'shadow',
      'ctx',
      'changes',
    ]);
  });

  it('桌面端顺序冻结为契约 80 的相对序（赛马 → Workflow → 塔 → 判拒 → 超窗 → 变更 → 目标）', () => {
    expect(railOrder(read('src/renderer/src/components/Composer.tsx'))).toEqual([
      'merge',
      'cron',
      'queue',
      'plan',
      'race',
      'workflow',
      'background',
      'tower',
      'shadow',
      'ctx',
      'changes',
      'goal',
    ]);
  });

  it('类别图标永不被 loading 覆盖：手机走 RailOrbitIcon、桌面走 AgentOrbitRing（契约 49）', () => {
    expect(
      orbitIconViolations(
        {
          'mobile/src/components/WorkflowRailPill.tsx': read('mobile/src/components/WorkflowRailPill.tsx'),
          'mobile/src/components/BackgroundRailPill.tsx': read('mobile/src/components/BackgroundRailPill.tsx'),
        },
        'RailOrbitIcon',
      ),
    ).toEqual([]);
    expect(
      orbitIconViolations(
        {
          'src/renderer/src/components/WorkflowRail.tsx': read('src/renderer/src/components/WorkflowRail.tsx'),
          'src/renderer/src/components/BackgroundRail.tsx': read('src/renderer/src/components/BackgroundRail.tsx'),
        },
        'AgentOrbitRing',
      ),
    ).toEqual([]);
  });

  it('RailStack 是 shared-ui 唯一实现，两端只是薄 re-export 包装器', () => {
    for (const wrapper of ['src/renderer/src/components/RailStack.tsx', 'mobile/src/components/RailStack.tsx']) {
      const src = read(wrapper);
      expect(src).toContain("from '@shared-ui/components/RailStack'");
      expect(src).not.toContain('function RailStack');
    }
    const shared = read('src/shared-ui/components/RailStack.tsx');
    // 分隔线只能由「可见序号」推导：第一个可见行条不画线，其余各画且只画一条。
    expect(shared).toContain('index > 0');
    expect(shared).toContain('visible.length === 0');
    const registry = JSON.parse(read('scripts/shared-ui-registry.json')) as {
      components: { name: string }[];
    };
    expect(registry.components.some((c) => c.name === 'RailStack')).toBe(true);
  });
});


// ---------------------------------------------------------------- 桌面行条内部左轴

/** 桌面行条源码（对齐注册表的作用面）。 */
const DESKTOP_RAIL_FILES = [
  'src/renderer/src/components/ChangesBar.tsx',
  'src/renderer/src/components/PlanWidget.tsx',
  'src/renderer/src/components/ShadowGitRail.tsx',
  'src/renderer/src/components/BackgroundRail.tsx',
  'src/renderer/src/components/Composer.tsx',
  'src/renderer/src/components/race/RaceStatusPill.tsx',
  'src/renderer/src/components/TowerRail.tsx',
  'src/renderer/src/components/ContextOverflowRail.tsx',
] as const;

/** 行条源码里必须出现的常量（按 spec.constants 或 header/list/hint 推导）。 */
function requiredConstants(spec: RailAlignmentSpec): Array<'header' | 'btn' | 'list' | 'hint'> {
  if (spec.constants) return spec.constants;
  const req: Array<'header' | 'btn' | 'list' | 'hint'> = ['header', 'btn'];
  if (spec.list !== undefined) req.push('list');
  if (spec.hint !== undefined) req.push('hint');
  return req;
}

/**
 * 判据：登记行条必须真的消费 railLayout 常量（**剥注释 + 去 import** 后再匹配）。
 * 只认 import 行会在「import 保留、使用删掉」时假绿；豁免项按 constants 显式列出
 * 自己实际消费的常量，空数组表示尚未接入。
 */
export function railAlignmentViolations(files: Record<string, string>): string[] {
  const bad: string[] = [];
  for (const spec of DESKTOP_RAIL_ALIGNMENT) {
    const rel = `src/renderer/src/components/${spec.file}`;
    const src = files[rel];
    if (src === undefined) {
      bad.push(`${rel}: 文件不存在`);
      continue;
    }
    // 剥注释、去 import：import 行本身不得充当「已接线」的证据。
    // 逐条删 import（含副作用 import），避免 `import './x';` 无 from 时把后续代码一起吞掉。
    const code = stripComments(src).replace(/^import\b[\s\S]*?;$/gm, ' ');
    const uses = (name: string): boolean => new RegExp(`\\b${name}\\b`).test(code);
    const req = requiredConstants(spec);
    if (req.includes('header') && !uses('RAIL_HEADER_ROW')) bad.push(`${rel}: 主行未接 RAIL_HEADER_ROW`);
    if (req.includes('btn') && !uses('RAIL_HEADER_BTN')) bad.push(`${rel}: 主行可点区未接 RAIL_HEADER_BTN`);
    if (req.includes('list')) {
      if (!uses('RAIL_LIST')) bad.push(`${rel}: 清单容器未接 RAIL_LIST`);
      if (!uses('RAIL_LIST_ROW') && !uses('RAIL_LEAD_ICON_SLOT')) {
        bad.push(`${rel}: 清单行未接行首槽常量（RAIL_LIST_ROW / RAIL_LEAD_ICON_SLOT）`);
      }
    }
    if (req.includes('hint') && spec.hintConstant && !uses(spec.hintConstant)) {
      bad.push(`${rel}: 提示未接 ${spec.hintConstant}`);
    }
  }
  return bad;
}

/**
 * 扫描 components 下所有 `from './railLayout'` / `from '../railLayout'` 的组件：
 * 必须已在注册表登记，否则新增行条漏登记不会红。
 */
export function unregisteredRailImporters(root = ROOT): string[] {
  const dir = 'src/renderer/src/components';
  const walk = (rel: string, out: string[] = []): string[] => {
    for (const e of readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(r, out);
      else if (e.name.endsWith('.tsx') && !e.name.includes('.test.')) out.push(r);
    }
    return out;
  };
  const registered = new Set(DESKTOP_RAIL_ALIGNMENT.map((s) => `src/renderer/src/components/${s.file}`));
  return walk(dir).filter((f) => {
    if (f === 'src/renderer/src/components/railLayout.ts') return false;
    if (registered.has(f)) return false;
    const src = readFileSync(path.join(root, f), 'utf8');
    return /from\s+['"](?:\.\.\/)?(?:\.\/)?railLayout['"]/.test(src);
  });
}

describe('rails.conformance · 桌面行条内部左轴（契约 256）', () => {
  it('登记行条全部消费 railLayout 常量（剥注释、去 import 后判真实接线）', () => {
    const files = Object.fromEntries(DESKTOP_RAIL_FILES.map((f) => [f, read(f)]));
    expect(railAlignmentViolations(files)).toEqual([]);
  });

  it('反例自检：只留 import / 只留注释 / 去掉常量引用都必须红', () => {
    const files = Object.fromEntries(DESKTOP_RAIL_FILES.map((f) => [f, read(f)]));
    const base = read('src/renderer/src/components/ChangesBar.tsx');
    const noUsage = base.replaceAll('RAIL_HEADER_ROW', 'HEADER_ROW_LITERAL').replaceAll('RAIL_LIST_ROW', 'LIST_ROW_LITERAL');
    expect(railAlignmentViolations({ ...files, 'src/renderer/src/components/ChangesBar.tsx': noUsage }).length).toBeGreaterThan(0);
    const importOnly = "import { RAIL_HEADER_ROW, RAIL_HEADER_BTN, RAIL_LIST, RAIL_LIST_ROW } from './railLayout';\nexport const x = 1;\n";
    expect(railAlignmentViolations({ ...files, 'src/renderer/src/components/ChangesBar.tsx': importOnly }).length).toBeGreaterThan(0);
    const commentOnly = "// RAIL_HEADER_ROW RAIL_HEADER_BTN RAIL_LIST RAIL_LIST_ROW\nexport const x = 1;\n";
    expect(railAlignmentViolations({ ...files, 'src/renderer/src/components/ChangesBar.tsx': commentOnly }).length).toBeGreaterThan(0);
  });

  it('豁免集合封闭：新增/删除豁免必须显式改测试', () => {
    const exempt = DESKTOP_RAIL_ALIGNMENT.filter((s) => s.exempt).map((s) => s.file).sort();
    expect(exempt).toEqual([
      'BackgroundRail.tsx',
      'Composer.tsx',
      'ContextOverflowRail.tsx',
      'TowerRail.tsx',
      'race/RaceStatusPill.tsx',
    ].sort());
  });

  it('所有消费 railLayout 的组件必须登记（新增行条漏登记会红）', () => {
    expect(unregisteredRailImporters()).toEqual([]);
  });
});
