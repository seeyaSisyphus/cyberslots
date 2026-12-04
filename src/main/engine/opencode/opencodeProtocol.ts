/**
 * opencode v2 协议常量与版本门 —— v1→v2 替换的单一真源。
 *
 * 为什么需要它：v1 与 v2 在**同一组路径上给出不同真相**，且 v2 对未知路径
 * 返回的是 **SPA HTML + 200**（不是 404）——见 `looksLikeHtml` 的说明。
 * 探针（2026-09-30，v2.0.20）实测：
 *   · 基路径 `/` → `/api`（`GET /global/health` 返回 200 + text/html，即假成功）
 *   · 健康检查 `/global/health` → `/api/info`
 *   · 模型目录 `/config/providers` → `/api/model`（形状也变了）
 *   · 回合完成 `session.idle` → `session.execution.succeeded|failed|interrupted`
 *     （`session.idle` 在 v2 schema 里仅存定义、**全仓无发布点**，是死事件）
 *   · 内容管线 `message.part.updated`（v1 legacy 子树，`ServerDefinitions` 已不含）
 *     → `session.text.* / session.reasoning.* / session.tool.*` 显式事件族
 *
 * **版本门**：v2 CLI 若被 v1 代码驱动，表现是「server 起了、请求 200、零事件」，
 * 排查成本极高。故此处提供显式判定，供 host/adapter 选用正确协议。
 */

import type { PlanEntry } from '@shared/types';

/** v2 API 基路径（所有 v2 端点的前缀）。 */
export const OC_V2_API = '/api';

/**
 * 判定响应体是否是我们**没要**的 HTML —— v2 对未注册路径回的是 web SPA
 * （`text/html` + **200**），不是 404。
 *
 * 为什么必须显式判：`res.ok` 为真、`res.json()` 抛错后若被 `?? undefined`
 * 吞掉，协议错配会伪装成「引擎没数据」（红线 #1 禁静默吞错）。所有 v2 响应
 * 消费点先用它挡一道。
 */
export function looksLikeHtml(body: string): boolean {
  const head = body.slice(0, 200).trimStart().toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html');
}

/** 解析主版本号（`v2.0.20` / `2.0.20` → 2）；不可解析返回 undefined。 */
export function opencodeMajor(version: string | undefined): number | undefined {
  if (!version) return undefined;
  const m = /^v?(\d+)\./.exec(version.trim());
  return m ? Number(m[1]) : undefined;
}

/** 该版本是否为 v2+ 协议（v2 起基路径与事件族全变）。 */
export function isOpencodeV2(version: string | undefined): boolean {
  const major = opencodeMajor(version);
  return major !== undefined && major >= 2;
}

// ---------------------------------------------------------------- v2 端点

/** v2 端点表（避免路径字符串散落多处）。 */
export const OC_V2_ROUTES = {
  /** 健康/身份（v1 的 /global/health 在此）。 */
  info: `${OC_V2_API}/info`,
  /** 位置（directory/project）解析。 */
  location: `${OC_V2_API}/location`,
  /** 会话集合（GET 列表 / POST 建会话）。 */
  sessions: `${OC_V2_API}/session`,
  /** 模型目录（v1 的 /config/providers）。 */
  models: `${OC_V2_API}/model`,
  /** 模型默认值。 */
  modelDefault: `${OC_V2_API}/model/default`,
  /** agent 清单。 */
  agents: `${OC_V2_API}/agent`,
  /**
   * 插件登记表。**目录就绪判据**用（见 `OpencodeServerHost.getCatalog`）：
   * 非空 ⟺ `ConfigProviderPlugin`（`post` 阶段）已激活 —— 正是注册用户 provider 的那一步。
   * 该端点**不** await activation（否则读不到空表），故可安全轮询、无挂起风险。
   */
  plugins: `${OC_V2_API}/plugin`,
  /** 集成与连接状态（不含密钥；用于只读展示 OAuth/Key 连接与检测外部凭据变更）。 */
  integrations: `${OC_V2_API}/integration`,
  /** 命令清单。 */
  commands: `${OC_V2_API}/command`,
  /** 技能清单。 */
  skills: `${OC_V2_API}/skill`,
  /** 权限（待批清单 / 已存规则）。 */
  permissions: `${OC_V2_API}/permission`,
  /** 全局待答表单。 */
  forms: `${OC_V2_API}/form`,
  /** 事件流（SSE）。 */
  event: `${OC_V2_API}/event`,
  /**
   * 生效配置（`Config.Entry[]`，低→高优先级）。
   * **只读投影**：响应里含 API key，调用方（`OpencodeServerHost.readExperimental`）
   * 必须立刻投射出 `{type, path?, experimental?}`，原始 body 不得缓存/落日志/RPC。
   * 不散落字面量的原因见 §2.2.4-4。
   */
  config: `${OC_V2_API}/config`,
} as const;

/** 会话级端点的路径构造（全部落在 `/api/session/{id}/…`）。 */
export function ocV2SessionRoute(sessionID: string, suffix?: string): string {
  const base = `${OC_V2_ROUTES.sessions}/${encodeURIComponent(sessionID)}`;
  return suffix ? `${base}/${suffix}` : base;
}

// ------------------------------------------------------- 待办（todowrite）

/** 待办工具名（v2.1.0+，opt-in `experimental.todo`；不是编辑工具）。 */
export const TODO_TOOL = 'todowrite';

export interface TodoSnapshotOk {
  ok: true;
  entries: PlanEntry[];
  /** 被丢弃的非法条目数（>0 时调用方审计，但仍发射过滤后的快照） */
  dropped: number;
  /** 未知 status 数（归一为 pending） */
  unknownStatus: number;
}
export interface TodoSnapshotFail {
  ok: false;
  reason: 'not-array' | 'all-invalid';
}
export type TodoSnapshot = TodoSnapshotOk | TodoSnapshotFail;

// 第 7 份三态归一（opencode 独有 cancelled 语义）；P2 上提 @shared/planEntries 时
// 必须与 claude/kimi/omp/dsh×2/codex 六份同批删净。check-reuse 对适配器内词表无入口，
// 故此注释就是当前唯一的登记。
//
// 上游 4 态 → 本端 3 态：`cancelled → completed`（上游 todoFinished =
// completed || cancelled；落 pending 会让「全取消」永远满足不了自隐条件，契约 198）；
// 未知 status → pending（上游客户端同样静默 pending，本端额外审计词表漂移）。
export function planStatus(s: unknown): PlanEntry['status'] {
  if (s === 'in_progress') return 'in_progress';
  if (s === 'completed' || s === 'cancelled') return 'completed';
  return 'pending';
}

/**
 * `metadata.todos` → 权威全量快照。
 *
 * 语义（§2.4）：
 * - `[]` → `ok` 空表（**清空**，不得当作丢弃）；
 * - 非数组 → `not-array`；非空数组但全非法 → `all-invalid`（不发射、不清空）；
 * - 混合数组 → 过滤后发射，`dropped > 0` 由调用方审计；
 * - `content` 只判空串，**原文保留**（含前后空白）；status 未知 → pending + 计数。
 */
export function todoSnapshot(raw: unknown): TodoSnapshot {
  if (!Array.isArray(raw)) return { ok: false, reason: 'not-array' };
  const entries: PlanEntry[] = [];
  let dropped = 0;
  let unknownStatus = 0;
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) {
      dropped++;
      continue;
    }
    const content = (item as { content?: unknown }).content;
    if (typeof content !== 'string' || content.length === 0) {
      dropped++;
      continue;
    }
    const s = (item as { status?: unknown }).status;
    if (s !== 'pending' && s !== 'in_progress' && s !== 'completed' && s !== 'cancelled') unknownStatus++;
    entries.push({ content, status: planStatus(s) });
  }
  if (raw.length > 0 && entries.length === 0) return { ok: false, reason: 'all-invalid' };
  return { ok: true, entries, dropped, unknownStatus };
}

/**
 * 待办能力软版本门（§2.2.5）：`todowrite` 自 v2.1.0 起存在。
 *
 * `2.0.x` → false（不读配置、不注入、不重启；2.0 的 normalize 会丢弃未知 todo）；
 * `2.1.0+` → true；**未知/不可解析 → true**（尝试，失败路径安全：无工具、无报错）。
 * v1 更早的版本同样没有该工具 → false。
 */
export function isOpencodeTodoCapableVersion(version: string | undefined): boolean {
  const m = /^v?(\d+)\.(\d+)/.exec((version ?? '').trim());
  if (!m) return true;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major < 2) return false;
  return !(major === 2 && minor === 0);
}
