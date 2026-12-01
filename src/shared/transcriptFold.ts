/**
 * transcriptFold — 「详细过程（CLI 风格）」折叠策略唯一真源（双端共用）。
 *
 * 现状的折叠是五层各自 `useState(false)` 叠出来的（Worked for / 活动窗 3 行视窗 /
 * 完成摘要 / 思考块 / 命令卡·编辑卡）。详细档**不重做界面**，只把这几层的**默认值**
 * 统一改由本模块决定；每一层仍保留自己的用户覆盖（`open = userOpen ?? defaults.xxx`），
 * 所以手动折叠能力天然保留，且用户没点过的节点在设置或 Ctrl+O 切换后立即跟随新默认值。
 *
 * 标准档取值必须与改造前逐项一致（默认行为零变化）：
 * - L1 Worked for：折叠
 * - L2a 活动窗：3 行视窗（契约 560）
 * - L2b 完成时：播 220ms 阻尼收拢，摘要折叠
 * - L3 思考：折叠（限高沿用 120px / 288px）
 * - L4 命令卡 / 编辑卡：折叠
 *
 * 纯函数模块：只依赖 `@shared/domain/engine` 的类型与引擎校验，不依赖 react / DOM / node
 * （`src/shared/` 守门规则）。端内不得各写一份判据（契约 202）。
 */
import { type EngineId, type PartialEngineMap, normalizeEngineId } from './domain/engine';

/** 折叠档位：standard = 现状（逐层折叠）；verbose = 详细过程（逐层默认展开）。 */
export type FoldProfile = 'standard' | 'verbose';

/** 端别：详细档的思考正文限高不同（桌面 20 行 / 手机 10 行）。 */
export type FoldPlatform = 'desktop' | 'mobile';

/** 各层默认值（供 Context / 渲染上下文注入）。 */
export interface FoldDefaults {
  /** 当前档位（便于叶子按档位做少量补充判断）。 */
  profile: FoldProfile;
  /** L1 Worked for（含任务链外层）默认展开。 */
  workedOpen: boolean;
  /** L2a 活动窗可见行数：标准 3；详细 Infinity（全量逐行，不封顶也不加顶部渐隐）。 */
  activityWindowRows: number;
  /** L2b 完成时是否播 220ms 阻尼收拢：标准 true；详细 false（直接落定摘要，不播动画）。 */
  settleCollapse: boolean;
  /** L2b 完成后的组摘要默认展开。 */
  toolSummaryOpen: boolean;
  /** L3 思考块默认展开。 */
  thinkingOpen: boolean;
  /** L3 详细档思考正文限高行数（桌面 20 / 手机 10）；标准档 undefined = 沿用现有 120px / 288px。 */
  thinkingMaxLines?: number;
  /** L4 ShellCard / EditCard 默认展开。 */
  cardOpen: boolean;
}

/** 详细档思考正文限高行数（双端分设；手机屏小，行数更少）。 */
export const VERBOSE_THINKING_MAX_LINES = { desktop: 20, mobile: 10 } as const;

/** 标准档活动窗行数封顶（契约 560 的 3 行视窗）。 */
const STANDARD_ACTIVITY_WINDOW_ROWS = 3;

/** 按档位 × 端别派生各层默认值。标准档的每一项都与改造前一致。 */
export function foldDefaults(profile: FoldProfile, platform: FoldPlatform): FoldDefaults {
  if (profile === 'verbose') {
    return {
      profile,
      workedOpen: true,
      activityWindowRows: Number.POSITIVE_INFINITY,
      settleCollapse: false,
      toolSummaryOpen: true,
      thinkingOpen: true,
      thinkingMaxLines: VERBOSE_THINKING_MAX_LINES[platform],
      cardOpen: true,
    };
  }
  return {
    profile,
    workedOpen: false,
    activityWindowRows: STANDARD_ACTIVITY_WINDOW_ROWS,
    settleCollapse: true,
    toolSummaryOpen: false,
    thinkingOpen: false,
    // 标准档不传限高：ThinkingRevealWindow 保持既有 120px（流式）/ 288px（终态）。
    cardOpen: false,
  };
}

/** 标准档桌面默认（Context 缺省值；未注入 Provider 的宿主 —— 子代理转录 —— 恒用此值）。 */
export const STANDARD_FOLD_DEFAULTS_DESKTOP: FoldDefaults = foldDefaults('standard', 'desktop');

/** 该引擎在设置里是否开启详细过程（缺省/非法/未知一律 false = 标准折叠）。 */
export function isVerboseEnabled(map: PartialEngineMap<boolean> | undefined, engine: string | undefined): boolean {
  if (!map || !engine) return false;
  const id = normalizeEngineId(engine);
  if (!id) return false;
  return (map as Readonly<Record<string, boolean | undefined>>)[id] === true;
}

/** 解析生效档位：会话级临时覆盖（Ctrl+O，只存内存）优先于设置里的按引擎开关。 */
export function resolveFoldProfile(
  map: PartialEngineMap<boolean> | undefined,
  engine: string | undefined,
  sessionOverride?: FoldProfile,
): FoldProfile {
  if (sessionOverride) return sessionOverride;
  return isVerboseEnabled(map, engine) ? 'verbose' : 'standard';
}

/** 「全部引擎」总开关的展示态：全开为开、全关为关、部分开显示为关（另有 N/M 小字）。 */
export function verboseMasterState(
  map: PartialEngineMap<boolean> | undefined,
  engines: readonly string[],
): { on: number; total: number; all: boolean } {
  const total = engines.length;
  let on = 0;
  for (const engine of engines) {
    if (isVerboseEnabled(map, engine)) on += 1;
  }
  return { on, total, all: total > 0 && on === total };
}

/** 按引擎布尔表消毒（设置落盘 / 远程补丁共用）：
 *  - 只接受普通对象（数组/null/标量一律视为非法 → undefined）；
 *  - 键必须是**当前在册**引擎（退役 id 归一后判定），未知键丢弃；
 *  - 值必须是 boolean，非 boolean 丢弃；
 *  - 全部非法时返回 undefined（调用方据此「不写盘」，避免留下空对象假状态）。 */
export function sanitizeVerboseTranscriptMap(raw: unknown): PartialEngineMap<boolean> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: PartialEngineMap<boolean> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'boolean') continue;
    const id = normalizeEngineId(key);
    if (!id) continue;
    out[id] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 「全部引擎」总开关的写入值（只是 UI 动作：把所有引擎一起写成 true / false）。 */
export function setAllVerbose(engines: readonly string[], on: boolean): PartialEngineMap<boolean> {
  const out: PartialEngineMap<boolean> = {};
  for (const engine of engines) {
    const id: EngineId | undefined = normalizeEngineId(engine);
    if (id) out[id] = on;
  }
  return out;
}
