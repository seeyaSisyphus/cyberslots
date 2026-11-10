/**
 * engineCliUpdatePolicy — 一键升级的纯策略叶子（契约 448：无 electron / IO / 宿主）。
 *
 * 抽出来不是为了“分层好看”，而是因为 `engineCliUpdate.ts` 已接近分支预算
 * （393/400）：目标解析、认证谓词、装后判定必须可在不 spawn 任何进程的前提下
 * 单测。门面（engineCliUpdate.ts）只做一行委托，不复制判据。
 *
 * 三条不变量：
 *   · latest 已认证 → 升 latest；否则取「最高的已认证且 > current」；
 *   · `allowUncertified` 只放行、不在装后撤销；
 *   · 无认证清单（undefined）的引擎永不因认证回滚。
 */
import { compareVersions } from './npmGlobal';

export type UpdateTargetReason = 'latest' | 'certified-newer' | 'unknown';

export interface ResolveUpdateTargetInput {
  /** registry 上的最新版本（可能未知）。 */
  latest?: string;
  /** 当前已装版本。 */
  current?: string;
  /** 认证清单：`undefined` = 该引擎没有认证体系；`[]` = 有体系、当前零认证版本。 */
  certified?: readonly string[];
  /** 用户显式「仍要升级」：目标仍取 latest（不静默降级到旧认证版）。 */
  allowUncertified?: boolean;
  /** 能否钉住精确版本（npm 锚定 = true；委托更新器 = false）。缺省 true。 */
  pinnable?: boolean;
}

export interface UpdateTargetResolution {
  /** 实际要安装的目标（可能 undefined = 无法确定）。 */
  to?: string;
  /** 目标是否已认证；无认证体系时 undefined。 */
  certified?: boolean;
  reason: UpdateTargetReason;
}

/** 纯函数：解析本次升级目标（钉版本，而不是把 `@latest` 交给 npm 再漂移一次）。 */
export function resolveUpdateTarget({
  latest,
  current,
  certified,
  allowUncertified = false,
  pinnable = true,
}: ResolveUpdateTargetInput): UpdateTargetResolution {
  const isCertified = (version: string | undefined): boolean | undefined => {
    if (certified === undefined) return undefined;
    if (version === undefined) return false;
    return certified.includes(version.trim());
  };

  // 用户显式选择「仍要升级」：目标是 latest。若静默改成旧认证版，等于撤销用户决定。
  if (allowUncertified && latest !== undefined) {
    return { to: latest, certified: isCertified(latest), reason: 'latest' };
  }

  if (latest !== undefined && (certified === undefined || certified.includes(latest.trim()))) {
    return { to: latest, certified: isCertified(latest), reason: 'latest' };
  }

  // 只有能钉住精确版本的安装形态（npm 锚定）才允许「回落到更高的已认证版本」；
  // 委托更新器（self/native）无法指定版本，硬写一个目标只会让更新器照它自己的 latest 走。
  if (pinnable && latest !== undefined && certified !== undefined && certified.length > 0) {
    // 候选必须同时满足：高于当前版本，且**不高于 registry latest**。
    // 缺后一条会在「latest 比认证版本还旧」的异常 registry 上装出「未来版本」，
    // 也会让计划目标与真实可安装范围脱节。
    const newer = certified
      .filter((version) => current === undefined || compareVersions(version, current) > 0)
      .filter((version) => latest === undefined || compareVersions(version, latest) <= 0)
      .sort(compareVersions);
    if (newer.length > 0) {
      const to = newer[newer.length - 1]!;
      return { to, certified: true, reason: 'certified-newer' };
    }
  }

  // latest 不可用或未认证，且没有更高的认证版本：保留 latest（未认证）作为目标，
  // 由认证闸决定是否拦截；不要伪造成“已最新”。
  return {
    to: latest,
    certified: certified === undefined ? undefined : false,
    reason: 'unknown',
  };
}

export interface NeedsCertificationInput {
  /** `undefined` = 无认证体系（永不设闸）；`[]` = 有体系但零认证版本（全部拒绝）。 */
  certifiedList?: readonly string[];
  version?: string;
  allowUncertified?: boolean;
}

/** 装前/装后**同一个**认证谓词：目标未知按未认证处理；无清单引擎不设闸。 */
export function needsCertification({
  certifiedList,
  version,
  allowUncertified = false,
}: NeedsCertificationInput): boolean {
  if (allowUncertified) return false;
  if (certifiedList === undefined) return false;
  if (version === undefined) return true;
  return !certifiedList.includes(version.trim());
}

export type AfterInstallCode =
  | 'ok'
  | 'version-unreadable'
  | 'version-unchanged'
  | 'uncertified-after-install';

export interface DecideAfterInstallInput {
  before?: string;
  after?: string;
  target?: string;
  certifiedList?: readonly string[];
  allowUncertified?: boolean;
  method: 'npm' | 'self';
}

export interface AfterInstallDecision {
  code: AfterInstallCode;
  rollback: boolean;
  reason?: string;
}

/**
 * 装后单一谓词：
 *   · 读不到版本 → 回滚（CLI 可能起不来）；
 *   · 版本仍低于目标 → 回滚（被别处安装遮蔽）；
 *   · 未认证 → 回滚，除非无清单 / 用户显式 allowUncertified；
 *   · self 形态没有 target 时不做认证判定（更新器自己知道是否已最新）。
 */
export function decideAfterInstall({
  before,
  after,
  target,
  certifiedList,
  allowUncertified = false,
  method,
}: DecideAfterInstallInput): AfterInstallDecision {
  if (before !== undefined && after === undefined) {
    return { code: 'version-unreadable', rollback: true, reason: 'version-unreadable' };
  }
  if (target !== undefined && after !== undefined && compareVersions(after, target) < 0) {
    return { code: 'version-unchanged', rollback: true, reason: 'version-unchanged' };
  }
  if (method === 'self' && target === undefined) {
    return { code: 'ok', rollback: false };
  }
  if (allowUncertified) return { code: 'ok', rollback: false };
  if (certifiedList === undefined) return { code: 'ok', rollback: false };
  if (after === undefined) return { code: 'ok', rollback: false };
  if (needsCertification({ certifiedList, version: after })) {
    return {
      code: 'uncertified-after-install',
      rollback: true,
      reason: 'uncertified-after-install',
    };
  }
  return { code: 'ok', rollback: false };
}

export interface ConfirmReceipt {
  engine: string;
  from?: string;
  to?: string;
}

export interface VerifyConfirmReceiptInput {
  receipt?: ConfirmReceipt;
  engine: string;
  from?: string;
  to?: string;
}

export interface VerifyConfirmReceiptResult {
  ok: boolean;
  reason?: 'missing-receipt' | 'engine-mismatch' | 'from-mismatch' | 'to-mismatch';
}

/** 二次确认回执与执行目标必须一致（确认时看到的版本 ≠ 实际安装版本 = 用户被误导）。 */
export function verifyConfirmReceipt({
  receipt,
  engine,
  from,
  to,
}: VerifyConfirmReceiptInput): VerifyConfirmReceiptResult {
  if (receipt === undefined) return { ok: false, reason: 'missing-receipt' };
  if (receipt.engine !== engine) return { ok: false, reason: 'engine-mismatch' };
  if ((receipt.from ?? null) !== (from ?? null)) return { ok: false, reason: 'from-mismatch' };
  if ((receipt.to ?? null) !== (to ?? null)) return { ok: false, reason: 'to-mismatch' };
  return { ok: true };
}
