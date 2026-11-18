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

import { DESKTOP_TOP_RAIL_ORDER, MOBILE_TOP_RAIL_ORDER } from '../../src/shared/topRailsRegistry';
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
  'mobile/src/components/InterruptedResumePill.tsx',
  'mobile/src/components/LiveScreenPill.tsx',
  'mobile/src/components/PlanWidget.tsx',
  'mobile/src/components/QueueRailPill.tsx',
  'mobile/src/components/RaceStatusPill.tsx',
  'mobile/src/components/ShadowGitPill.tsx',
  'mobile/src/components/SwipeRail.tsx',
  'mobile/src/components/SwarmPill.tsx',
  'mobile/src/components/TowerPill.tsx',
  'mobile/src/components/WorkflowRailPill.tsx',
  'mobile/src/components/WorktreeMergePill.tsx',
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
    const hasRegistry =
      code.includes('const railSlots: RailSlot[] = [') ||
      code.includes('const railSlots: RailSlot[] = buildDesktopRailSlots(') ||
      code.includes('const railSlots: RailSlot[] = buildMobileRailSlots(');
    if (!hasRegistry) bad.push(`${file}: 缺行条栈注册表 railSlots`);
    if (!code.includes('<RailStack slots={railSlots} />')) bad.push(`${file}: 未由 RailStack 渲染注册表`);
    if (/separator=\{[^}]*\|\|/.test(code)) bad.push(`${file}: 仍有手写 separator OR 链（应由 RailStack 推导）`);
  }
  return bad;
}

/**
 * ⑥ 类别图标不被 loading 覆盖且纯净化（契约 49 方案 A）：
 * 1. 类别图标安静常驻，严禁在进行态用三元把类别图标整颗换成 spinner；
 * 2. 行条 Header 处绝不外叠公转星轨（AgentOrbitRing / PlanetOrbit / RailOrbitIcon），彻底消除动态光污染。
 */
export function orbitIconViolations(files: Record<string, string>, _symbol?: string): string[] {
  const bad: string[] = [];
  for (const [file, src] of Object.entries(files)) {
    const code = stripComments(src);
    if (code.includes('<RailIconSlot') && /\?\s*<BrandSpinner/.test(code)) {
      bad.push(`${file}: 仍在用三元把类别图标换成 BrandSpinner`);
    }
    if (
      code.includes('<RailHeaderRow') &&
      /icon=\{\s*<>\s*[^}]*<AgentOrbitRing/s.test(code)
    ) {
      bad.push(`${file}: RailHeaderRow 图标槽违规外叠 AgentOrbitRing`);
    }
    if (code.includes('<RailOrbitIcon')) {
      bad.push(`${file}: 违规使用已废弃的 RailOrbitIcon`);
    }
    if (file.includes('RaceStatusPill') && code.includes('<PlanetOrbit')) {
      bad.push(`${file}: 赛马行条图标违规叠加 PlanetOrbit`);
    }
  }
  return bad;
}

/** ⑤ 顺序 = 声明式注册表序（契约 80：DESKTOP_TOP_RAIL_ORDER / MOBILE_TOP_RAIL_ORDER 或 railSlots 数组下标）。 */
export function railOrder(src: string): string[] {
  const desktopStart = src.indexOf('const railSlots: RailSlot[] = buildDesktopRailSlots({');
  if (desktopStart >= 0) {
    const end = src.indexOf('\n  });', desktopStart);
    const body = src.slice(desktopStart, end < 0 ? undefined : end);
    const keys = new Set([...body.matchAll(/^\s{4}([a-z]+):/gm)].map((m) => m[1]!));
    return DESKTOP_TOP_RAIL_ORDER.every((k) => keys.has(k)) && keys.size === DESKTOP_TOP_RAIL_ORDER.length
      ? [...DESKTOP_TOP_RAIL_ORDER]
      : [];
  }
  const mobileStart = src.indexOf('const railSlots: RailSlot[] = buildMobileRailSlots({');
  if (mobileStart >= 0) {
    const end = src.indexOf('\n  });', mobileStart);
    const body = src.slice(mobileStart, end < 0 ? undefined : end);
    const keys = new Set([...body.matchAll(/^\s{4}([a-z]+):/gm)].map((m) => m[1]!));
    return MOBILE_TOP_RAIL_ORDER.every((k) => keys.has(k)) && keys.size === MOBILE_TOP_RAIL_ORDER.length
      ? [...MOBILE_TOP_RAIL_ORDER]
      : [];
  }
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
      orbitIconViolations({
        'mobile/src/components/BadPill.tsx': '<RailIconSlot>{running ? <BrandSpinner size={12} /> : <Infinity />}</RailIconSlot>',
      }).length,
    ).toBeGreaterThan(0);
    expect(
      orbitIconViolations({
        'mobile/src/components/BadPill2.tsx': '<RailOrbitIcon running><Activity /></RailOrbitIcon>',
      }).length,
    ).toBeGreaterThan(0);
    expect(
      orbitIconViolations({
        'src/renderer/src/components/BadRail.tsx': '<RailHeaderRow icon={<><Activity /><AgentOrbitRing /></>} />',
      }).length,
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
      'swarm',
      'shadow',
      'ctx',
      'changes',
      'interrupted',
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
      'swarm',
      'shadow',
      'ctx',
      'changes',
      'goal',
    ]);
  });

  it('类别图标永不被 loading 覆盖且纯净化不叠星轨（契约 49 方案 A）', () => {
    expect(
      orbitIconViolations({
        'mobile/src/components/WorkflowRailPill.tsx': read('mobile/src/components/WorkflowRailPill.tsx'),
        'mobile/src/components/BackgroundRailPill.tsx': read('mobile/src/components/BackgroundRailPill.tsx'),
        'src/renderer/src/components/WorkflowRail.tsx': read('src/renderer/src/components/WorkflowRail.tsx'),
        'src/renderer/src/components/BackgroundRail.tsx': read('src/renderer/src/components/BackgroundRail.tsx'),
        'src/renderer/src/components/WorktreeMergeBar.tsx': read('src/renderer/src/components/WorktreeMergeBar.tsx'),
        'mobile/src/components/RaceStatusPill.tsx': read('mobile/src/components/RaceStatusPill.tsx'),
        'mobile/src/components/SwarmPill.tsx': read('mobile/src/components/SwarmPill.tsx'),
        'src/renderer/src/components/SwarmRail.tsx': read('src/renderer/src/components/SwarmRail.tsx'),
      }),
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
  'src/renderer/src/components/QueuePanel.tsx',
  'src/renderer/src/components/Composer.tsx',
  'src/renderer/src/components/race/RaceStatusPill.tsx',
  'src/renderer/src/components/SwarmRail.tsx',
  'src/renderer/src/components/TowerRail.tsx',
  'src/renderer/src/components/ContextOverflowRail.tsx',
  'src/renderer/src/components/CronRail.tsx',
  'src/renderer/src/components/WorktreeMergeBar.tsx',
  'src/renderer/src/components/WorkflowRail.tsx',
] as const;

const ROW_PRIMITIVES = 'src/renderer/src/components/railRow.tsx';
const ROW_LAYOUT = 'src/renderer/src/components/railLayout.ts';
const ROW_PRIMITIVE_IMPORT = /from\s+'(?:\.\.\/|\.\/)railRow'/;
const COMPONENT_DIR = 'src/renderer/src/components/';

/**
 * 行壳里才允许出现的几何字面量：行条文件再写一次就是「第二套几何」。
 * 2026-11-11 审核补面：`pl-9 pr-8`（提示列必须走 `<RailHint>`）。
 */
const SHELL_LITERALS = [
  'pl-3 pr-8',
  'pl-9 pr-8',
  'items-center gap-2 py-1.5',
  'absolute right-1 top-1/2',
  'h-4 w-4 shrink-0 items-center justify-center',
] as const;

/**
 * 行条文件禁止直接引的图标符号：折叠箭头只能由行壳渲染
 * （`RailChevron` 出壳即「死箭头」风险），`ChevronRight/Down` 一律禁止。
 *
 * 豁免两处，都是「非行条主行」的真实需要（显式决策，不是静默放行）：
 *   · `WorkflowRail.tsx` —— 大窗顶栏的「‹ 1/7 ▾ ›」分页导航；
 *   · `Composer.tsx` —— 巨型文件，含模型选择器 / 底栏菜单等下拉箭头（不在行条区）。
 * 新增豁免必须改本表。
 */
const CHEVRON_ICON_ALLOW = new Set(['WorkflowRail.tsx', 'Composer.tsx']) as ReadonlySet<string>;

/**
 * 判据 A：每个桌面行条都必须经行壳原语渲染主行。
 *
 * 只 `import` 不算接线 —— 必须真的渲染了 `<RailHeaderRow`。行壳现在是**具名插槽**
 * （`icon` / `title` 必填），故「漏写 data-rail-title」「把箭头挪到按钮外」在类型层
 * 已不可表达；本判据只保证「用了壳」。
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
 * 判据 B：几何字面量与折叠箭头只许出现在行壳 / 常量真源里。
 *
 * 这是「AI 以后忘了也不会歪」的核心：行条作者即使不知道契约，也**写不出**第二套
 * `pl-3 pr-8` / 隐藏槽锚点 / 16px 图标槽 / 自己的折叠箭头。
 */
export function railGeometryLiteralViolations(files: Record<string, string>): string[] {
  const bad: string[] = [];
  for (const [file, src] of Object.entries(files)) {
    if (file === ROW_PRIMITIVES || file === ROW_LAYOUT) continue;
    const code = stripComments(src);
    for (const literal of SHELL_LITERALS) {
      if (code.includes(literal)) bad.push(`${file}: 手写行条几何字面量 \`${literal}\`（应走 railRow 原语）`);
    }
    const name = file.split('/').pop() ?? file;
    if (!CHEVRON_ICON_ALLOW.has(name)) {
      if (/\bChevronRight\b/.test(code) || /\bChevronDown\b/.test(code) || /\bRailChevron\b/.test(code)) {
        bad.push(`${file}: 行条内直接使用折叠箭头符号（必须由 <RailHeaderRow> 的尾标槽渲染）`);
      }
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

/**
 * 判据 D：登记表字段必须被真实消费（2026-11-11 审核：四个字段此前零断言）。
 *
 * 逐字段钉住结构事实：
 *   · `headerRows` —— 文件里 `<RailHeaderRow` 的**精确次数**（同文件两个行条 → 2，
 *     删掉其中一个立刻红）；
 *   · `interactive` —— 至少一个主行传了 `onClick`；
 *   · `subRows` —— 至少渲染一个 `<RailRow`；
 *   · `dismissible` —— 至少一个主行传了 `dismiss={{`；
 *   · `trail` —— `chevron` 全行有箭头 / `none` 全无 / `mixed` 两种并存。
 */
export function registryFieldViolations(
  specs: RailAlignmentSpec[],
  files: Record<string, string>,
): string[] {
  const bad: string[] = [];
  for (const spec of specs) {
    const rel = `${COMPONENT_DIR}${spec.file}`;
    const src = files[rel];
    if (src === undefined) {
      bad.push(`${rel}: 文件不存在`);
      continue;
    }
    const code = stripComments(src).replace(/^import\b[\s\S]*?;$/gm, ' ');
    const rows = code.split('<RailHeaderRow').length - 1;
    if (rows !== spec.headerRows) {
      bad.push(`${rel}: <RailHeaderRow> 应出现 ${spec.headerRows} 次，实际 ${rows}`);
    }
    if (spec.interactive && !/\bonClick=\{/.test(code)) {
      bad.push(`${rel}: 登记为可交互，但没有主行传 onClick`);
    }
    if (spec.subRows && !code.includes('<RailRow')) bad.push(`${rel}: 登记有展开行，但未渲染 <RailRow`);
    if (spec.dismissible && !/\bdismiss=\{/.test(code)) {
      bad.push(`${rel}: 登记可隐藏，但没有主行传 dismiss`);
    }
    const noTrail = (code.match(/trail="none"/g) ?? []).length;
    if (spec.trail === 'chevron' && noTrail > 0) bad.push(`${rel}: 登记每行有折叠箭头，但存在 trail="none"`);
    if (spec.trail === 'none' && noTrail !== rows) bad.push(`${rel}: 登记无折叠箭头，但存在默认尾标`);
    if (spec.trail === 'mixed' && (noTrail === 0 || noTrail >= rows)) {
      bad.push(`${rel}: 登记为混合尾标，但实测全有或全无`);
    }
  }
  return bad;
}

/** 判据 E：登记表 ↔ 行条文件集合一致（新增行条漏登记 → 红）。 */
export function registryCoverageViolations(registered: string[], files: string[]): string[] {
  const bad: string[] = [];
  const reg = new Set(registered);
  for (const f of files) if (!reg.has(f)) bad.push(`${f}: 未在 DESKTOP_RAIL_ALIGNMENT 登记`);
  for (const f of reg) if (!files.includes(f)) bad.push(`${f}: 登记了但不在行条文件集合里`);
  return bad;
}

/**
 * 判据 F：从 `Composer.tsx` 的 `railSlots` 注册表反查**真正被挂载的行条组件**。
 *
 * 上一版只反查「已经 import './railRow' 的文件」，于是新增一个纯手写
 * `<div className="px-3">` 的行条并挂进 railSlots 时，门禁全绿放行（审核指出的双向盲区）。
 * 现在改成从行条栈注册表正向推导：`slot('id', cond && <Foo />)` → `Foo` → 其 import
 * 路径（或同文件内定义的组件）→ 文件必须是登记文件。
 *
 * 二审补面：**未解析出组件文件不再静默跳过**（内联箭头函数行条 / 非 `./` 相对导入都会
 * 被记为 `unresolved`），并额外要求「`slot(` 调用数 === 登记表 headerRows 之和」，
 * 把挂载槽位与 `<RailHeaderRow` 实例数锁成 1:1 双射。
 */
export interface RailSlotsInfo {
  /** 注册表里的槽位 id（顺序即渲染顺序）。 */
  ids: string[];
  /** 解析出的行条文件名（相对 components/，去扩展名冲突后去重排序）。 */
  files: string[];
  /** 挂进注册表但**无法解析到行条文件**的组件名（内联组件 / 非相对导入）。 */
  unresolved: string[];
}

export function railSlotsInfo(src: string): RailSlotsInfo {
  const declStart = src.indexOf('const railSlots: RailSlot[] = buildDesktopRailSlots({');
  let body = '';
  let ids: string[] = [];
  if (declStart >= 0) {
    const end = src.indexOf('\n  });', declStart);
    body = src.slice(declStart, end < 0 ? undefined : end);
    ids = [...body.matchAll(/^\s{4}([a-z]+):/gm)].map((m) => m[1]!);
  } else {
    const start = src.indexOf('const railSlots: RailSlot[] = [');
    if (start < 0) return { ids: [], files: [], unresolved: [] };
    const end = src.indexOf('\n  ];', start);
    body = src.slice(start, end < 0 ? undefined : end);
    ids = [...body.matchAll(/\bslot\('([a-z]+)'/g)].map((m) => m[1]!);
  }
  const names = new Set([...body.matchAll(/<([A-Z][A-Za-z0-9_]*)/g)].map((m) => m[1]!));
  const imports = [...src.matchAll(/import\s+([^;']+?)\s+from\s+'([^']+)';/g)].map((m) => ({
    clause: m[1]!,
    path: m[2]!,
  }));
  const files: string[] = [];
  const unresolved: string[] = [];
  for (const name of names) {
    if (new RegExp(`(?:^|\\n)(?:export )?(?:default )?function ${name}\\b`).test(src)) {
      files.push('Composer.tsx');
      continue;
    }
    const imp = imports.find((i) => new RegExp(`\\b${name}\\b`).test(i.clause) && i.path.startsWith('./'));
    if (!imp) {
      unresolved.push(name);
      continue;
    }
    files.push(`${imp.path.replace(/^\.\//, '')}.tsx`);
  }
  return { ids, files: [...new Set(files)].sort(), unresolved };
}

/** 便捷包装：只取解析出的行条文件（供集合比对）。 */
export function mountedRailFiles(src: string): string[] {
  return railSlotsInfo(src).files;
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
  const registered = new Set(DESKTOP_RAIL_ALIGNMENT.map((s) => `${COMPONENT_DIR}${s.file}`));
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

  it('行条文件不再手写几何字面量，也不自己造折叠箭头', () => {
    const files = Object.fromEntries([...DESKTOP_RAIL_FILES, ROW_PRIMITIVES, ROW_LAYOUT].map((f) => [f, read(f)]));
    expect(railGeometryLiteralViolations(files)).toEqual([]);
    // 真源侧必须仍然持有这些字面量，否则上面的「不在行条里」是假绿。
    const shell = read(ROW_PRIMITIVES);
    expect(shell).toContain('export function RailHeaderRow');
    expect(shell).toContain('export function RailRow');
    expect(read(ROW_LAYOUT)).toContain("'relative flex items-center gap-2 py-1.5 pl-3 pr-8'");
    expect(read(ROW_LAYOUT)).toContain("'pl-9 pr-8'");
  });

  it('类别 chip 不得复用 disabled 灰底（rounded-full bg-bg-active）', () => {
    const files = Object.fromEntries(DESKTOP_RAIL_FILES.map((f) => [f, read(f)]));
    expect(railKindChipViolations(files)).toEqual([]);
  });

  it('登记表每个字段都被真实消费（headerRows / interactive / subRows / dismissible / trail）', () => {
    const files = Object.fromEntries(DESKTOP_RAIL_FILES.map((f) => [f, read(f)]));
    expect(registryFieldViolations(DESKTOP_RAIL_ALIGNMENT, files)).toEqual([]);
  });

  it('railSlots 实际挂载的行条文件 === 登记集合，且槽位与 headerRows 严格 1:1', () => {
    const info = railSlotsInfo(read('src/renderer/src/components/Composer.tsx'));
    // 没有任何「解析不到文件」的挂载槽（内联箭头函数行条 / 非相对导入一律违规）
    expect(info.unresolved, '存在无法反查到行条文件的挂载组件').toEqual([]);
    // 槽位总数 === 登记表 <RailHeaderRow 实例总数（12 === 12）
    const headerTotal = DESKTOP_RAIL_ALIGNMENT.reduce((n, s) => n + s.headerRows, 0);
    expect(info.ids.length, `注册表槽位数 ${info.ids.length} 应与登记表 headerRows 之和 ${headerTotal} 相等`).toBe(
      headerTotal,
    );
    const registered = DESKTOP_RAIL_ALIGNMENT.map((s) => s.file).sort();
    // 挂载文件集合与登记集合必须完全一致（双向）
    expect(info.files).toEqual(registered.filter((f) => info.files.includes(f)));
    for (const f of info.files) expect(registered, `挂载了未登记的行条：${f}`).toContain(f);
    for (const f of registered) expect(info.files, `登记了但没被挂载：${f}`).toContain(f);
  });

  it('反例自检：只留 import / 手写几何 / 自造箭头 / 灰底 chip / 字段撒谎都必须红', () => {
    const base = read('src/renderer/src/components/ChangesBar.tsx');
    expect(railShellViolations({ 'src/renderer/src/components/X.tsx': 'export const a = 1;' }).length).toBeGreaterThan(0);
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
      railGeometryLiteralViolations({
        'src/renderer/src/components/X.tsx': "<div className='pl-9 pr-8' />",
      }).length,
    ).toBeGreaterThan(0);
    expect(
      railGeometryLiteralViolations({
        'src/renderer/src/components/X.tsx': "import { ChevronRight } from 'lucide-react';",
      }).length,
    ).toBeGreaterThan(0);
    expect(
      railKindChipViolations({
        'src/renderer/src/components/X.tsx': '<span className="rounded-full bg-bg-active px-1.5 text-[10px] text-ink-faint" />',
      }).length,
    ).toBeGreaterThan(0);
    expect(registryCoverageViolations(['a.tsx'], ['a.tsx', 'b.tsx']).length).toBeGreaterThan(0);

    // 字段撒谎：把 headerRows 改成 2 必须红
    const files = Object.fromEntries(DESKTOP_RAIL_FILES.map((f) => [f, read(f)]));
    expect(
      registryFieldViolations(
        DESKTOP_RAIL_ALIGNMENT.map((s) =>
          s.file === 'ChangesBar.tsx' ? { ...s, headerRows: 2 } : s,
        ),
        files,
      ).length,
    ).toBeGreaterThan(0);
    // 字段撒谎：把 dismissible 改成 true 必须红
    expect(
      registryFieldViolations(
        DESKTOP_RAIL_ALIGNMENT.map((s) =>
          s.file === 'CronRail.tsx' ? { ...s, dismissible: true } : s,
        ),
        files,
      ).length,
    ).toBeGreaterThan(0);
  });

  it('railSlotsInfo 能从注册表正向推导，且不放过内联/非相对导入（盲区回归锚点）', () => {
    const fake = [
      'const railSlots: RailSlot[] = [',
      "  slot('a', cond && <ChangesBar x={1} />),",
      "  slot('b', cond && <PlanWidget />),",
      "  slot('c', cond && <SharedRail />),",
      '];',
      "import ChangesBar from './ChangesBar';",
      "import PlanWidget from './PlanWidget';",
      "import SharedRail from '@shared-ui/components/SharedRail';",
      'function LocalRail(): JSX.Element { return <div />; }',
    ].join('\n');
    const info = railSlotsInfo(fake);
    expect(info.ids).toEqual(['a', 'b', 'c']);
    expect(info.files).toEqual(['ChangesBar.tsx', 'PlanWidget.tsx']);
    // 非相对导入必须被记为未解析，绝不静默跳过
    expect(info.unresolved).toEqual(['SharedRail']);
    expect(railSlotsInfo('const x = 1;').ids).toEqual([]);
    // 内联组件（无同名 import）同样算未解析
    const inline = "const railSlots: RailSlot[] = [\n  slot('a', cond && <InlineRail />),\n];";
    expect(railSlotsInfo(inline).unresolved).toEqual(['InlineRail']);
  });

  it('所有 import 行壳原语的组件必须登记', () => {
    expect(unregisteredRailImporters()).toEqual([]);
  });

  it('登记表与行条文件集合一致', () => {
    expect(
      registryCoverageViolations(
        DESKTOP_RAIL_ALIGNMENT.map((s) => s.file),
        DESKTOP_RAIL_FILES.map((f) => f.replace(COMPONENT_DIR, '')),
      ),
    ).toEqual([]);
  });

  it('桌面类别图标同样纯净化不叠星轨（WorktreeMergeBar，契约 49 方案 A）', () => {
    expect(
      orbitIconViolations({
        'src/renderer/src/components/WorktreeMergeBar.tsx': read('src/renderer/src/components/WorktreeMergeBar.tsx'),
      }),
    ).toEqual([]);
  });
});
