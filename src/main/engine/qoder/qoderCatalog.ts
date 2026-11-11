/**
 * qoderCatalog — Qoder ACP 模型目录的**进程级只读缓存**（探针写入，主进程各处读取）。
 *
 * 为什么需要单独一层：ACP 的模型目录只在 `session/new` 里出现，而设置页/赛马面板/
 * 手机端在**没有活会话**时也需要它。探针（`qoderCatalogProbe`）起一个短命 ACP
 * 会话拉取一次，本模块只做按 CLI 身份隔离的缓存与投影 —— 不 spawn、不读用户配置。
 *
 * 与 `piCatalog` 同纪律：空缓存 = 调用方如实回落，不编造模型；按 CLI identity
 * 共存，旧 CLI 的迟到写入不得挤掉新 CLI 的目录。
 */

import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { QoderCatalogModelView } from '@shared/types';

export interface QoderCatalogModel extends QoderCatalogModelView {
  /** 探针从 `session/new` 读到的原始模型描述（如 “Reasoning · Vision · 0.50x Credit”）。 */
  description?: string;
}

export interface QoderCatalog {
  models: QoderCatalogModel[];
  /** CLI 身份键（resolver 产出的实际入口）。 */
  cliIdentity: string;
  /** 写入代次（进程内单调递增；配置快照据此对账新旧）。 */
  revision: number;
  /** 写入时的 `~/.qoder/settings.json` 指纹；读取时不一致即视为缓存失效。 */
  settingsFingerprint: string;
}

/** `~/.qoder/settings.json` 指纹（纳秒 mtime + size）。
 *
 *  为什么需要：自定义/BYOK provider（`qoder-hub` / `wb` / …）的模型目录**只由这个
 *  文件决定**。ACP 模型目录缓存在进程里没有 TTL，用户新增一个 provider 后，桌面
 *  （设置页 / 选择器兜底 / 赛马）会一直拿着旧目录，直到重启应用；而手机端的模型
 *  列表来自**活会话**的 runtime 快照（引擎重新 `session/new` 就会带上新 provider），
 *  于是出现「手机有、桌面没有」。指纹一改即失效，两边同源。
 *
 *  只 stat 不读内容：`getQoderCatalog` 会被设置页/手机每个会话调用，读 14KB 文件
 *  没必要；纳秒 mtime + 字节数足以识别一次保存。 */
function readSettingsFingerprint(): string {
  try {
    const st = statSync(join(homedir(), '.qoder', 'settings.json'), { bigint: true });
    return `${st.mtimeNs}:${st.size}`;
  } catch {
    return '';
  }
}

/** 测试注入点（默认实现读真实 `~/.qoder/settings.json`）。 */
let fingerprintReader: () => string = readSettingsFingerprint;

/** 测试用：替换指纹来源；传 undefined 恢复默认实现。 */
export function __setQoderSettingsFingerprintForTest(fn?: () => string): void {
  fingerprintReader = fn ?? readSettingsFingerprint;
}

const cached = new Map<string, QoderCatalog>();
/** 无 identity 读取的权威路径（探针请求设置；活会话写入不得覆盖）。 */
let authority: string | undefined;
let nextRevision = 0;
const MAX_CACHED_IDENTITIES = 8;

/** 设置权威 CLI 身份（探针启动时调用；空身份忽略）。 */
export function setQoderCatalogAuthority(cliIdentity: string): void {
  const key = cliIdentity.trim();
  if (!key) return;
  authority = key;
}

/** 把一次 ACP `session/new`（+ 逐模型 reasoning_effort 探测）的结果归一进缓存。 */
export function rememberQoderCatalog(models: QoderCatalogModel[], cliIdentity: string): QoderCatalog {
  const key = cliIdentity.trim();
  const entry: QoderCatalog = {
    models: models.map((m) => ({ ...m, efforts: [...m.efforts] })),
    cliIdentity: key,
    revision: ++nextRevision,
    settingsFingerprint: fingerprintReader(),
  };
  if (key) cached.set(key, entry);
  if (authority === undefined && key) authority = key;
  if (cached.size > MAX_CACHED_IDENTITIES) {
    for (const k of cached.keys()) {
      if (k !== authority) {
        cached.delete(k);
        break;
      }
    }
  }
  return entry;
}

/** 只读缓存；不传 identity = 读权威路径。无缓存返回 undefined（调用方不得编造）。
 *
 *  `~/.qoder/settings.json` 指纹变了（新增/删除自定义 provider）→ 视为无缓存，
 *  调用方（探针）会重跑一次 ACP `session/new`，桌面列表随即可见新 provider。 */
export function getQoderCatalog(cliIdentity?: string): QoderCatalog | undefined {
  const key = cliIdentity ?? authority;
  if (key === undefined) return undefined;
  const entry = cached.get(key);
  if (!entry) return undefined;
  if (entry.settingsFingerprint !== fingerprintReader()) return undefined;
  return entry;
}

/** 投影给设置页/手机端（无 identity 时为空，绝不回落旧 authority）。 */
export function qoderCatalogViews(cliIdentity?: string): QoderCatalogModelView[] {
  return getQoderCatalog(cliIdentity)?.models.map((m) => ({
    slug: m.slug,
    ...(m.displayName ? { displayName: m.displayName } : {}),
    ...(m.description ? { description: m.description } : {}),
    efforts: [...m.efforts],
    ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
    ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
  })) ?? [];
}

/** 某模型的档位值域（手机端 `engineEffortsFor` / 设置页思考深度）。 */
export function qoderEffortsForModel(modelId: string | undefined, cliIdentity?: string): { efforts: string[]; defaultEffort?: string } | undefined {
  if (!modelId) return undefined;
  const model = getQoderCatalog(cliIdentity)?.models.find((m) => m.slug === modelId);
  if (!model || model.efforts.length === 0) return undefined;
  return { efforts: [...model.efforts], ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}) };
}

/** 测试用：清空缓存/权威。 */
export function resetQoderCatalogForTest(): void {
  cached.clear();
  authority = undefined;
  nextRevision = 0;
  fingerprintReader = readSettingsFingerprint;
}
