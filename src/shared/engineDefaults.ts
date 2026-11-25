/**
 * engineDefaults（每引擎新会话默认模型/思考深度/系统提示词）patch 合并 —— 纯函数，
 * 桌面 IPC 与远程 RPC（手机端设置页）共用同一套「显式清空」口径。
 *
 * 语义（与设置页控件一一对应）：
 * - 未提供的字段（undefined / 键缺失）：保持原值。注意 JSON 序列化会丢弃 undefined 键，
 *   所以远程端「想清空」绝不能靠 undefined 表达，否则服务端会当作「未提供」保留旧值，
 *   用户侧表现为「改回跟随默认又弹回去」；
 * - 显式空值（'' / null / 纯空白串）：删除该字段 = 回落引擎自身默认；
 * - 条目清空后整条移除，不落空对象（同 settings.ts sanitizeEngineDefaults 口径）。
 */

import { ENGINE_LABELS, type AppSettings, type EngineDefaults, type EngineId, type PartialEngineMap } from './types';

const UNSAFE_REGISTRY_CHARS_RE = /[\s"'`\\<>|;&$^!\u0000-\u001f\u007f]/;

/**
 * 引擎更新独立 npm registry 消毒（SettingsStore.migrate 与 set 共用单一真源）：
 * - 只接受 `http://` 或 `https://` URL，剥除尾斜杠；
 * - 拒绝空白/引号/shell 元字符/控制字符/userinfo/query/hash 与其他 scheme；
 * - 非法或空白一律收敛为 `''`（跟随 npm 自身配置）。
 */
export function sanitizeEngineUpdateRegistry(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || UNSAFE_REGISTRY_CHARS_RE.test(trimmed)) return '';
  if (!/^https?:\/\//i.test(trimmed)) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) return '';
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return '';
  return trimmed.replace(/^https?:/i, (scheme) => scheme.toLowerCase()).replace(/\/+$/, '');
}

/** 从 registry URL 提取用于界面行内/提示展示的 host（含非默认端口）。 */
export function registryHost(registry: string | undefined): string | undefined {
  const clean = sanitizeEngineUpdateRegistry(registry);
  if (!clean) return undefined;
  try {
    return new URL(clean).host || undefined;
  } catch {
    return undefined;
  }
}

type CliPathKey = 'claudeCliPath' | 'dshCliPath' | 'dshSourceDir' | 'piCliPath' | 'antigravityCliPath';
type CliSettings = Pick<AppSettings, CliPathKey | 'antigravityAutoSwitch' | 'engineUpdateRegistry'>;

export function sanitizeCliSettings(source: Record<string, unknown>, defaults: CliSettings): CliSettings {
  const keys: CliPathKey[] = ['claudeCliPath', 'dshCliPath', 'dshSourceDir', 'piCliPath', 'antigravityCliPath'];
  return {
    ...Object.fromEntries(keys.map((key) => [key, typeof source[key] === 'string' ? source[key] : defaults[key]])) as CliSettings,
    antigravityAutoSwitch: typeof source.antigravityAutoSwitch === 'boolean' ? source.antigravityAutoSwitch : defaults.antigravityAutoSwitch,
    engineUpdateRegistry:
      source.engineUpdateRegistry !== undefined
        ? sanitizeEngineUpdateRegistry(source.engineUpdateRegistry)
        : sanitizeEngineUpdateRegistry(defaults.engineUpdateRegistry),
  };
}

export type EngineDefaultsMap = PartialEngineMap<EngineDefaults>;

/** 字段长度上限（远程提交侧的防滥用约束；超长截断而非丢弃）。 */
const FIELD_LIMITS: Array<[keyof EngineDefaults, number]> = [
  ['modelId', 200],
  ['effort', 100],
  ['systemPrompt', 20_000],
  ['agentPreset', 64],
];

const KNOWN_ENGINE_IDS = Object.keys(ENGINE_LABELS) as EngineId[];

/** 合并一份 engineDefaults patch（按引擎维度，字段级覆盖）。非法 patch 保持原值。 */
export function mergeEngineDefaultsPatch(
  cur: EngineDefaultsMap | undefined,
  patch: unknown,
): EngineDefaultsMap | undefined {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return cur && Object.keys(cur).length ? { ...cur } : undefined;
  }
  const src = patch as Record<string, unknown>;
  const next: EngineDefaultsMap = { ...(cur ?? {}) };
  for (const id of KNOWN_ENGINE_IDS) {
    const raw = src[id];
    if (raw === undefined) continue;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry: EngineDefaults = { ...(next[id] ?? {}) };
    const fields = raw as Record<string, unknown>;
    for (const [field, max] of FIELD_LIMITS) {
      const v = fields[field];
      if (v === undefined) continue;
      if (v === null || (typeof v === 'string' && v.trim() === '')) {
        delete entry[field];
        continue;
      }
      // 存值统一 trim：与 settings.ts 的 sanitizeEngineDefaults 同口径。
      // 不 trim 会让 ' minimal ' 这类带空白值原样落盘并直达引擎调用
      //（dsh 的 session/create 收到它 → agent-preset/not-found → 白降级重建）。
      if (typeof v === 'string') entry[field] = v.trim().slice(0, max);
    }
    // keep 检查必须覆盖全部字段：只配 agentPreset（不配模型/深度）的条目
    // 若漏在这里会被整条删除 → 用户「设了不生效」且无任何报错。
    if (entry.modelId || entry.effort || entry.systemPrompt || entry.agentPreset) next[id] = entry;
    else delete next[id];
  }
  return Object.keys(next).length ? next : undefined;
}
