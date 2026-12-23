/**
 * dsh agent preset 的**展示名与描述**单一真源（仅展示，绝不参与路由/校验）。
 *
 * 为什么必须有这一层：dsh 内置的四档 preset（`standard` / `ptc` / `minimal` /
 * `cordis`）在自己的 `*.patch.yml` 里**不写 `name`/`description`** —— 它们由 dsh
 * 客户端包按内置 id 查本地化字典（见 deepseek-harness 的
 * `packages/preset/agent-preset-registry/src/display.ts` 的 `BUILT_IN_PRESET_KEYS`，
 * 文案实体在 `packages/client/ui-agent-preset/src/client/locales.ts`）。那份文案
 * **不进 `agentPresets/list` 的 roster**，本程序读不到 —— 若不做这一层，UI 的
 * `p.label ?? p.id` 会回落成裸 id（胶囊上显示 `ptc` / `cordis`），用户在选模式时
 * 完全看不出这两档是什么，而它们的工具面差异极大（ptc 只有 `run_code`；cordis 多
 * 一套写插件的工具）。
 *
 * **口径与 dsh 的 display.ts 逐条对齐**（这是契约，不是巧合）：
 *   · roster 项**自带** name/description（用户/插件自建的 preset）→ 用其自带值，
 *     **绝不翻译**（那是用户写的字，替它换语言是篡改）；
 *   · 4 个内置 id 且 roster **未**发布 name → 用本文件的字典；
 *   · 其余（未知 id / 自建但没写 name）→ 回落 id。
 *
 * 放 `@shared` 而非两端各写一份：桌面渲染层与手机端共用同一份字典，避免「同一个
 * 模式两端叫法不同」（本仓有硬规则：能用共享件的一律不许手写第二遍）。
 * 两端 i18n 键与 `mobile/src/i18n/{zh,en}.ts` 的 `agentPresetStandard/Minimal` 同源
 * 同值 —— 那对键是**赛马面板**（硬编码两项）的历史消费点，保留不动。
 */

/** 本程序支持的语言（与两端 i18n 的 `Lang` / `MobileLocale` 同域）。 */
export type DshPresetLang = 'zh' | 'en';

/** 一档内置 preset 的展示文案。 */
interface DshBuiltInPresetCopy {
  /** 中文展示名。 */
  zh: string;
  /** 英文展示名。 */
  en: string;
  /** 中文一句话描述（说清「和标准模式差在哪」，这是用户选模式时唯一的信息面）。 */
  zhDesc: string;
  /** 英文一句话描述。 */
  enDesc: string;
}

/**
 * 四个内置 preset 的文案表。键 = `agentPresets/list` 里的 preset id（**逐字**）。
 *
 * 文案口径照 dsh 自家的说法翻译（不是自创）：ptc 强调「同标准模式能力、但适合
 * 批量调工具再汇总」；cordis（创造模式）强调「用对话定制 dsh、写插件、组合出
 * 自己的模式」；minimal 强调「只有终端工具」。描述里**刻意写明差异点**（工具面），
 * 因为用户真正的决策依据是「这档能不能干活」。
 */
const BUILT_IN_COPY: Record<string, DshBuiltInPresetCopy> = {
  standard: {
    zh: '标准模式',
    en: 'Standard',
    zhDesc: '处理代码、文件和资料，适合大多数任务：检索、编辑、终端、子代理等工具按需使用。',
    enDesc: 'Work with code, files and information. Suits most tasks: search, edit, terminal and subagent tools are used as needed.',
  },
  chat: {
    zh: '聊天模式',
    en: 'Chat mode',
    zhDesc: '接近 DeepSeek 网页端的对话体验：按需联网搜索、阅读链接后作答。不读写文件，也不运行命令。',
    enDesc: 'A conversation close to DeepSeek Chat on the web. It searches the web and reads links as needed, and does not read or change files or run commands.',
  },
  ptc: {
    zh: 'PTC 模式',
    en: 'PTC',
    zhDesc: '包含标准模式的全部能力，但模型改为「写一段程序批量调用工具」，更适合批量操作后筛选、汇总、统计的任务。',
    enDesc: 'Every Standard capability, but the model writes one program that calls tools in batches — better for bulk work you then filter, count or summarize.',
  },
  minimal: {
    zh: '极简模式',
    en: 'Minimal',
    zhDesc: '模型只能使用终端工具完成任务（无文件检索、无待办、无子代理、无上下文压缩），适合测试与对比基础表现。',
    enDesc: 'The model gets a terminal tool only — no file search, todos, subagents or compaction. Useful for testing and comparing basic behaviour.',
  },
  cordis: {
    zh: '创造模式',
    en: 'Creator',
    zhDesc: '在标准模式之上增加插件工具：可让模型编写插件为 dsh 添加功能或界面，也能组合工具与提示词做出自己的模式。',
    enDesc: 'Standard plus plugin tooling: let the model write plugins that add features or UI, or compose tools and prompts into your own mode.',
  },
};

/** 一个 preset 的展示面（`label` 永不为空 —— 查不到就回落 id）。 */
export interface DshPresetDisplay {
  /** 展示名：roster 自带 > 内置字典 > id。 */
  label: string;
  /** 一句话描述：roster 自带 > 内置字典 > undefined（**不编造**）。 */
  description?: string;
}

/** roster 项的最小读取面（`DshAgentPresetEntry` 与手机端镜像都可直接传入）。 */
export interface DshPresetSource {
  id: string;
  /** 引擎给的展示名（内置 preset 恒缺省；用户自建 preset 有）。 */
  label?: string;
  /** 引擎给的描述（同上）。 */
  description?: string;
}

/**
 * 解析一个 preset 的展示名与描述。
 *
 * **判据顺序是本函数唯一容易出错的地方**，故写明：roster 的 `label` 为空**或逐字
 * 等于 id** 时都视为「引擎没给名字」—— dsh 侧 `parseAgentPresets` 已经把
 * 「name === id」归一成 `label: undefined`，但手机端镜像/历史数据可能没归一，
 * 故此处再判一次（多一层不变量，代价是两次字符串比较）。
 *
 * @param preset roster 项。
 * @param lang 语言。
 * @returns 展示名（恒非空）与可选描述。
 */
export function dshPresetDisplay(preset: DshPresetSource, lang: DshPresetLang): DshPresetDisplay {
  const given = preset.label && preset.label !== preset.id ? preset.label : undefined;
  const copy = BUILT_IN_COPY[preset.id];
  // 自带 name 的（用户/插件自建）**一律用其自带值**，连描述也只用它自己给的 ——
  // 不给内置字典，否则自建 preset 会被误挂上内置文案。
  if (given) {
    return { label: given, ...(preset.description ? { description: preset.description } : {}) };
  }
  if (copy) {
    return {
      label: lang === 'en' ? copy.en : copy.zh,
      // roster 若意外带了描述（内置项理论上没有），仍以引擎给的为准。
      description: preset.description ?? (lang === 'en' ? copy.enDesc : copy.zhDesc),
    };
  }
  return { label: preset.id, ...(preset.description ? { description: preset.description } : {}) };
}

/** 只取展示名（`p.label ?? p.id` 的替换点，语义完全相同但内置项不再回落裸 id）。 */
export function dshPresetLabel(preset: DshPresetSource, lang: DshPresetLang): string {
  return dshPresetDisplay(preset, lang).label;
}

/** 该 preset 是否是本程序认识的内置档（用于「要不要显示描述」这类判断）。 */
export function isBuiltInDshPreset(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(BUILT_IN_COPY, id);
}

/** 解析生效 preset 所需的最小 roster 读取面。 */
export interface DshPresetChoice {
  id: string;
  /** 引擎侧标记的默认项（`agentPresets/list` 的 `isDefault`）。 */
  isDefault?: boolean;
}

/**
 * 解析**实际会生效**的 preset id —— 显示与提交必须共用本函数的结果。
 *
 * 判据（顺序即契约，别就地另写一份）：
 *   1. `configured` **在 roster 里** → 用它（用户手选 / 编辑既有值 / 设置默认值
 *      都由此一路进入；目录后到也绝不覆盖它）；
 *   2. 否则 roster 的 `isDefault` 项；
 *   3. 否则 roster 首项；
 *   4. roster 为空（目录未到 / 拉取失败 / 引擎无 preset）→ `undefined`
 *      （= 不带该字段，由主进程回退链决定，**绝不编造 id**）。
 *
 * 为什么 configured 不在 roster 时不能直接返回它：主进程/dsh 侧会因
 * `agent-preset/not-found` 降级重建会话，UI 若继续显示那个失效值就是撒谎；
 * 这里与降级后的实际结果对齐。
 *
 * @param presets `agentPresets/list`（`DshCatalog.presets` / 手机端镜像均可）。
 * @param configured 已配置的 preset id（用户手选、任务既有值或设置默认值）。
 * @returns 生效 preset id；无可用 roster 时为 `undefined`。
 */
export function resolveEffectiveDshPreset(
  presets: readonly DshPresetChoice[] | null | undefined,
  configured: string | undefined,
): string | undefined {
  if (!presets || presets.length === 0) return undefined;
  if (configured && presets.some((p) => p.id === configured)) return configured;
  return presets.find((p) => p.isDefault)?.id ?? presets[0]?.id;
}

/**
 * `agentPresets/list` 不可得时的静态兜底清单单一真源。
 *
 * 选 `standard` / `minimal` 是因为这两档为 dsh 内置且 web bundle 必带；仅用于防止新建页/设置页下拉空置，
 * 若用户环境实际不可用，适配器 `agent-preset/not-found` 会降级为不带 preset 重建（不会卡住建会话）。
 * **不带 `label`**：展示名与描述统一由本文件字典按 id 解析，避免中文界面兜底路径显示英文。
 * 每次返回新数组，避免调用方误改共享实例。
 */
export function createDshStaticPresetFallback(): Array<{ id: string }> {
  return [{ id: 'standard' }, { id: 'minimal' }];
}
