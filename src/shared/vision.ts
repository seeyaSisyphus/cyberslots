/**
 * vision — 视觉 MCP（Vision Bridge）共享纯函数与默认值。
 * 无 Electron / Node 依赖：模型名单匹配、baseUrl 归一、默认配置。
 *
 * 设计原则：全按用户配置执行 —— 引擎 + 模型名单由用户显式指定，
 * 本模块不做任何模型能力自动猜测（catalog input_modalities 只作
 * 设置页可选提示，不参与运行时判定）。
 */

import type { VisionSettings, VisionTarget } from './types';

/** 视觉端点与模型名默认均为空 —— 完全由用户在设置页填写，不写死任何厂商。 */
export const DEFAULT_VISION_BASE_URL = '';
export const DEFAULT_VISION_MODEL = '';
export const DEFAULT_VISION_TIMEOUT_MS = 30_000;
/** 会话级转写发送等待上限（默认 90s）：单次 30s + 重试 1 次最坏 60s，再加分块
  * map-reduce 的多波次开销 —— 45s 时代的默认值在「单次超时 + 重试」路径上必然
  * 提前降级（重试还没跑完就被放弃），且慢端点上大图分块实测 60–70s。 */
export const DEFAULT_VISION_DEADLINE_MS = 90_000;
export const DEFAULT_VISION_MAX_SIDE = 2048;
/** 单次转写最大输出 token。8192 是 OpenAI 兼容视觉端点最常见的合法输出上界
 *  （再高部分端点 400 拒收）。max_tokens 只是上限、按实际输出计费，故默认
 *  拉满与上限同值 —— 描述越完整越好，不截断。 */
export const DEFAULT_VISION_MAX_TOKENS = 8192;
export const DEFAULT_VISION_MAX_CONCURRENT = 2;

/** 默认转写提示词：结构化输出 + 原文保留 + 防幻觉 + 装饰忽略。 */
export const DEFAULT_VISION_PROMPT = [
  '请描述这张图片的内容，遵守以下规则：',
  '1. 叙述用简洁中文；界面文字、报错信息、代码、命令、数字一律保持原文，不要翻译；',
  '2. 按下述结构输出（没有的项可省略）：',
  '   - 类型：截图 / 界面 / 图表 / 照片 / 其他',
  '   - 要点：3–6 条，概括图片内容与意图',
  '   - 文字：图中出现的全部文字逐字保留（报错、弹窗、按钮、菜单、代码、日志、表格中的数字）',
  '   - UI 状态：若为界面或截图，说明元素类型、大致位置、状态（按下/选中/禁用/开关）',
  '   - 布局与颜色：层级结构、配色、视觉重点',
  '3. 看不清或不确定的内容明确标注「看不清 / 不确定」，绝不猜测补全；',
  '4. 无关装饰（logo、广告、水印、留白）一句话带过即可。',
].join('\n');

/** 默认引擎目标：codex / claude / omp / dsh（antigravity 无注入面不纳入；kimi/opencode
 *  用户可按需添加；dsh 的 DeepSeek 模型为纯文本，图片一律转写）。空模型名单 = 该引擎全部模型。 */
export function defaultVisionTargets(): VisionTarget[] {
  return [
    { engine: 'codex', models: [], onError: 'note' },
    { engine: 'claude', models: [], onError: 'note' },
    { engine: 'omp', models: [], onError: 'note' },
    { engine: 'dsh', models: [], onError: 'note' },
  ];
}

export function defaultVisionSettings(): VisionSettings {
  return {
    enabled: false,
    baseUrl: DEFAULT_VISION_BASE_URL,
    apiKey: '',
    model: DEFAULT_VISION_MODEL,
    prompt: DEFAULT_VISION_PROMPT,
    timeoutMs: DEFAULT_VISION_TIMEOUT_MS,
    maxSide: DEFAULT_VISION_MAX_SIDE,
    maxTokens: DEFAULT_VISION_MAX_TOKENS,
    maxConcurrent: DEFAULT_VISION_MAX_CONCURRENT,
    queryConditioned: true,
    deadlineMs: DEFAULT_VISION_DEADLINE_MS,
    targets: defaultVisionTargets(),
  };
}

/** baseUrl 归一：去尾部斜杠；缺 /v1 自动补（OpenAI 兼容惯例）。
 *  空串返回空（调用方据此报「未配置」，绝不静默回落任何默认端点）。 */
export function normalizeVisionBaseUrl(url: string): string {
  const u = (url ?? '').trim().replace(/\/+$/, '');
  if (!u) return '';
  if (/\/v1$/i.test(u)) return u;
  return `${u}/v1`;
}

/** 单模式匹配：`*` 通配任意字符（大小写不敏感），其余按子串包含匹配。
 *  opencode/omp/kimi 等引擎的模型 ID 形如 `providerID/modelID`（如
 *  `gateway/deepseek-v4`、`trae/glm-5.2`），`provider/` 前缀不作为模型名本身
 *  参与匹配：`deepseek-*` 对 `gateway/deepseek-v4` 同样命中。
 *  空/空白模式永不命中（避免误伤全部模型）。 */
export function matchVisionModel(pattern: string, modelId: string): boolean {
  const p = (pattern ?? '').trim().toLowerCase();
  const m = (modelId ?? '').trim().toLowerCase();
  if (!p || !m) return false;
  // 完整 ID + 去前缀的裸模型名（最后一个 `/` 之后）都作为匹配候选。
  const candidates = m.includes('/') ? [m, m.slice(m.lastIndexOf('/') + 1)] : [m];
  const matchId = (id: string): boolean => {
    if (!p.includes('*')) return id.includes(p);
    const esc = p
      .split('*')
      .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*');
    return new RegExp(`^${esc}$`).test(id);
  };
  return candidates.some(matchId);
}

/** 生效的发送等待上限：max(用户配置 deadlineMs, 2×timeoutMs)。
 *  下限保证「单次超时 + 自动重试 1 次」的完整重试链总能跑完（VisionService
 *  doFetch 最坏 2×timeoutMs）—— 配置 deadlineMs 低于 2×timeoutMs 时重试
 *  必然被中途放弃，属配置自相矛盾，此处静默抬底而非报错。 */
export function effectiveVisionDeadlineMs(cfg: Pick<VisionSettings, 'deadlineMs' | 'timeoutMs'>): number {
  return Math.max(cfg.deadlineMs, cfg.timeoutMs * 2);
}

/** 运行时判定：视觉转写是否对「引擎 + 模型」生效。
 *  总开关关 → 否；引擎无目标条目 → 否；模型名单空 = 该引擎全部模型命中；
 *  否则任一模式命中即生效。 */
export function isVisionTarget(
  cfg: Pick<VisionSettings, 'enabled' | 'targets'>,
  engine: string,
  modelId: string,
): boolean {
  if (!cfg.enabled) return false;
  const target = cfg.targets.find((t) => t.engine === engine);
  if (!target) return false;
  if (!target.models.length) return true;
  return target.models.some((p) => matchVisionModel(p, modelId));
}
