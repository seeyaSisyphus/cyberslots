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

import { DESKTOP_RAIL_ALIGNMENT } from '../../src/renderer/src/test-utils/railAlignment';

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


// ---------------------------------------------------------------- 桌面行条五槽同轴（契约 256 / 441 / 542）

/** 桌面行条源码（登记表的作用面 + 全部行条文件）。 */
const DESKTOP_RAIL_FILES = [
  'src/renderer/src/components/ChangesBar.tsx',
  'src/renderer/src/components/PlanWidget.tsx',
  'src/renderer/src/components/ShadowGitRail.tsx',
  'src/renderer/src/components/BackgroundRail.tsx',
  'src/renderer/src/components/Composer.tsx',
  'src/renderer/src/components/race/RaceStatusPill.tsx',
  'src/renderer/src/components/TowerRail.tsx',
  'src/renderer/src/components/ContextOverflowRail.tsx',
  'src/renderer/src/components/CronRail.tsx',
  'src/renderer/src/components/WorktreeMergeBar.tsx',
  'src/renderer/src/components/WorkflowRail.tsx',
] as const;

const ROW_PRIMITIVES = 'src/renderer/src/components/railRow.tsx';
const ROW_LAYOUT = 'src/renderer/src/components/railLayout.ts';
const ROW_PRIMITIVE_IMPORT = /from\s+'(?:\.\.\/|\.\/)railRow'/;

/** 行壳里才允许出现的几何字面量：行条文件再写一次就是「第二套几何」。 */
const SHELL_LITERALS = [
  'pl-3 pr-8',
  'items-center gap-2 py-1.5',
  'absolute right-1 top-1/2',
  'h-4 w-4 shrink-0 items-center justify-center',
] as const;

/**
 * 判据 A：每个桌面行条都必须经行壳原语（`./railRow`）。
 *
 * 只 `import` 不算接线 —— 必须真的渲染了 `<RailHeaderRow`。否则「行条自己手写壳」
 * 依旧合法，本次收口就白做了。
 */
export function railShellViolations(files: Record<string, string>): string[] {
  const bad: string[] = [];
  for (const [file, src] of Object.entries(files)) {
    const code = stripComments(src).replace(/^import\b[\s\S]*?;$/gm, ' ');
    if (!ROW_PRIMITIVE_IMPORT.test(stripComments(src))) bad.push(`${file}: 未接行条壳原语（from './railRow'）`);
    if (!code.includes('<RailHeaderRow')) bad.push(`${file}: 主行未由 <RailHeaderRow> 渲染`);
  }
  return bad;
}

/**
 * 判据 B：几何字面量只许出现在行壳 / 常量真源里。
 *
 * 这是「AI 以后忘了也不会歪」的核心：行条作者即使不知道契约，也**写不出**第二套
 * `pl-3 pr-8` / 隐藏槽锚点 / 16px 图标槽 —— 他手里没有那个字面量可抄。
 */
export function railGeometryLiteralViolations(files: Record<string, string>): string[] {
  const bad: string[] = [];
  for (const [file, src] of Object.entries(files)) {
    if (file === ROW_PRIMITIVES || file === ROW_LAYOUT) continue;
    const code = stripComments(src);
    for (const literal of SHELL_LITERALS) {
      if (code.includes(literal)) bad.push(`${file}: 手写行条几何字面量 \`${literal}\`（应走 railRow 原语）`);
    }
  }
  return bad;
}

/**
 * 判据 C：行条类别 chip 不得再用「中性灰底 + 极淡字」。
 *
 * 2026-11-08 用户报障：后台任务展开行的 `[子代理]` 是 `rounded-full bg-bg-active
 * + text-ink-faint`，在 UI 语义里就是「已完成 / 禁用」，于是进行中的任务看起来像
 * 早就结束了。类别 chip 只表达**类别**，必须用细描边 chip（`border-line` +
 * `text-ink-soft`），不得复用 disabled 灰底。
 */
export function railKindChipViolations(files: Record<string, string>): string[] {
  const bad: string[] = [];
  for (const [file, src] of Object.entries(files)) {
    const code = stripComments(src);
    if (/rounded-full bg-bg-active(?:\/\d+)? px-1\.5/.test(code)) {
      bad.push(`${file}: 类别 chip 用了 \`rounded-full bg-bg-active\`（读起来像已完成/禁用）`);
    }
  }
  return bad;
}

/** 判据 D：登记表必须与行条文件集合一致（新增行条漏登记 → 红）。 */
export function registryCoverageViolations(registered: string[], files: string[]): string[] {
  const bad: string[] = [];
  const reg = new Set(registered);
  for (const f of files) if (!reg.has(f)) bad.push(`${f}: 未在 DESKTOP_RAIL_ALIGNMENT 登记`);
  for (const f of reg) if (!files.includes(f)) bad.push(`${f}: 登记了但不在行条文件集合里`);
  return bad;
}

/** 扫描 components 下所有 import 行壳原语的组件：必须已在注册表登记。 */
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
    if (f === ROW_PRIMITIVES) return false;
    if (registered.has(f)) return false;
    return ROW_PRIMITIVE_IMPORT.test(readFileSync(path.join(root, f), 'utf8'));
  });
}

describe('rails.conformance · 桌面行条五槽同轴（契约 256 / 441 / 542）', () => {
  it('每个桌面行条都经行壳原语渲染主行（import 不算，必须真有 <RailHeaderRow>）', () => {
    const files = Object.fromEntries(DESKTOP_RAIL_FILES.map((f) => [f, read(f)]));
    expect(railShellViolations(files)).toEqual([]);
  });

  it('行条文件不再手写行条几何字面量（pl-3 pr-8 / 隐藏槽锚点 / 16px 图标槽）', () => {
    const files = Object.fromEntries([...DESKTOP_RAIL_FILES, ROW_PRIMITIVES, ROW_LAYOUT].map((f) => [f, read(f)]));
    expect(railGeometryLiteralViolations(files)).toEqual([]);
    // 真源侧必须仍然持有这些字面量，否则上面的「不在行条里」是假绿。
    const shell = read(ROW_PRIMITIVES);
    expect(shell).toContain('export function RailHeaderRow');
    expect(shell).toContain('export function RailRow');
    expect(read(ROW_LAYOUT)).toContain("'relative flex items-center gap-2 py-1.5 pl-3 pr-8'");
  });

  it('类别 chip 不得复用 disabled 灰底（rounded-full bg-bg-active）', () => {
    const files = Object.fromEntries(DESKTOP_RAIL_FILES.map((f) => [f, read(f)]));
    expect(railKindChipViolations(files)).toEqual([]);
  });

  it('反例自检：只留 import / 手写几何 / 灰底 chip 都必须红', () => {
    const base = read('src/renderer/src/components/ChangesBar.tsx');
    expect(
      railShellViolations({ 'src/renderer/src/components/X.tsx': 'export const a = 1;' }).length,
    ).toBeGreaterThan(0);
    const importOnly = "import { RailHeaderRow } from './railRow';\nexport const x = 1;\n";
    expect(railShellViolations({ 'src/renderer/src/components/X.tsx': importOnly }).length).toBeGreaterThan(0);
    expect(
      railShellViolations({ 'src/renderer/src/components/X.tsx': base.replaceAll('<RailHeaderRow', '<div') }).length,
    ).toBeGreaterThan(0);
    expect(
      railGeometryLiteralViolations({
        'src/renderer/src/components/X.tsx': '<div className="relative flex items-center gap-2 py-1.5 pl-3 pr-8" />',
      }).length,
    ).toBeGreaterThan(0);
    expect(
      railKindChipViolations({
        'src/renderer/src/components/X.tsx': '<span className="rounded-full bg-bg-active px-1.5 text-[10px] text-ink-faint" />',
      }).length,
    ).toBeGreaterThan(0);
    expect(registryCoverageViolations(['a.tsx'], ['a.tsx', 'b.tsx']).length).toBeGreaterThan(0);
  });

  it('所有 import 行壳原语的组件必须登记（新增行条漏登记会红）', () => {
    expect(unregisteredRailImporters()).toEqual([]);
  });

  it('登记表与行条文件集合一致', () => {
    expect(
      registryCoverageViolations(
        DESKTOP_RAIL_ALIGNMENT.map((s) => s.file),
        DESKTOP_RAIL_FILES.map((f) => f.replace('src/renderer/src/components/', '')),
      ),
    ).toEqual([]);
  });
});
