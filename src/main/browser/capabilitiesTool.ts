/**
 * get_capabilities —— 在执行前暴露当前宿主、配额与审批策略，避免到调用时才发现硬阻断。
 */
import type { BrowserAutomationLevel, PermissionMode } from "@shared/types";
import {
  getSecretCredentialsCapability,
  type SecretCredentialsCapability,
} from "./browserSecretTaintGuard";
import type { BrowserHostLike } from "./hostTypes";
import { resolvePageDriver } from "./pageDriver";
import { textResult, type PageToolResult } from "./toolResult";
export { GET_CAPABILITIES_TOOL_DEF } from "./toolDefs";

export interface CapabilitiesToolInput {
  sessionId: string;
  host: BrowserHostLike;
  browserUse: {
    agentTabs?: boolean;
    devtoolsReadPolicy?: "off" | "ask" | "session";
    devtoolsWhitelist?: string[];
    navWhitelist?: string[];
    automationLevel?: BrowserAutomationLevel;
    automationWhitelist?: string[];
  };
  permissionMode?: PermissionMode;
  planMode?: boolean;
  sessionAllowAll?: boolean;
  appTakeover?: boolean;
  approvalChannelAvailable: boolean;
  secretCredentials?: SecretCredentialsCapability;
}

export function runGetCapabilitiesTool(input: CapabilitiesToolInput): PageToolResult {
  const { host, browserUse } = input;
  const driver = resolvePageDriver(host);
  const builtin = driver.isBuiltin;
  const devtoolsEnabled = browserUse.devtoolsReadPolicy !== "off";
  const downloadsAvailable = driver.hasDownloadsCapability();
  const downloadReadAvailable = driver.hasDownloadReadCapability() && devtoolsEnabled;
  const automationLevel: BrowserAutomationLevel = browserUse.automationLevel ?? "off";
  const automationWhitelist = browserUse.automationWhitelist ?? [];
  const sessionAllowAll = input.sessionAllowAll === true;
  const secretCredentials = {
    ...(input.secretCredentials ?? getSecretCredentialsCapability({ host })),
    placeholderFormat: "cs-secret://<leaseId>",
    allowedTarget: "fill.value",
    requiresIsolatedContext: true,
    requiresLease: true,
    note: "Only host-issued one-shot cs-secret://<leaseId> leases are substituted in fill.value on isolatedContext tabs; arbitrary placeholders like $$SECRET$$ are treated as literal text.",
  };
  const approvalTimeoutMs = 120_000;
  const autoAllActive =
    input.permissionMode === "yolo" && input.planMode !== true && automationLevel === "all";
  const autoWhitelistActive =
    input.permissionMode === "yolo" && input.planMode !== true && automationLevel === "whitelist";
  const readBodyUnattended = !devtoolsEnabled
    ? "CAPABILITY_UNSUPPORTED"
    : sessionAllowAll || autoAllActive
      ? "allowed"
      : (browserUse.devtoolsWhitelist?.length ?? 0) > 0 ||
          autoWhitelistActive ||
          browserUse.devtoolsReadPolicy === "session"
        ? "allowed-if-whitelisted-or-granted"
        : "POLICY_DENIED";
  const sensitiveUnattended =
    sessionAllowAll || autoAllActive
      ? "allowed"
      : autoWhitelistActive
        ? "allowed-if-whitelisted"
        : "POLICY_DENIED";
  const downloadReadUnattended = !downloadReadAvailable
    ? "CAPABILITY_UNSUPPORTED"
    : sessionAllowAll || autoAllActive
      ? "allowed"
      : autoWhitelistActive
        ? "allowed-if-whitelisted"
        : "POLICY_DENIED";
  const approvalChannelNote = input.approvalChannelAvailable
    ? "Host UI target attached; unattended requests wait up to approvalTimeoutMs before POLICY_DENIED (timeout)."
    : "No host UI target attached; gated requests deny immediately with POLICY_DENIED (unavailable).";
  const approvalPolicyNote =
    "auto/yolo does NOT bypass hard-floor approvals (planMode, get_storage(values=true), memory_snapshot(mode='heap'), file overwrites, mock_route fetchReal/set-cookie/continueHeaders, tainted/cs-secret://, fsGuard deny, certificateFingerprint) unless separately authorized; session-scoped grants cover fillSensitiveField / downloadRead / click(repeat>1) by exact http(s) origin, certificateFingerprint by origin+fingerprint, and unwhitelisted readResponseBody by hostname. Opt-in automationLevel ('whitelist' or 'all') applies ONLY in yolo && !planMode, and session allow_session_all (sessionAllowAll=true) applies in memory for the current session; neither bypasses hard-floor protections. evaluate_script runs arbitrary page JS and is separate from field-level fillSensitiveField.";
  return textResult(JSON.stringify({
    ok: true,
    hostMode: driver.mode,
    multiTab: builtin ? browserUse.agentTabs === true : input.appTakeover !== true,
    permissionMode: input.permissionMode ?? "default",
    planMode: input.planMode === true,
    automationLevel,
    automationWhitelist,
    sessionAllowAll,
    approvalChannelAvailable: input.approvalChannelAvailable,
    approvalTimeoutMs,
    approvalChannelNote,
    approvalPolicyNote,
    devtoolsReadPolicy: browserUse.devtoolsReadPolicy ?? "ask",
    devtoolsWhitelist: browserUse.devtoolsWhitelist ?? [],
    navWhitelist: browserUse.navWhitelist ?? [],
    tabQuota: driver.tabQuota(input.sessionId) ?? null,
    secretCredentials,
    capabilities: {
      networkMetadata: devtoolsEnabled,
      networkResponseShape: devtoolsEnabled,
      networkResponseBody: devtoolsEnabled,
      downloads: downloadsAvailable,
      downloadRead: downloadReadAvailable,
      historyInitScript: true,
      pageIdDirectTarget: true,
      sessionCertificateTrust: driver.supportsSessionCertTrust,
    },
    actions: [
      {
        action: "readResponseBody",
        available: devtoolsEnabled,
        policy: "approval, session grant, or devtoolsWhitelist",
        unattendedResult: readBodyUnattended,
        fallback: "get_network({ includeBody: false, includeShape: true })",
      },
      {
        action: "fillSensitiveField",
        available: true,
        policy: "approval on first call (including auto/yolo); session grant scoped to exact http(s) origin (per-call if opaque/cross-origin/tainted)",
        unattendedResult: sensitiveUnattended,
      },
      {
        action: "downloadVerify",
        available: downloadsAvailable,
        policy: "read-only, current agent tabs only; no absolute path",
        unattendedResult: downloadsAvailable ? "allowed" : "CAPABILITY_UNSUPPORTED",
      },
      {
        action: "downloadRead",
        available: downloadReadAvailable,
        policy: "approval on first call; session grant scoped to exact download source origin; no absolute path",
        unattendedResult: downloadReadUnattended,
      },
      {
        action: "trustCertificate",
        available: builtin,
        policy: "approval on first call; session grant scoped to exact https origin + fingerprint; never global/persistent",
        unattendedResult: builtin ? "POLICY_DENIED" : "CAPABILITY_UNSUPPORTED",
      },
    ],
  }));
}
