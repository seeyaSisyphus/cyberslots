/**
 * 内置浏览器（builtin）动作目标决策纯叶子（B1/B2 单一真源，契约 448/452）：
 *
 * 零 Electron / 零 Playwright 运行时依赖，只做纯状态机规划，由以下调用方共用：
 *  - `probePage.ts`（resolveProbePage / probeInspectContext）
 *  - `actionPreview.ts`（间接复用 resolveProbePage）
 *  - `browserExecuteGate.ts`（审批前后稳定身份复核）
 *  - `browserBuiltinPages.ts`（builtinSessionPageImpl 实际绑定/建页）
 */

import type { BuiltinAgentTabTarget, BuiltinAgentTabQuota } from "./hostTypes";
import { L } from "../i18n";
import type { BuiltinPageMeta } from "./pageRef";
import { originKeyOfUrl } from "./snapshotWire";

export interface BuiltinTargetIdentity {
  epoch: number;
  tabId: string;
  targetId: string;
  owner: "user" | "agent";
  origin: string;
  url: string;
}

export type BuiltinTargetPlan =
  | {
      kind: "existing";
      reuseBound: boolean;
      target: BuiltinTargetIdentity;
      carryUrl?: string;
    }
  | {
      kind: "createAgent";
      carryUrl?: string;
    }
  | {
      kind: "legacyVisible";
    }
  | {
      kind: "none";
    };

export interface BuiltinTargetPlanInput {
  agentTabs: boolean;
  toolName?: string;
  args?: Record<string, unknown>;
  viewReady: boolean;
  targets: readonly BuiltinAgentTabTarget[];
  boundMeta?: BuiltinPageMeta;
  boundUrl?: string;
  userTabExplicit?: boolean;
  /** 本会话曾绑定的 agent tab 已被关闭或随 turnEnded 回收（后续工具不得静默回落旁观 user tab）。 */
  agentTabClosed?: boolean;
  backgroundMode?: "create" | "reuse";
}

const closedAgentTabRefs = new WeakSet<object>();

/** 记录该会话桶刚关闭/回收了活动 agent tab（在重新显式绑定页面前禁止静默落位到旁观 user tab）。 */
export function markAgentTabClosed(ref: object | undefined): void {
  if (ref) closedAgentTabRefs.add(ref);
}

/** 清除 agent tab 关闭标记（显式绑定新动作页或整桶重置时调用）。 */
export function clearAgentTabClosed(ref: object | undefined): void {
  if (ref) closedAgentTabRefs.delete(ref);
}

/** 查询该会话桶是否处于「agent tab 已关闭/回收，待重建或重绑」状态。 */
export function isAgentTabClosed(ref: object | undefined): boolean {
  return !!ref && closedAgentTabRefs.has(ref);
}

export function isBlankBuiltinUrl(rawUrl?: string): boolean {
  const u = (rawUrl ?? "").trim().toLowerCase();
  return (
    !u ||
    u === "about:blank" ||
    u.startsWith("chrome://newtab") ||
    u.startsWith("edge://newtab")
  );
}

/** 刷新/前进/后退依赖既有页面历史，绝不静默创建空白 about:blank 标签页充数。 */
export function isHistoryNavTool(toolName?: string): boolean {
  return toolName === "reload" || toolName === "go_back" || toolName === "go_forward";
}

/** 无绑定时首次意图是否偏好进入独立 1080p agent tab（避免挤占可见用户窄侧栏）。 */
export function prefersAgentTabOnFirstBind(
  toolName?: string,
  args?: Record<string, unknown>,
): boolean {
  if (!toolName) return false;
  if (
    toolName === "navigate_page" ||
    toolName === "set_viewport" ||
    toolName === "emulate" ||
    toolName === "mock_route"
  ) {
    return true;
  }
  if (toolName === "verify_page") {
    return Array.isArray(args?.matrix) && args.matrix.length > 0;
  }
  return false;
}

/** 稳定身份比对：组代次 + tabId + targetId + origin 必须全部匹配（同域不同 tab 亦判失配）。 */
export function sameBuiltinTargetIdentity(
  a?: BuiltinTargetIdentity,
  b?: BuiltinTargetIdentity,
): boolean {
  if (!a || !b) return false;
  return (
    a.epoch === b.epoch &&
    a.tabId === b.tabId &&
    a.targetId === b.targetId &&
    a.origin === b.origin
  );
}

function identityFromTarget(t: BuiltinAgentTabTarget): BuiltinTargetIdentity {
  return {
    epoch: t.epoch,
    tabId: t.tabId,
    targetId: t.targetId,
    owner: t.owner,
    origin: originKeyOfUrl(t.url),
    url: t.url,
  };
}

function identityFromBound(
  meta: BuiltinPageMeta,
  boundLive: BuiltinAgentTabTarget | undefined,
  boundUrl: string | undefined,
): BuiltinTargetIdentity {
  const url =
    boundUrl !== undefined && boundUrl !== meta.url
      ? boundUrl
      : boundLive && boundLive.url !== meta.url
        ? boundLive.url
        : boundUrl ?? boundLive?.url ?? meta.url;
  return {
    epoch: meta.epoch,
    tabId: meta.tabId,
    targetId: meta.targetId,
    owner: meta.owner,
    origin: originKeyOfUrl(url),
    url,
  };
}

function pickAgentTarget(targets: readonly BuiltinAgentTabTarget[]): BuiltinAgentTabTarget | undefined {
  const agents = targets.filter((t) => t.owner === "agent" && !t.frozen);
  return agents.find((t) => t.active) ?? agents[agents.length - 1];
}

function pickActiveTarget(targets: readonly BuiltinAgentTabTarget[]): BuiltinAgentTabTarget | undefined {
  const live = targets.filter((t) => !t.frozen);
  return live.find((t) => t.active) ?? live[0];
}

function findBoundLive(
  targets: readonly BuiltinAgentTabTarget[],
  boundMeta: BuiltinPageMeta,
): BuiltinAgentTabTarget | undefined {
  const live = targets.filter((t) => !t.frozen);
  return (
    live.find((t) => t.epoch === boundMeta.epoch && t.tabId === boundMeta.tabId) ??
    live.find((t) => t.epoch === boundMeta.epoch && t.targetId === boundMeta.targetId)
  );
}

function planLegacySinglePage(input: BuiltinTargetPlanInput): BuiltinTargetPlan {
  const historyNav = isHistoryNavTool(input.toolName);
  const mode = historyNav ? "reuse" : (input.backgroundMode ?? "create");
  const targets = input.targets;
  const existingAgent = pickAgentTarget(targets);
  if (input.boundMeta) {
    const boundLive = findBoundLive(targets, input.boundMeta);
    if (boundLive) {
      if (!input.viewReady && input.boundMeta.owner === "user") {
        if (input.userTabExplicit) {
          return {
            kind: "existing",
            reuseBound: true,
            target: identityFromBound(input.boundMeta, boundLive, input.boundUrl),
          };
        }
        const carryUrl = input.boundUrl ?? boundLive.url ?? input.boundMeta.url;
        if (existingAgent) {
          return {
            kind: "existing",
            reuseBound: false,
            target: identityFromTarget(existingAgent),
            carryUrl,
          };
        }
        return mode === "reuse" ? { kind: "none" } : { kind: "createAgent", carryUrl };
      }
      return {
        kind: "existing",
        reuseBound: true,
        target: identityFromBound(input.boundMeta, boundLive, input.boundUrl),
      };
    }
  }
  if (input.viewReady) {
    const activeTarget = pickActiveTarget(targets);
    if (activeTarget && (!historyNav || activeTarget.owner === "agent" || !isBlankBuiltinUrl(activeTarget.url))) {
      return { kind: "existing", reuseBound: false, target: identityFromTarget(activeTarget) };
    }
    if (mode === "reuse") return existingAgent ? { kind: "existing", reuseBound: false, target: identityFromTarget(existingAgent) } : { kind: "none" };
    return { kind: "legacyVisible" };
  }
  if (existingAgent) {
    return { kind: "existing", reuseBound: false, target: identityFromTarget(existingAgent) };
  }
  return mode === "reuse" ? { kind: "none" } : { kind: "createAgent" };
}

/** builtin 目标规划单一真源：按 legacy / 已有绑定粘滞 / 首次意图优先级输出无副作用计划。 */
export function planBuiltinTarget(input: BuiltinTargetPlanInput): BuiltinTargetPlan {
  if (!input.agentTabs) return planLegacySinglePage(input);

  const historyNav = isHistoryNavTool(input.toolName);
  const mode = historyNav ? "reuse" : (input.backgroundMode ?? "create");
  const targets = input.targets;
  const existingAgent = pickAgentTarget(targets);
  const wasAgentBound =
    input.boundMeta?.owner === "agent" || input.agentTabClosed === true;

  // 1) 已有绑定：必须仍在宿主目标集中存活（boundLive 存在，杜绝 targets=[] 瞬态或跨代次 fail-open）；
  //    面板收起时非显式 user tab 降级后台 agent tab；非显式 user tab 在用户切走活动页后重规划。
  if (input.boundMeta) {
    const boundLive = findBoundLive(targets, input.boundMeta);
    const userDeactivated =
      input.boundMeta.owner === "user" &&
      !input.userTabExplicit &&
      (!boundLive || (input.viewReady && !boundLive.active));
    if (boundLive && !userDeactivated) {
      if (!input.viewReady && input.boundMeta.owner === "user") {
        if (input.userTabExplicit) {
          return {
            kind: "existing",
            reuseBound: true,
            target: identityFromBound(input.boundMeta, boundLive, input.boundUrl),
          };
        }
        const carryUrl = input.boundUrl ?? boundLive.url ?? input.boundMeta.url;
        if (existingAgent) {
          return {
            kind: "existing",
            reuseBound: false,
            target: identityFromTarget(existingAgent),
            carryUrl,
          };
        }
        return mode === "reuse" ? { kind: "none" } : { kind: "createAgent", carryUrl };
      }
      return {
        kind: "existing",
        reuseBound: true,
        target: identityFromBound(input.boundMeta, boundLive, input.boundUrl),
      };
    }
  }

  const activeTarget = pickActiveTarget(targets);

  // 2) 只读复用旁路（远程推流/抓帧/触控，以及 reload/go_back/go_forward）：绝不建新页；已进入 agent 轨道后绝不回落旁观 user tab。
  if (mode === "reuse") {
    if (
      input.viewReady &&
      activeTarget &&
      (!wasAgentBound || activeTarget.owner === "agent") &&
      (!historyNav || activeTarget.owner === "agent" || !isBlankBuiltinUrl(activeTarget.url))
    ) {
      return { kind: "existing", reuseBound: false, target: identityFromTarget(activeTarget) };
    }
    if (existingAgent) {
      return { kind: "existing", reuseBound: false, target: identityFromTarget(existingAgent) };
    }
    return { kind: "none" };
  }

  // 3) 面板不可见，或曾绑定的 agent tab 已被关闭/回合回收：始终走后台 1080p agent tab，绝不静默接管旁观 user tab。
  if (!input.viewReady || wasAgentBound) {
    if (existingAgent) {
      return { kind: "existing", reuseBound: false, target: identityFromTarget(existingAgent) };
    }
    return { kind: "createAgent" };
  }

  // 4) 面板可见且无绑定：活动页已是 agent tab，或活动页为非空白 user tab 且非主动导航/改环境工具 → 接入活动页；
  //    否则（空白 user tab / 无 tab / navigate_page / set_viewport / emulate / mock_route / verify_page(matrix)）→ 走独立 1080p agent tab。
  if (activeTarget?.owner === "agent") {
    return { kind: "existing", reuseBound: false, target: identityFromTarget(activeTarget) };
  }
  if (
    activeTarget &&
    activeTarget.owner === "user" &&
    !isBlankBuiltinUrl(activeTarget.url) &&
    !prefersAgentTabOnFirstBind(input.toolName, input.args)
  ) {
    return { kind: "existing", reuseBound: false, target: identityFromTarget(activeTarget) };
  }
  if (existingAgent) {
    return { kind: "existing", reuseBound: false, target: identityFromTarget(existingAgent) };
  }
  return { kind: "createAgent" };
}

export function parseListOwnerFilter(args?: Record<string, unknown>): "agent" | "user" | "all" {
  return args?.owner === "agent" || args?.owner === "user" ? args.owner : "all";
}

export function matchesBuiltinOwnerFilter(
  tabOwner: "agent" | "user",
  filter: "agent" | "user" | "all",
): boolean {
  return filter === "all" || tabOwner === filter;
}

export function builtinUrlHealthFields(
  rawUrl: string,
  lastValidUrl: string | undefined,
  redact: (u: string) => string,
): Record<string, unknown> {
  const degraded = rawUrl.trim().toLowerCase().startsWith("chrome-error://");
  return {
    ...(degraded ? { degraded: true } : {}),
    // 仅在 chrome-error:// 降级页透出 lastValidUrl，避免 healthy 的 about:blank/{html} 注入页误报上一站点地址。
    ...(degraded && lastValidUrl && lastValidUrl !== rawUrl ? { lastValidUrl: redact(lastValidUrl) } : {}),
  };
}

export function formatBuiltinNewPageError(quota?: BuiltinAgentTabQuota): string {
  const reason = quota?.lastFailure?.reason;
  if (reason === "tab-limit" || (!reason && quota && quota.remaining <= 0)) {
    const cur = quota?.current ?? quota?.lastFailure?.current ?? 0;
    const lim = quota?.limit ?? quota?.lastFailure?.limit ?? 0;
    const ag = quota?.agentCount ?? quota?.lastFailure?.agentCount ?? 0;
    const us = quota?.userCount ?? quota?.lastFailure?.userCount ?? 0;
    return L(
      `TAB_LIMIT_REACHED: 已达标签页上限（当前 ${cur}/${lim}：agent=${ag}, user=${us}）；请先 close_page 释放不再使用的 agent 标签页`,
      `TAB_LIMIT_REACHED: Tab limit reached (${cur}/${lim}: agent=${ag}, user=${us}); call close_page to release unused agent tabs`,
    );
  }
  if (reason === "view-unavailable") {
    return L(
      "VIEW_UNAVAILABLE: 内置浏览器宿主视图已销毁或不可用，无法创建后台 agent 标签页",
      "VIEW_UNAVAILABLE: Built-in browser host view is destroyed or unavailable; cannot create background agent tab",
    );
  }
  if (reason === "init-failed") {
    return L(
      "TAB_INIT_FAILED: 后台 agent 标签页创建后渲染进程/CDP 初始化未就绪（已自动回收，未残留僵尸页签）",
      "TAB_INIT_FAILED: Background agent tab renderer/CDP initialization failed (zombie tab automatically cleaned up)",
    );
  }
  return L(
    "内置浏览器 agent tab 创建失败（tab 上限或视图不可用）",
    "Failed to create built-in browser agent tab (tab limit reached or view unavailable)",
  );
}

export function formatCloseQuotaSuffix(quota?: BuiltinAgentTabQuota): string {
  if (!quota) return "";
  return L(
    `（剩余标签配额 ${quota.remaining}/${quota.limit}）`,
    ` (remaining tab quota ${quota.remaining}/${quota.limit})`,
  );
}

export function userTabSelectWarning(owner?: "agent" | "user"): string {
  if (owner !== "user") return "";
  return L(
    " [提示：当前选中为用户标签页，与用户右侧可视面板共享同一页面，且受保护不可被 close_page 关闭]",
    " [Note: selected tab is user-owned, shares the live browser pane, and cannot be closed via close_page]",
  );
}

/** 判定共享组内 builtin user 页签是否已被其他活跃会话占坑（账本归属或活动 ref.page 绑定）。 */
export function isBuiltinTabClaimedByOther<TPage extends object>(
  ledger: {
    liveRecords(): Iterable<{
      owner?: string;
      origin: string;
      builtin?: { epoch: number; tabId: string };
    }>;
  },
  pages: ReadonlyMap<
    string,
    {
      activePage(): TPage | undefined;
      builtinPageMeta: ReadonlyMap<TPage, { epoch: number; tabId: string }>;
    }
  >,
  sessionId: string,
  target: Pick<BuiltinAgentTabTarget, "epoch" | "tabId">,
): boolean {
  for (const rec of ledger.liveRecords()) {
    if (
      rec.origin === "builtin" &&
      rec.owner &&
      rec.owner !== sessionId &&
      rec.builtin?.epoch === target.epoch &&
      rec.builtin?.tabId === target.tabId
    ) {
      return true;
    }
  }
  for (const [sid, ref] of pages) {
    const active = ref.activePage();
    if (sid === sessionId || !active) continue;
    const meta = ref.builtinPageMeta.get(active);
    if (meta && meta.epoch === target.epoch && meta.tabId === target.tabId) {
      return true;
    }
  }
  return false;
}

/** 过滤已被其他会话占坑的共享 user 页签，返回本会话可见目标集及被占活动 user 页（供 carryUrl 延续）。 */
export function filterUnclaimedBuiltinTargets(
  rawTargets: readonly BuiltinAgentTabTarget[],
  isClaimedByOther: (target: BuiltinAgentTabTarget) => boolean,
): {
  targets: BuiltinAgentTabTarget[];
  claimedOtherUser?: BuiltinAgentTabTarget;
} {
  let claimedOtherUser: BuiltinAgentTabTarget | undefined;
  const targets: BuiltinAgentTabTarget[] = [];
  for (const t of rawTargets) {
    if (t.owner === "user" && isClaimedByOther(t)) {
      if (!claimedOtherUser && t.active) claimedOtherUser = t;
      continue;
    }
    targets.push(t);
  }
  return { targets, claimedOtherUser };
}
