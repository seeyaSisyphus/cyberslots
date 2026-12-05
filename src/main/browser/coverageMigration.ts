/**
 * coverageMigration —— `code_coverage` 同源导航 / builtin target 重建存活与跨源失活收敛（B-16）。
 *
 * 边界：只复用 `./coverageTool` 已导出的启停/快照原语，不反向依赖 `BrowserService`；
 * 同源导航自动续接覆盖率并合并前后段资源统计，跨源导航或关页 fail-closed 停止追踪并记录 `COVERAGE_LOST`。
 */

import type { Page } from "playwright-core";

import { L } from "../i18n";
import { withTimeout } from "../util/async";
import {
  beginCoverageSession,
  finalizeCoverageSession,
  mergeCarryoverResourcesIntoReport,
  stopSessionDomains,
  type CoverageResourceReport,
  type CoverageToolHost,
} from "./coverageTool";
import type { PageRef } from "./pageRef";
import { originKeyOfUrl } from "./snapshotWire";

export interface CoverageLostRecord {
  errorCode: "COVERAGE_LOST";
  reason:
    | "cross-origin-navigation"
    | "page-closed"
    | "swap-resume-failed"
    | "swap-harvest-failed"
    | "page-switched";
  fromOrigin: string;
  toOrigin?: string;
  at: number;
  detail?: string;
}

export interface CoverageCarryoverSegment {
  url: string;
  durationMs: number;
  jsSummary?: { totalBytes: number; usedBytes: number; unusedBytes: number; usedPct: number };
  cssSummary?: { totalBytes: number; usedBytes: number; unusedBytes: number; usedPct: number };
  resourcesCount: number;
  resources?: CoverageResourceReport[];
}

export interface PendingCoverageMigration {
  tabKey?: string;
  expectedOrigin: string;
  js: boolean;
  css: boolean;
  callCount: boolean;
  startedAt: number;
  resumedCount?: number;
  segments: CoverageCarryoverSegment[];
}

export { mergeCarryoverResourcesIntoReport as mergeCarryoverIntoCoverageReport };

const PRE_SWAP_HARVEST_TIMEOUT_MS = 2_000;

function tabKeyOfPage(ref: PageRef, page: Page): string | undefined {
  const meta = ref.builtinPageMeta?.get(page);
  return meta ? `${meta.epoch}:${meta.tabId}` : undefined;
}

/** 构造并记录 `COVERAGE_LOST` 失活凭证（跨源/关页/续接失败时 fail-closed，绝不采集新源数据）。 */
export function recordCoverageLost(
  ref: PageRef,
  reason: CoverageLostRecord["reason"],
  fromOrigin: string,
  toOrigin?: string,
  detail?: string,
): CoverageLostRecord {
  const rec: CoverageLostRecord = {
    errorCode: "COVERAGE_LOST",
    reason,
    fromOrigin,
    ...(toOrigin ? { toOrigin } : {}),
    at: Date.now(),
    ...(detail ? { detail } : {}),
  };
  ref.lastCoverageLost = rec;
  ref.lastCoverageLostReason = reason;
  ref.pendingCoverageMigration = undefined;
  return rec;
}

/** `onPageGone` 时同步保存迁移状态（旧 Page 已开始关闭无法发 CDP，保留已有前置段与开关配置）。 */
export function stashCoverageMigrationBeforeGone(
  ref: PageRef,
  page: Page,
  tabKey?: string,
): void {
  const session = ref.coverage;
  if (!session || session.page !== page || session.stopping) return;
  ref.pendingCoverageMigration = {
    tabKey: tabKey ?? tabKeyOfPage(ref, page),
    expectedOrigin: session.expectedOrigin ?? originKeyOfUrl(safeUrl(page)),
    js: session.js,
    css: session.css,
    callCount: Boolean(session.callCount),
    startedAt: session.originalStartedAt ?? session.startedAt,
    resumedCount: session.resumedCount ?? 0,
    segments: [...(session.carriedSegments ?? [])],
  };
}

function safeUrl(page: Page): string {
  try {
    return typeof page.url === "function" ? page.url() : "";
  } catch {
    return "";
  }
}

/** 显式导航/重载前夕收割当前段覆盖率并暂停追踪，防止 Chromium 跨进程/重载丢失字节范围。 */
export async function harvestCoverageBeforeSwap(
  ref: PageRef,
  opts?: { tabKey?: string },
): Promise<boolean> {
  const session = ref.coverage;
  if (!session || session.stopping || session.disposed) return false;
  const tabKey = opts?.tabKey ?? tabKeyOfPage(ref, session.page);
  const expectedOrigin = session.expectedOrigin ?? originKeyOfUrl(safeUrl(session.page));
  const priorSegments = [...(session.carriedSegments ?? [])];

  let harvestedSegment: CoverageCarryoverSegment | undefined;
  try {
    const report = await withTimeout(
      finalizeCoverageSession(
        ref,
        session,
        2_000,
        undefined,
        { expectedOrigin },
        { forCarryoverHarvest: true },
      ),
      PRE_SWAP_HARVEST_TIMEOUT_MS,
      L("导航前收割覆盖率超时", "Timed out harvesting coverage before navigation"),
    );
    const summary = report.summary as
      | {
          js?: CoverageCarryoverSegment["jsSummary"];
          css?: CoverageCarryoverSegment["cssSummary"];
        }
      | undefined;
    harvestedSegment = {
      url: String(report.url ?? ""),
      durationMs: typeof report.durationMs === "number" ? report.durationMs : 0,
      ...(summary?.js ? { jsSummary: summary.js } : {}),
      ...(summary?.css ? { cssSummary: summary.css } : {}),
      resourcesCount: typeof report.totalResources === "number" ? report.totalResources : 0,
      resources: Array.isArray(report.resources) ? (report.resources as CoverageResourceReport[]) : [],
    };
  } catch (err) {
    if (ref.coverage === session) ref.coverage = undefined;
    session.disposed = true;
    session.offListeners();
    await stopSessionDomains(session).catch(() => undefined);
    recordCoverageLost(
      ref,
      "swap-harvest-failed",
      expectedOrigin,
      undefined,
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }

  ref.pendingCoverageMigration = {
    tabKey,
    expectedOrigin,
    js: session.js,
    css: session.css,
    callCount: Boolean(session.callCount),
    startedAt: session.originalStartedAt ?? session.startedAt,
    resumedCount: session.resumedCount ?? 0,
    segments: harvestedSegment ? [...priorSegments, harvestedSegment] : priorSegments,
  };
  ref.lastCoverageLost = undefined;
  ref.lastCoverageLostReason = undefined;
  return true;
}

/** 导航或 target 重建落位后按源站决定续接或 fail-closed 报 `COVERAGE_LOST`。 */
export async function resumePendingCoverageIfSameOrigin(
  host: CoverageToolHost,
  ref: PageRef,
  nextPage: Page,
  opts?: { tabKey?: string; timeoutMs?: number },
): Promise<{ resumed: boolean; lost?: CoverageLostRecord }> {
  const pending = ref.pendingCoverageMigration;
  if (!pending) return { resumed: false };

  const targetTabKey = opts?.tabKey ?? tabKeyOfPage(ref, nextPage);
  if (pending.tabKey && targetTabKey && pending.tabKey !== targetTabKey) {
    return { resumed: false };
  }

  if (nextPage.isClosed()) {
    return {
      resumed: false,
      lost: recordCoverageLost(ref, "page-closed", pending.expectedOrigin),
    };
  }

  const nextOrigin = originKeyOfUrl(safeUrl(nextPage));
  if (nextOrigin !== pending.expectedOrigin) {
    return {
      resumed: false,
      lost: recordCoverageLost(ref, "cross-origin-navigation", pending.expectedOrigin, nextOrigin),
    };
  }

  if (ref.coverage) {
    ref.pendingCoverageMigration = undefined;
    return { resumed: false };
  }

  try {
    const resumed = await beginCoverageSession(
      host,
      ref,
      nextPage,
      { js: pending.js, css: pending.css, callCount: pending.callCount, reload: false },
      opts?.timeoutMs ?? 8_000,
      undefined,
      { expectedOrigin: pending.expectedOrigin },
    );
    resumed.originalStartedAt = pending.startedAt;
    resumed.resumedCount = (pending.resumedCount ?? 0) + 1;
    resumed.carriedSegments = pending.segments;
    ref.pendingCoverageMigration = undefined;
    ref.lastCoverageLost = undefined;
    ref.lastCoverageLostReason = undefined;
    return { resumed: true };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      resumed: false,
      lost: recordCoverageLost(ref, "swap-resume-failed", pending.expectedOrigin, nextOrigin, detail),
    };
  }
}

/** 统一包裹导航/重载/历史跳转的覆盖率迁移：启停前后无条件收割与同源续接/跨源失活收敛。 */
export async function withNavCoverageMigration<T>(
  covHost: CoverageToolHost,
  ref: PageRef,
  page: Page,
  activePageOf: () => Page | undefined,
  runAction: () => Promise<T>,
  shouldMigrate = true,
): Promise<T> {
  if (shouldMigrate && ref.coverage && ref.coverage.page === page && !ref.coverage.stopping) {
    await harvestCoverageBeforeSwap(ref);
  }
  try {
    return await runAction();
  } finally {
    if (ref.pendingCoverageMigration) {
      const afterPage = activePageOf();
      if (afterPage && !afterPage.isClosed()) {
        await resumePendingCoverageIfSameOrigin(covHost, ref, afterPage);
      } else {
        recordCoverageLost(ref, "page-closed", ref.pendingCoverageMigration.expectedOrigin);
      }
    }
  }
}
