import type { AppSettings } from './types';

/** 隐藏黑名单字段（`AppSettings` 的键；手机 `PublicSettings` 投影同形同值域）。 */
export type HiddenModelField = Extract<
  keyof AppSettings,
  | 'kimiHiddenModels'
  | 'dshHiddenModels'
  | 'codexHiddenModels'
  | 'antigravityHiddenModels'
  | 'opencodeHiddenModels'
  | 'ompHiddenModels'
  | 'piHiddenModels'
>;

export type HiddenModelsDeltaField = `${HiddenModelField}Delta`;

/** 黑名单的可读字段面：桌面 `AppSettings` 与手机 `PublicSettings` 都结构满足。 */
export type HiddenModelSettings = Readonly<Partial<Record<HiddenModelField, readonly string[]>>>;

/** 「模型展示管理」的引擎规格（读字段 / 增量写字段）。 */
export interface ModelVisibilitySpec {
  field: HiddenModelField;
  deltaField: HiddenModelsDeltaField;
  legacyDeltaField?: 'ompRpcHiddenModelsDelta';
}
