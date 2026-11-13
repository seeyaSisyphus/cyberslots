/**
 * qoderSessionState — Qoder 会话状态解析与 ACP mode/权限映射（纯函数，P3 第四刀之二）。
 *
 * 从 `QoderAdapter` 搬出两部分：
 *   · 会话状态投影：`session/new|load` 响应里的 sessionId / models / modes / configOptions，
 *     以及「会话实际落在 plan 档时同步本地状态」的判定（resume 进计划态不能显示成非计划）；
 *   · ACP mode id ↔ 本地权限档映射（`plan` / `bypass|yolo|danger` / `auto|accept|don't ask|allow`
 *     / `default|ask|manual|normal`）与 configOptions 解析（分组/平铺两种 options 形态）。
 *
 * 为什么值得抽：qoder 是最后接入的引擎、单测最薄，而这几条映射决定「plan 显示对不对」
 * 与「权限档切没切」；搬成纯函数后每条分支都能单测，适配器只剩赋值与广播。
 */
import type { PermissionMode } from '@shared/types';

import { L } from '../../i18n';
import { isRecord, str } from './qoderProtocol';

/** 与 `QoderAdapter` 内部同名接口逐字一致（ACP 的 configOptions 是本地窄化形状）。 */
export interface SessionConfigOption {
  id: string;
  name: string;
  category?: string;
  type: 'select' | 'boolean';
  currentValue?: string | boolean;
  values?: string[];
}

/** ACP mode id → 本地权限档；`plan` 不映射（由 planActive 单独承载）。 */
export function permissionForModeId(id: string): PermissionMode | undefined {
  const s = id.toLowerCase();
  if (/plan/.test(s)) return undefined;
  if (/bypass|yolo|danger/.test(s)) return 'yolo';
  if (/auto|accept|dont.?ask|allow/.test(s)) return 'auto';
  if (/default|ask|manual|normal/.test(s)) return 'default';
  return undefined;
}

/** app 权限档 × plan 开关 → qodercli `--permission-mode` 值（与 ACP mode id 同词表）。 */
export function cliPermissionMode(planActive: boolean, mode: PermissionMode): string {
  if (planActive) return 'plan';
  if (mode === 'yolo') return 'bypass_permissions';
  if (mode === 'auto') return 'auto';
  return 'default';
}

function selectValues(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    // 分组形态 { group, name, options: [...] }；平铺形态 { value, name }。
    if (Array.isArray(item.options)) {
      for (const sub of item.options) {
        if (isRecord(sub) && typeof sub.value === 'string') out.push(sub.value);
      }
    } else if (typeof item.value === 'string') {
      out.push(item.value);
    }
  }
  return out;
}

export function parseConfigOptions(raw: unknown): SessionConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: SessionConfigOption[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = str(item.id);
    const name = str(item.name);
    if (!id || !name) continue;
    const type = item.type === 'boolean' ? 'boolean' : 'select';
    const category = str(item.category);
    if (type === 'boolean') {
      out.push({
        id,
        name,
        type,
        ...(category ? { category } : {}),
        currentValue: item.currentValue === true,
      });
      continue;
    }
    const values = selectValues(item.options);
    out.push({
      id,
      name,
      type,
      ...(category ? { category } : {}),
      ...(typeof item.currentValue === 'string' ? { currentValue: item.currentValue } : {}),
      ...(values.length ? { values } : {}),
    });
  }
  return out;
}

/** 从 ACP `availableModes` 里识别 plan 档 id（冷启动时尚未写回实例状态也适用）。 */
export function planModeIdOf(modes: readonly { id: string; name: string }[]): string | undefined {
  return modes.find((m) => m.id === 'plan' || /plan/i.test(m.name))?.id;
}

export interface QoderSessionStateInput {
  /** `session/new|load` 原始响应（未知形状按空对象处理）。 */
  res: unknown;
  fallbackSessionId: string | undefined;
  /** 历史/显式指定的 plan 档 mode id（缺省按解析后的 modes 自动推导）。 */
  planModeId?: string;
  /** 会话前的本地权限档（非 plan 模式下按 ACP mode 覆盖）。 */
  permissionMode: PermissionMode;
  /** 会话前的 plan 状态（当前 plan 判定会覆盖它）。 */
  planActive: boolean;
  /** 会话前/构造期模型与列表（响应不带 models 块时保持不变）。 */
  model: string;
  models: string[];
  /** 会话前/构造期 mode 状态（响应不带 modes 块时保持不变）。 */
  currentModeId: string;
  modes: Array<{ id: string; name: string }>;
}

export interface QoderSessionState {
  sessionId: string;
  /** 响应带了 models 块 → 模型列表为权威（之后不再被目录推断覆盖）。 */
  modelsAuthoritative: boolean;
  model: string;
  models: string[];
  currentModeId: string;
  modes: Array<{ id: string; name: string }>;
  configOptions: SessionConfigOption[];
  planActive: boolean;
  permissionMode: PermissionMode;
}

export function resolveQoderSessionState(input: QoderSessionStateInput): QoderSessionState {
  const rec = isRecord(input.res) ? input.res : {};
  const id = str(rec.sessionId) ?? input.fallbackSessionId;
  if (!id) {
    throw new Error(L('Qoder 会话未返回 id（协议异常）', 'Qoder did not return a session id (protocol error)'));
  }
  const models = isRecord(rec.models) ? rec.models : undefined;
  const advertised = models && Array.isArray(models.availableModels) ? models.availableModels : [];
  const parsedModels = advertised
    .map((m) => (isRecord(m) ? str(m.modelId) : undefined))
    .filter((m): m is string => !!m);
  const modes = isRecord(rec.modes) ? rec.modes : undefined;
  // 不带 modes 块时沿用会话前状态（与迁移前逐字一致；清空会让 plan 判定误跑）。
  const currentModeId = modes ? str(modes.currentModeId) ?? '' : input.currentModeId;
  const advertisedModes = modes && Array.isArray(modes.availableModes) ? modes.availableModes : [];
  const parsedModes = advertisedModes
    .map((m) =>
      isRecord(m) ? { id: str(m.id) ?? '', name: str(m.name) ?? str(m.id) ?? '' } : undefined,
    )
    .filter((m): m is { id: string; name: string } => !!m && !!m.id);
  const nextModes = modes ? parsedModes : input.modes;
  const planModeId = planModeIdOf(nextModes) ?? input.planModeId;
  const configOptions = parseConfigOptions(rec.configOptions);
  // 会话落在 plan 档 → planActive；否则清 plan 并按 ACP mode 映射权限档。
  let planActive = input.planActive;
  let permissionMode = input.permissionMode;
  if (currentModeId) {
    if (currentModeId === planModeId) {
      planActive = true;
    } else {
      planActive = false;
      const mapped = permissionForModeId(currentModeId);
      if (mapped) permissionMode = mapped;
    }
  }
  return {
    sessionId: id,
    modelsAuthoritative: models !== undefined,
    // 响应不带 models 块 → 模型与列表保持会话前状态（与迁移前逐字一致）。
    model: models ? str(models.currentModelId) ?? '' : input.model,
    models: models ? parsedModels : input.models,
    currentModeId,
    modes: nextModes,
    configOptions,
    planActive,
    permissionMode,
  };
}
