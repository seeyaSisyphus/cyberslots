/**
 * policyGate —— 浏览器审批策略闸口（L1-Gate：消费 L0 ToolSpec，向 D17 infra/approvalGate 反向注入）。
 *
 * 绝不被 L3 业务工具反向 import；集中持有 decideGate / grantKey / requiresPerCallApproval /
 * isDevtoolsWhitelisted / buildBrowserApprovalPolicy，消除审批卡与执行闸门双口径漂移。
 */

import type { BrowserToolTier, PermissionMode } from "@shared/types";

import { L } from "../i18n";
import { ALLOW_SESSION_ALL_OPTION_ID } from "../infra/approvalBroker";
import {
  createBrowserDecideGate,
  createBrowserGrantKey,
  hostMatchesWhitelist,
  type BrowserGateDecision,
  type SaveTargetLike,
} from "../infra/approvalGate";
import { approvalPageChangedText } from "./approvalText";
export { approvalPageChangedText };
import {
  browserAllWriteGrantKey,
  canAllowSessionAllForBrowserRequest,
} from "./browserAutoPolicy";
import { mockRouteGateReason } from "./mockRouteSpec";
import { parseStorageType, storageLabel } from "./storageArgs";
import type { BrowserToolDef } from "./toolDefs";
import { resolveScopedOptionLabel } from "./scopedGrant";
import {
  effectiveTier,
  hasSavePathArg,
  navigateApprovalReasonSpec,
  perCallApprovalReasonSpec,
  requiresPerCallApprovalSpec,
  requiresScopedApprovalSpec,
  saveApprovalRequiredSpec,
} from "./toolSpec";

export type { SaveTargetLike };
export type GateDecision = BrowserGateDecision;

export function requiresPerCallApproval(
  def: BrowserToolDef,
  args: Record<string, unknown>,
  mode?: PermissionMode,
  planMode?: boolean,
  saveTarget?: SaveTargetLike,
): boolean {
  return requiresPerCallApprovalSpec(def, args, mode, planMode, saveTarget);
}

/**
 * 数据采集白名单命中判定（向后兼容 3/4/5 参调用）：
 * - 仅 `get_network` / `get_storage` 参与（`get_console` 不按域预授权）；
 * - `get_storage(values=true)` 恒 fail-closed 返回 `false`（任何白名单均不绕过真实键值逐次审批）；
 * - `get_network({ responseFilePath })` 缺 `saveTarget` 或覆写已有文件恒 fail-closed 返回 `false`
 *   （仅隔离目录内新建非覆写文件可命中该域白名单；工作区/下载目录新建必须走域+目录审批）。
 */
export function isDevtoolsWhitelisted(
  def: BrowserToolDef,
  host: string,
  whitelist: string[],
  args?: Record<string, unknown>,
  saveTarget?: SaveTargetLike,
): boolean {
  if (effectiveTier(def, args) !== "inspect") return false;
  if (def.name !== "get_network" && def.name !== "get_storage") return false;
  if (args) {
    if (def.name === "get_storage" && args.values === true) return false;
    if (def.name === "get_network" && typeof args.responseFilePath === "string" && args.responseFilePath.trim()) {
      // devtoolsWhitelist 属调试读取白名单：仅放行写入隔离目录且非覆写文件；工作区/下载目录新建须显式走域+目录审批。
      if (!saveTarget || !saveTarget.isolated || saveTarget.exists) return false;
    }
  }
  return !!host && hostMatchesWhitelist(host, whitelist);
}

export const decideGate = createBrowserDecideGate<BrowserToolDef>({
  effectiveTier,
  requiresPerCallApproval,
  requiresScopedApproval: requiresScopedApprovalSpec,
  saveApprovalRequired: saveApprovalRequiredSpec,
  perCallApprovalReason: perCallApprovalReasonSpec,
  navigateApprovalReason: navigateApprovalReasonSpec,
  mockRouteGateReason,
  storageLabel,
  parseStorageType,
});

export const grantKey = createBrowserGrantKey<BrowserToolDef>({
  effectiveTier,
  requiresPerCallApproval,
  hasSavePathArg,
});

export interface BrowserApprovalOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once";
}

export interface BrowserApprovalPolicy {
  readonly tier: BrowserToolTier;
  readonly forcedApproval: boolean;
  readonly hideSessionOption: boolean;
  /** 经双锁收口后实际传入 ApprovalBroker 的 memKey（hideSessionOption=true 时必为 undefined）。 */
  readonly effectiveMemKey: string | undefined;
  /** B（会话级临时 `allow_session_all`）置顶记忆键；仅在非硬底线/非 tainted/非 planMode/非证书审批时签发。 */
  readonly allKey: string | undefined;
  readonly grantOnAllow: boolean;
  /** 自签证书指纹授权延迟到 `trustCertificate` 成功后再以 AgentCertificateTrust 为单一真源落账，不在 Broker 抢先写 grants。 */
  readonly deferGrantCommit: boolean;
  readonly options: readonly BrowserApprovalOption[];
}

function resolveSessionOptionName(
  def: BrowserToolDef,
  args: Record<string, unknown>,
  saveTarget: SaveTargetLike | undefined,
  isCertCall: boolean,
  memKey: string | undefined,
): string {
  if (isCertCall) {
    return L("本会话允许信任此证书指纹", "Allow trusting this certificate fingerprint for session");
  }
  const scopedLabel = resolveScopedOptionLabel(def, args, memKey);
  if (scopedLabel) return scopedLabel;
  const hasSave = hasSavePathArg(def, args);
  if (hasSave && saveTarget && !saveTarget.exists) {
    if (def.name === "get_network") {
      if (saveTarget.isolated) {
        return L(
          "本会话允许该域 network 正文写入隔离目录",
          "Allow writing network bodies for this domain to isolated directory",
        );
      }
      if (saveTarget.rootKind === "downloads") {
        return L(
          "本会话允许该域 network 正文写入下载目录中的该目录（仅新建）",
          "Allow writing new network body files for this domain to this downloads directory",
        );
      }
      return L(
        "本会话允许该域 network 正文写入该目录（仅新建）",
        "Allow writing new network body files for this domain to this directory",
      );
    }
    const overlayWrite = def.name === "take_screenshot" && args.dismissOverlays === true;
    if (saveTarget.isolated) {
      return overlayWrite
        ? L(
            "本会话允许自动关遮罩截图并写入隔离目录",
            "Allow dismissing overlays and saving screenshots to isolated directory for session",
          )
        : L("本会话允许写入隔离目录", "Allow writing to isolated directory for session");
    }
    if (saveTarget.rootKind === "downloads") {
      return overlayWrite
        ? L(
            "本会话允许自动关遮罩截图并写入下载目录中的该目录（仅新建）",
            "Allow dismissing overlays and saving new screenshots to this downloads directory for session",
          )
        : L(
            "本会话允许写入下载目录中的该目录（仅新建文件）",
            "Allow writing new files to this downloads directory for session",
          );
    }
    return overlayWrite
      ? L(
          "本会话允许自动关遮罩截图并写入该目录（仅新建）",
          "Allow dismissing overlays and saving new screenshots to this directory for session",
        )
      : L("本会话允许写入该目录（仅新建文件）", "Allow writing new files to this directory for session");
  }
  if (def.name === "get_network" && (args.includeBody === true || typeof args.responseFilePath === "string")) {
    return L("本会话允许该域 network 正文", "Allow network bodies for this domain");
  }
  return L("本会话允许该域", "Allow this domain for session");
}

/**
 * 审批卡选项与 `grantOnAllow` 单一策略真源（供 BrowserService.requestApproval 消费）：
 * - 双锁：`hideSessionOption = forcedApproval || memKey === undefined`（绝不移除 forcedApproval）；
 * - 强制逐次审批、敏感字段（memKey=undefined）与覆写既有文件一律仅显示 `['allow', 'reject']`；
 * - 文案一律依据结构化 `def/args/saveTarget/isCertCall` 生成，严禁嗅探 `memKey` 字符串（防目录名含 `:isolated`/`|cert:` 误导）；
 * - 自签证书指纹标记 `deferGrantCommit=true`，不在 Broker 抢先写入 `GrantMemory`。
 */
export function buildBrowserApprovalPolicy(
  def: BrowserToolDef,
  args: Record<string, unknown>,
  memKey: string | undefined,
  devtoolsReadPolicy: "off" | "ask" | "session" | undefined,
  saveTarget?: SaveTargetLike,
  sessionOpts?: { sessionId?: string; tainted?: boolean; planMode?: boolean },
): BrowserApprovalPolicy {
  const tier = effectiveTier(def, args);
  const forcedApproval = requiresPerCallApproval(def, args, undefined, undefined, saveTarget);
  const hideSessionOption = forcedApproval || memKey === undefined;
  const isCertCall =
    (def.name === "navigate_page" || def.name === "new_page") &&
    typeof args.certificateFingerprint === "string" &&
    args.certificateFingerprint.trim().length > 0;
  const effectiveMemKey = hideSessionOption ? undefined : memKey;
  const sessionOptionName = resolveSessionOptionName(def, args, saveTarget, isCertCall, effectiveMemKey);

  const options: BrowserApprovalOption[] = hideSessionOption
    ? [
        { optionId: "allow", name: L("本次允许", "Allow once"), kind: "allow_once" },
        { optionId: "reject", name: L("拒绝", "Reject"), kind: "reject_once" },
      ]
    : [
        { optionId: "allow", name: L("本次允许", "Allow once"), kind: "allow_once" },
        { optionId: "allow_session", name: sessionOptionName, kind: "allow_always" },
        { optionId: "reject", name: L("拒绝", "Reject"), kind: "reject_once" },
      ];

  const allowSessionAll =
    Boolean(sessionOpts?.sessionId) &&
    !isCertCall &&
    options.length < 4 &&
    canAllowSessionAllForBrowserRequest({
      forcedApproval,
      tainted: sessionOpts?.tainted === true,
      planMode: sessionOpts?.planMode === true,
    });
  const allKey = allowSessionAll ? browserAllWriteGrantKey(sessionOpts!.sessionId!) : undefined;
  if (allKey) {
    // 恒追加在末位且总选项数 ≤ 4，防止桌面/赛马/浮层 `.slice(0, 4)` 截断或误触默认首项。
    options.push({
      optionId: ALLOW_SESSION_ALL_OPTION_ID,
      name: L("本会话允许全部", "Allow all for session"),
      kind: "allow_always",
    });
  }

  const grantOnAllow =
    tier === "inspect" &&
    !forcedApproval &&
    memKey !== undefined &&
    !hasSavePathArg(def, args) &&
    !(def.name === "downloads" && args.action === "read") &&
    devtoolsReadPolicy === "session";

  return {
    tier,
    forcedApproval,
    hideSessionOption,
    effectiveMemKey,
    allKey,
    grantOnAllow,
    deferGrantCommit: isCertCall,
    options,
  };
}
