/**
 * policyGate —— 浏览器审批策略闸口（L1-Gate：消费 L0 ToolSpec，向 D17 infra/approvalGate 反向注入）。
 *
 * 绝不被 L3 业务工具反向 import；集中持有 decideGate / grantKey / requiresPerCallApproval /
 * isDevtoolsWhitelisted / buildBrowserApprovalPolicy，消除审批卡与执行闸门双口径漂移。
 */

import type { BrowserToolTier, PermissionMode } from "@shared/types";

import { L } from "../i18n";
import {
  createBrowserDecideGate,
  createBrowserGrantKey,
  hostMatchesWhitelist,
  type BrowserGateDecision,
  type SaveTargetLike,
} from "../infra/approvalGate";
import { approvalPageChangedText } from "./approvalText";
export { approvalPageChangedText };
import { mockRouteGateReason } from "./mockRouteSpec";
import { parseStorageType, storageLabel } from "./storageArgs";
import type { BrowserToolDef } from "./toolDefs";
import {
  effectiveTier,
  hasSavePathArg,
  navigateApprovalReasonSpec,
  perCallApprovalReasonSpec,
  requiresPerCallApprovalSpec,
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
 *   （允许根内新建非覆写文件可命中该域白名单）。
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
      if (!saveTarget || saveTarget.exists) return false;
    }
  }
  return !!host && hostMatchesWhitelist(host, whitelist);
}

export const decideGate = createBrowserDecideGate<BrowserToolDef>({
  effectiveTier,
  requiresPerCallApproval,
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
  readonly grantOnAllow: boolean;
  readonly options: readonly BrowserApprovalOption[];
}

/**
 * 审批卡选项与 `grantOnAllow` 单一策略真源（供 BrowserService.requestApproval 消费）：
 * - 双锁：`hideSessionOption = forcedApproval || memKey === undefined`（绝不移除 forcedApproval）；
 * - 强制逐次审批、敏感字段（memKey=undefined）与覆写既有文件一律仅显示 `['allow', 'reject']`；
 * - 隔离目录/工作区新建文件与自签证书指纹均显示受控范围的「本会话允许」文案；`grantOnAllow` 严禁对落盘调用生效。
 */
export function buildBrowserApprovalPolicy(
  def: BrowserToolDef,
  args: Record<string, unknown>,
  memKey: string | undefined,
  devtoolsReadPolicy: "off" | "ask" | "session" | undefined,
  saveTarget?: SaveTargetLike,
): BrowserApprovalPolicy {
  const tier = effectiveTier(def, args);
  const forcedApproval = requiresPerCallApproval(def, args, undefined, undefined, saveTarget);
  const hideSessionOption = forcedApproval || memKey === undefined;
  const sessionOptionName =
    memKey?.includes("|cert:")
      ? L("本会话允许信任此证书指纹", "Allow trusting this certificate fingerprint for session")
      : memKey?.includes("|save:") && memKey.endsWith(":isolated")
        ? L("本会话允许写入隔离目录", "Allow writing to isolated directory for session")
        : memKey?.includes("|save:")
          ? L("本会话允许写入该目录（仅新建文件）", "Allow writing new files to this directory for session")
          : def.name === "get_network" && memKey?.endsWith(":isolated")
            ? L(
                "本会话允许该域 network 正文写入隔离目录",
                "Allow writing network bodies for this domain to isolated directory",
              )
            : def.name === "get_network" && memKey?.includes(":dir:")
              ? L(
                  "本会话允许该域 network 正文写入该目录（仅新建）",
                  "Allow writing new network body files for this domain to this directory",
                )
              : def.name === "get_network" && (args.includeBody === true || typeof args.responseFilePath === "string")
                ? L("本会话允许该域 network 正文", "Allow network bodies for this domain")
                : L("本会话允许该域", "Allow this domain for session");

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

  const grantOnAllow =
    tier === "inspect" &&
    !forcedApproval &&
    memKey !== undefined &&
    !hasSavePathArg(def, args) &&
    devtoolsReadPolicy === "session";

  return {
    tier,
    forcedApproval,
    hideSessionOption,
    effectiveMemKey: hideSessionOption ? undefined : memKey,
    grantOnAllow,
    options,
  };
}
