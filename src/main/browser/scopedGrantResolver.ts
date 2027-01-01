/**
 * scopedGrantResolver —— 受限「本会话按源站允许」异步键解析（L2 基础设施，供 ToolPipeline 复用）。
 *
 * 将跨页面探测（`probeActiveElementSensitiveState`）、子帧同源核验、下载来源查询（`agentDownloadSnapshot`）
 * 与敏感/连点/下载正文三类键构建收口到独立模块，防止 `toolPipeline.ts` 膨胀。
 */

import type { Page } from "playwright-core";
import type { BrowserUseSettings, PermissionMode } from "@shared/types";

import type { GrantMemory } from "../infra/approvalGate";
import {
  browserAllWriteGrantKey,
  doesAutomationCoverOrigin,
} from "./browserAutoPolicy";
import type { BrowserHostLike, BuiltinBrowserHostLike } from "./hostTypes";
import { probeActiveElementSensitiveState, sensitiveSelectorsOf } from "./probePage";
import {
  canBypassBrowserApproval,
  concreteHttpOriginOf,
  downloadsReadOriginGrantKey,
  isDownloadsReadCall,
  isPressKeyEligibleForSensitiveSessionGrant,
  isRepeatedClickCall,
  repeatedClickOriginGrantKey,
  sensitiveOriginGrantKey,
} from "./scopedGrant";
import type { BrowserToolDef } from "./toolDefs";
import type { BrowserApprovalResult } from "./toolPipeline";

function safePageOrigin(page: Page | undefined): string | undefined {
  if (!page || page.isClosed()) return undefined;
  try {
    return concreteHttpOriginOf(page.url());
  } catch {
    return undefined;
  }
}

function hasNonSameOriginChildFrame(page: Page, mainOrigin: string): boolean {
  if (typeof page.frames !== "function") return false;
  try {
    return page
      .frames()
      .slice(1)
      .some((f) => concreteHttpOriginOf(f.url()) !== mainOrigin);
  } catch {
    return true;
  }
}

function hasUidTarget(defName: string, args: Record<string, unknown>): boolean {
  if (defName === "fill") return typeof args.uid === "number";
  if (defName === "fill_form" && Array.isArray(args.fields)) {
    return args.fields.some(
      (f) => f !== null && typeof f === "object" && typeof (f as Record<string, unknown>).uid === "number",
    );
  }
  return false;
}

/**
 * 核验 `fill` / `fill_form` 的全部目标均严格落在顶层主框同源文档内：
 * - 任一选择器含 `>>`（子帧链）→ 拒绝签发按源站记忆键（防跨源 iframe 绕过）；
 * - 若页面存在跨源/不透明子帧：任一 selector 无法在 `mainFrame` 命中，或存在 `uid` 目标 → 保守退回逐次审批。
 */
async function allFillTargetsVerifiedOnMainOrigin(
  page: Page,
  defName: string,
  args: Record<string, unknown>,
  mainOrigin: string,
): Promise<boolean> {
  const selectors = sensitiveSelectorsOf(defName, args);
  if (selectors.some((sel) => sel.includes(">>"))) return false;
  if (!hasNonSameOriginChildFrame(page, mainOrigin)) return true;
  if (hasUidTarget(defName, args)) return false;
  const mainFrame = typeof page.mainFrame === "function" ? page.mainFrame() : undefined;
  if (!mainFrame || typeof mainFrame.$ !== "function") return false;
  for (const sel of selectors) {
    try {
      const handle = await mainFrame.$(sel);
      if (!handle) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * 解析敏感字段（`fill` / `fill_form` / `press_key`）按精确源站记忆键：
 * - `tainted` / `preparedSecretFill` / 不透明源 / 不可读跨源 iframe（`"unknown"`）/
 *   混含移焦键 / 跨源子帧 `fill`/`fill_form` 目标 / 探测异常一律返回 `undefined`（fail-closed 退回逐次审批）。
 */
export async function resolveSensitiveOriginMemKey(params: {
  sessionId: string;
  def: Pick<BrowserToolDef, "name">;
  args: Record<string, unknown>;
  page: Page | undefined;
  tainted: boolean;
}): Promise<string | undefined> {
  if (params.tainted) return undefined;
  const origin = safePageOrigin(params.page);
  if (!origin || !params.page) return undefined;
  if (params.def.name === "press_key") {
    if (!isPressKeyEligibleForSensitiveSessionGrant(params.args)) return undefined;
    try {
      const state = await probeActiveElementSensitiveState(params.page);
      if (state !== "sensitive") return undefined;
    } catch {
      return undefined;
    }
  } else if (params.def.name === "fill" || params.def.name === "fill_form") {
    const ok = await allFillTargetsVerifiedOnMainOrigin(params.page, params.def.name, params.args, origin);
    if (!ok) return undefined;
  }
  return sensitiveOriginGrantKey(params.sessionId, origin);
}

/**
 * 统一解析 `gate.decision === "approve"` 分支的有效 `memKey`（与 `retryTarget` 共用同一份 pinnedPage 快照）：
 * - `taintedCall` / `preparedSecretFill` 恒 `undefined`；
 * - `sensitive` → `|sensitive:<origin>`（仅在目标确定且非跨源未知框时签发）；
 * - `downloads({ action: "read", id })` → `|inspect:downloads_read:<downloadOrigin>`（查真实下载记录 `redactedUrl`，不借用页签 host）；
 * - `click(repeat > 1)` → `|write:click_repeat:<origin>`；
 * - 其余动作沿用 `defaultMemKey`；任何异步探测抛错均 fail-closed 返回 `undefined`。
 */
export async function resolveScopedApprovalMemKey(params: {
  host: BrowserHostLike;
  sessionId: string;
  def: BrowserToolDef;
  args: Record<string, unknown>;
  tainted: boolean;
  sensitive: boolean;
  defaultMemKey: string | undefined;
  originTabKey?: string;
  resolveProbePage: () => Promise<Page | undefined>;
}): Promise<string | undefined> {
  if (params.tainted) return undefined;
  if (params.sensitive) {
    let probePage: Page | undefined;
    try {
      probePage = await params.resolveProbePage();
    } catch {
      return undefined;
    }
    return await resolveSensitiveOriginMemKey({
      sessionId: params.sessionId,
      def: params.def,
      args: params.args,
      page: probePage,
      tainted: params.tainted,
    });
  }
  if (isDownloadsReadCall(params.def, params.args)) {
    const id = typeof params.args.id === "string" ? params.args.id.trim() : "";
    const dlHost = params.host as Partial<Pick<BuiltinBrowserHostLike, "agentDownloadSnapshot">>;
    if (!id || typeof dlHost.agentDownloadSnapshot !== "function") return undefined;
    try {
      const items =
        params.originTabKey !== undefined
          ? await dlHost.agentDownloadSnapshot(params.sessionId, params.originTabKey)
          : await dlHost.agentDownloadSnapshot(params.sessionId);
      const matched = items.find((item) => item.id === id);
      const downloadOrigin = concreteHttpOriginOf(matched?.redactedUrl);
      return downloadsReadOriginGrantKey(params.sessionId, downloadOrigin);
    } catch {
      return undefined;
    }
  }
  if (isRepeatedClickCall(params.def, params.args)) {
    let probePage: Page | undefined;
    try {
      probePage = await params.resolveProbePage();
    } catch {
      return undefined;
    }
    return repeatedClickOriginGrantKey(params.sessionId, safePageOrigin(probePage));
  }
  return params.defaultMemKey;
}

/** 供 `BrowserService.runGetCapabilitiesTool` 零分支读取当前会话是否已置顶允许全部。 */
export function hasBrowserAllWriteGrant(
  grants: Pick<GrantMemory, "has">,
  sessionId: string,
): boolean {
  const key = browserAllWriteGrantKey(sessionId);
  return Boolean(key && grants.has(key));
}

export interface ActiveAutoOrAllBypass {
  readonly kind: "all" | "automation";
  readonly targetOrigin?: string;
  readonly isWhitelist: boolean;
}

async function resolveDownloadRecordOrigin(
  host: BrowserHostLike,
  sessionId: string,
  args: Record<string, unknown>,
  originTabKey?: string,
): Promise<string | undefined> {
  const id = typeof args.id === "string" ? args.id.trim() : "";
  const dlHost = host as Partial<Pick<BuiltinBrowserHostLike, "agentDownloadSnapshot">>;
  if (!id || typeof dlHost.agentDownloadSnapshot !== "function") return undefined;
  try {
    const items =
      originTabKey !== undefined
        ? await dlHost.agentDownloadSnapshot(sessionId, originTabKey)
        : await dlHost.agentDownloadSnapshot(sessionId);
    const matched = items.find((item) => item.id === id);
    return concreteHttpOriginOf(matched?.redactedUrl);
  } catch {
    return undefined;
  }
}

function resolveBypassTargetOrigin(input: {
  def: Pick<BrowserToolDef, "name">;
  args: Record<string, unknown>;
  page: Page | undefined;
  inspectOrigin?: string;
  downloadOrigin?: string;
}): string | undefined {
  if (input.def.name === "navigate_page" || input.def.name === "new_page") {
    return typeof input.args.url === "string" && input.args.url.trim()
      ? concreteHttpOriginOf(input.args.url)
      : undefined;
  }
  if (isDownloadsReadCall(input.def, input.args)) {
    return concreteHttpOriginOf(input.downloadOrigin);
  }
  if (input.inspectOrigin) {
    return concreteHttpOriginOf(input.inspectOrigin);
  }
  return safePageOrigin(input.page);
}

/**
 * 计算 A（`browserUse.automationLevel`）与 B（`allow_session_all`）的免弹放行判定：
 * - 硬底线恒拦截：`tainted` / `planMode` / `forcedApproval` / `certTrustCall`；
 * - A 的 `whitelist` 模式严格绑定目标精确源站（导航取 `args.url`，下载取 `redactedUrl`，敏感填写须主框同源验证）；
 * - 锁内复核须调用 `isAutoOrAllBypassStillValid`，防止等待期间设置降级或切回 Plan 模式。
 */
export async function resolveAutomationAndAllBypass(input: {
  host: BrowserHostLike;
  sessionId: string;
  def: Pick<BrowserToolDef, "name">;
  args: Record<string, unknown>;
  browserUse: Pick<BrowserUseSettings, "automationLevel" | "automationWhitelist">;
  permissionMode: PermissionMode | undefined;
  planMode: boolean | undefined;
  tainted: boolean;
  forcedApproval: boolean;
  certTrustCall: boolean;
  sensitive: boolean;
  grants: Pick<GrantMemory, "has">;
  page: Page | undefined;
  inspectOrigin?: string;
  originTabKey?: string;
}): Promise<{
  allRemembered: boolean;
  automationBypass: boolean;
  bypass?: ActiveAutoOrAllBypass;
}> {
  if (input.tainted || input.planMode === true || input.forcedApproval || input.certTrustCall) {
    return { allRemembered: false, automationBypass: false };
  }
  const allRemembered = hasBrowserAllWriteGrant(input.grants, input.sessionId);
  if (allRemembered) {
    return {
      allRemembered: true,
      automationBypass: false,
      bypass: { kind: "all", isWhitelist: false },
    };
  }
  const level = input.browserUse.automationLevel ?? "off";
  if (level === "off" || input.permissionMode !== "yolo") {
    return { allRemembered: false, automationBypass: false };
  }
  const isWhitelist = level === "whitelist";
  const downloadOrigin = isDownloadsReadCall(input.def, input.args)
    ? await resolveDownloadRecordOrigin(input.host, input.sessionId, input.args, input.originTabKey)
    : undefined;
  const targetOrigin = resolveBypassTargetOrigin({
    def: input.def,
    args: input.args,
    page: input.page,
    inspectOrigin: input.inspectOrigin,
    downloadOrigin,
  });
  if (!doesAutomationCoverOrigin(input.browserUse, input.permissionMode, input.planMode, targetOrigin)) {
    return { allRemembered: false, automationBypass: false };
  }
  if (isWhitelist && input.sensitive && input.page && targetOrigin) {
    if (input.def.name === "press_key") {
      try {
        const state = await probeActiveElementSensitiveState(input.page);
        if (state !== "sensitive" || !isPressKeyEligibleForSensitiveSessionGrant(input.args)) {
          return { allRemembered: false, automationBypass: false };
        }
      } catch {
        return { allRemembered: false, automationBypass: false };
      }
    } else if (input.def.name === "fill" || input.def.name === "fill_form") {
      const ok = await allFillTargetsVerifiedOnMainOrigin(
        input.page,
        input.def.name,
        input.args,
        targetOrigin,
      );
      if (!ok) return { allRemembered: false, automationBypass: false };
    }
  }
  return {
    allRemembered: false,
    automationBypass: true,
    bypass: { kind: "automation", targetOrigin, isWhitelist },
  };
}

/** 会话串行锁内复核 A/B 放行令牌：若期间切入 planMode、降级权限/automationLevel 或清空记忆则返回 false。 */
export function isAutoOrAllBypassStillValid(input: {
  bypass: ActiveAutoOrAllBypass;
  sessionId: string;
  browserUse: Pick<BrowserUseSettings, "automationLevel" | "automationWhitelist">;
  permissionMode: PermissionMode | undefined;
  planMode: boolean | undefined;
  tainted: boolean;
  grants: Pick<GrantMemory, "has">;
}): boolean {
  if (input.tainted || input.planMode === true) return false;
  if (input.bypass.kind === "all") {
    return hasBrowserAllWriteGrant(input.grants, input.sessionId);
  }
  return doesAutomationCoverOrigin(
    input.browserUse,
    input.permissionMode,
    input.planMode,
    input.bypass.targetOrigin,
  );
}

/**
 * 统一判定 `gate.decision === "approve"` 分支的记忆键、A/B 令牌与直通结论，
 * 避免 `toolPipeline.ts` 超过 AST 分支预算。
 */
export async function resolveApproveBranchDecision(input: {
  host: BrowserHostLike;
  sessionId: string;
  def: BrowserToolDef;
  args: Record<string, unknown>;
  browserUse: Pick<BrowserUseSettings, "automationLevel" | "automationWhitelist">;
  permissionMode: PermissionMode | undefined;
  planMode: boolean | undefined;
  tainted: boolean;
  devtoolsBypass: boolean;
  certAlreadyTrusted: boolean;
  forcedApproval: boolean;
  autoMode: boolean;
  isYoloMode: boolean;
  requiresOriginGrant: boolean;
  certTrustCall: boolean;
  sensitive: boolean;
  networkBody: boolean;
  hasNetResponseFile: boolean;
  defaultMemKey: string | undefined;
  originTabKey?: string;
  inspectOrigin?: string;
  grants: Pick<GrantMemory, "has">;
  resolveProbePage: () => Promise<Page | undefined>;
}): Promise<{
  memKey: string | undefined;
  bypass: boolean;
  activeAutoBypass?: ActiveAutoOrAllBypass;
  applyNetworkOriginFilter: boolean;
}> {
  const memKey = await resolveScopedApprovalMemKey({
    host: input.host,
    sessionId: input.sessionId,
    def: input.def,
    args: input.args,
    tainted: input.tainted,
    sensitive: input.sensitive,
    defaultMemKey: input.defaultMemKey,
    originTabKey: input.originTabKey,
    resolveProbePage: input.resolveProbePage,
  });
  const remembered = !input.certTrustCall && Boolean(memKey && input.grants.has(memKey));
  let probePage: Page | undefined;
  if (!input.tainted && !input.forcedApproval && !input.certTrustCall && input.def.tier !== "inspect") {
    try {
      probePage = await input.resolveProbePage();
    } catch {
      probePage = undefined;
    }
  }
  const autoRes = await resolveAutomationAndAllBypass({
    host: input.host,
    sessionId: input.sessionId,
    def: input.def,
    args: input.args,
    browserUse: input.browserUse,
    permissionMode: input.permissionMode,
    planMode: input.planMode,
    tainted: input.tainted,
    forcedApproval: input.forcedApproval,
    certTrustCall: input.certTrustCall,
    sensitive: input.sensitive,
    grants: input.grants,
    page: probePage,
    inspectOrigin: input.inspectOrigin,
    originTabKey: input.originTabKey,
  });
  const bypass = canBypassBrowserApproval({
    devtoolsBypass: input.devtoolsBypass,
    certAlreadyTrusted: input.certAlreadyTrusted,
    forcedApproval: input.forcedApproval,
    autoMode: input.autoMode,
    requiresOriginGrant: input.requiresOriginGrant,
    certTrustCall: input.certTrustCall,
    remembered,
    sensitive: input.sensitive,
    planMode: input.planMode,
    tainted: input.tainted,
    allRemembered: autoRes.allRemembered,
    automationBypass: autoRes.automationBypass,
  });
  const usedScopedRecall = !input.autoMode || input.networkBody;
  const usedAutoWhitelistNet = Boolean(autoRes.bypass?.kind === "automation" && autoRes.bypass.isWhitelist);
  const usedNetHostScopedBypass =
    input.def.name === "get_network" &&
    (input.devtoolsBypass || (usedScopedRecall && remembered) || usedAutoWhitelistNet);
  const applyNetworkOriginFilter =
    bypass && usedNetHostScopedBypass && (!input.isYoloMode || input.hasNetResponseFile || usedAutoWhitelistNet);
  const activeAutoBypass =
    bypass && !input.devtoolsBypass && !input.certAlreadyTrusted && !remembered
      ? autoRes.bypass
      : undefined;
  return { memKey, bypass, activeAutoBypass, applyNetworkOriginFilter };
}

/** 供 `autoMode` 敏感预检与 `SensitiveWriteApprovalRequired` 重试复用，统一走单快照 + A/B 校验。 */
export async function resolveSensitiveBypassOrKey(input: {
  host: BrowserHostLike;
  sessionId: string;
  def: Pick<BrowserToolDef, "name">;
  args: Record<string, unknown>;
  page: Page | undefined;
  browserUse: Pick<BrowserUseSettings, "automationLevel" | "automationWhitelist">;
  permissionMode: PermissionMode | undefined;
  planMode: boolean | undefined;
  tainted: boolean;
  grants: Pick<GrantMemory, "has">;
}): Promise<{
  memKey: string | undefined;
  bypassed: boolean;
  activeAutoBypass?: ActiveAutoOrAllBypass;
}> {
  const memKey = await resolveSensitiveOriginMemKey({
    sessionId: input.sessionId,
    def: input.def,
    args: input.args,
    page: input.page,
    tainted: input.tainted,
  });
  if (!input.tainted && input.planMode !== true && memKey && input.grants.has(memKey)) {
    return { memKey, bypassed: true };
  }
  const autoRes = await resolveAutomationAndAllBypass({
    host: input.host,
    sessionId: input.sessionId,
    def: input.def,
    args: input.args,
    browserUse: input.browserUse,
    permissionMode: input.permissionMode,
    planMode: input.planMode,
    tainted: input.tainted,
    forcedApproval: false,
    certTrustCall: false,
    sensitive: true,
    grants: input.grants,
    page: input.page,
  });
  if (autoRes.allRemembered || autoRes.automationBypass) {
    return { memKey, bypassed: true, activeAutoBypass: autoRes.bypass };
  }
  return { memKey, bypassed: false };
}

export interface CoalescedApprovalResult extends BrowserApprovalResult {
  /** true 表示复用并发前导调用写入的会话/全部授权（调用方不得置 explicitlyApproved=true）。 */
  sharedGrant?: boolean;
  /** 若前导调用写入了 allow_session_all，返回锁内复核所需令牌。 */
  sharedAutoBypass?: ActiveAutoOrAllBypass;
}

const inFlightApprovalsByGrants = new WeakMap<
  object,
  Map<string, Promise<BrowserApprovalResult>>
>();

function awaitWithFollowerSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (!signal) return promise.then((value) => ({ aborted: false, value }));
  if (signal.aborted) return Promise.resolve({ aborted: true });
  return new Promise((resolve) => {
    const onAbort = (): void => resolve({ aborted: true });
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve({ aborted: false, value });
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve({ aborted: false, value: { approved: false, denialReason: "unavailable" } as T });
      },
    );
  });
}

export interface ApprovalDenialMeta {
  readonly action: string;
  readonly denialReason?: BrowserApprovalResult["denialReason"];
  readonly policyReason: string;
  readonly grantEstablished: boolean;
  readonly grantScope?: "origin" | "session_all";
}

export function buildApprovalDenialMeta(
  action: string,
  policyReason: string,
  approval: {
    denialReason?: BrowserApprovalResult["denialReason"];
    grantEstablished: boolean;
    grantScope?: "origin" | "session_all";
  },
): ApprovalDenialMeta {
  return {
    action,
    denialReason: approval.denialReason,
    policyReason,
    grantEstablished: approval.grantEstablished,
    ...(approval.grantScope ? { grantScope: approval.grantScope } : {}),
  };
}

export async function requestCoalescedApprovalWithMeta(params: {
  grants: Pick<GrantMemory, "has">;
  sessionId: string;
  memKey: string | undefined;
  scopeTag: string;
  page?: Page;
  pageIdOf?: (page: Page) => string | undefined;
  rawPageId?: unknown;
  coalesce: boolean;
  signal: AbortSignal | undefined;
  run: () => Promise<BrowserApprovalResult>;
}): Promise<
  | (CoalescedApprovalResult & { approved: true })
  | (CoalescedApprovalResult & {
      approved: false;
      grantEstablished: boolean;
      grantScope?: "origin" | "session_all";
    })
> {
  const pageKey =
    (params.page && params.pageIdOf ? params.pageIdOf(params.page) : undefined) ??
    (typeof params.rawPageId === "string" ? params.rawPageId.trim() || undefined : undefined);
  const approval = await requestApprovalCoalesced({
    grants: params.grants,
    sessionId: params.sessionId,
    memKey: params.memKey,
    coalesceKey: params.memKey
      ? undefined
      : opaqueApprovalCoalesceKey(params.sessionId, params.scopeTag, pageKey),
    coalesce: params.coalesce,
    signal: params.signal,
    run: params.run,
  });
  if (approval.approved) return { ...approval, approved: true };
  const grantScope = hasBrowserAllWriteGrant(params.grants, params.sessionId)
    ? "session_all"
    : params.memKey && params.grants.has(params.memKey)
      ? "origin"
      : undefined;
  return {
    ...approval,
    approved: false,
    grantEstablished: Boolean(grantScope),
    ...(grantScope ? { grantScope } : {}),
  };
}

export function opaqueApprovalCoalesceKey(
  sessionId: string,
  scopeTag: string,
  pageKey: string | undefined,
): string {
  return `${sessionId}|coalesce:${scopeTag}:${pageKey || "active"}`;
}

/**
 * 并发审批归并（闭合 F1/N-01 & O-01「并发两次 fill(#pw) 一拒一放」）：
 * - 优先按 `(grants实例, memKey)` 归并；不透明源（如 `{html}`/`about:blank`）`memKey` 为空时
 *   回退至调用方提供的 `coalesceKey`，保证同波敏感/受控操作共用同一张审批卡与同一裁决；
 * - 仅在非证书审批、非 tainted、非强制逐次审批时开启；
 * - 前导调用写入 `allow_session`（仅 `memKey` 非空）/ `allow_session_all` 后，跟随者复用记忆放行且不置 `explicitlyApproved`；
 * - 前导调用被拒/超时/不可用时，同波跟随者直接共享相同否定裁决，杜绝分叉与重复弹卡；
 * - 前导调用若仅获单次 `allow` 或自身 `cancelled`，跟随者绝不偷搭便车，独立重新发起审批。
 */
export async function requestApprovalCoalesced(params: {
  grants: Pick<GrantMemory, "has">;
  sessionId: string;
  memKey: string | undefined;
  coalesceKey?: string;
  coalesce: boolean;
  signal: AbortSignal | undefined;
  run: () => Promise<BrowserApprovalResult>;
}): Promise<CoalescedApprovalResult> {
  const { grants, sessionId, memKey, coalesceKey, coalesce, signal, run } = params;
  const effectiveKey = memKey ?? coalesceKey;
  if (!coalesce || !effectiveKey) {
    return await run();
  }
  let map = inFlightApprovalsByGrants.get(grants);
  if (!map) {
    map = new Map();
    inFlightApprovalsByGrants.set(grants, map);
  }
  const existing = map.get(effectiveKey);
  if (existing) {
    const waited = await awaitWithFollowerSignal(existing, signal);
    if (waited.aborted) {
      return { approved: false, denialReason: "cancelled" };
    }
    if (memKey && grants.has(memKey)) {
      return { approved: true, optionId: "allow_session", sharedGrant: true };
    }
    if (hasBrowserAllWriteGrant(grants, sessionId)) {
      return {
        approved: true,
        optionId: "allow_session_all",
        sharedGrant: true,
        sharedAutoBypass: { kind: "all", isWhitelist: false },
      };
    }
    const res = waited.value;
    if (!res.approved && res.denialReason !== "cancelled") {
      return res;
    }
    // 前导仅获单次 allow 或自身已 cancelled → 跟随者不得偷用单次许可，重新独立竞选。
    return await requestApprovalCoalesced(params);
  }
  const leaderPromise = run();
  map.set(effectiveKey, leaderPromise);
  try {
    return await leaderPromise;
  } finally {
    if (map.get(effectiveKey) === leaderPromise) {
      map.delete(effectiveKey);
    }
  }
}
