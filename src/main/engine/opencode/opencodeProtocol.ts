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
} as const;

/** 会话级端点的路径构造（全部落在 `/api/session/{id}/…`）。 */
export function ocV2SessionRoute(sessionID: string, suffix?: string): string {
  const base = `${OC_V2_ROUTES.sessions}/${encodeURIComponent(sessionID)}`;
  return suffix ? `${base}/${suffix}` : base;
}
