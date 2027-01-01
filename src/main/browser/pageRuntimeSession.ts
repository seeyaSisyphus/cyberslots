/**
 * PageRuntimeSession —— 逐页活文档易失运行态与页级 Mock/诊断/采集器唯一真源（Step 2.1）。
 *
 * 严格边界（契约 202 / 448）：
 * - 零双写兼容壳：本类独占全部逐页易失态（句柄、逐页 Mock 与 1-to-1 runtime、截图缓存、
 *   CDP/DOM/快照缓存、initScriptCdpIds、pendingDialog、emulation、页级长采集器）；
 * - 跨页会话态（creatingInitialPage/origin/appPages/builtinPageMeta/sessionMocks/mockRegistry/
 *   pendingDialogRegistry/selectedPageId 等）严禁复制到本类，仅经只读 `bucket` 引用访问。
 */

import type { CDPSession, Page } from "playwright-core";

import type { CaptureProvenance } from "../util/captureSurfacePolicy";
import type { CodeCoverageSession } from "./coverageTool";
import type { CoverageLostRecord, PendingCoverageMigration } from "./coverageMigration";
import type { CdpIssueCollectorState } from "./diagnosticsTool";
import type { EmulationState } from "./emulateTool";
import type { PendingDialogEntry } from "./inputTools";
import type {
  MockPageRuntime,
  MockRequestHit,
  MockRouteEntry,
} from "./mockRouteSpec";
import type {
  ExpiredPageMockRecord,
  MockBlockedRequestRecord,
  MockMethodMismatchRecord,
  MockUnmatchedPolicy,
} from "./mockSafety";
import type { ShotClipMap } from "./pageRef";
import type { ActivePerfTrace, PerfTraceReport } from "./performanceTool";
import type { AgentRecordingSession } from "./screencastTool";
import type { ScreenshotSurface } from "./screenshot";
import type { ScreenshotProvenanceRecord } from "./screenshotProvenance";
import { UidRegistry } from "./snapshot";
import type { DomInfoEntry } from "./snapshotWire";
import type { SessionBucket } from "./sessionBucket";

export interface SnapshotBoxEntry {
  x: number;
  y: number;
  width: number;
  height: number;
  role?: string;
  name?: string;
}

export interface InFlightPageMockInstall {
  epoch: number;
  promise: Promise<MockPageRuntime | undefined>;
}

/** 单页运行时会话（由 `SessionBucket.pageSessions` 按 `Page` 索引独占持有）。 */
export class PageRuntimeSession {
  readonly bucket: SessionBucket;
  /** 当前绑定的 Playwright Page 句柄（仅在同源跨进程 builtin 重建时经 `rebindPage` 原地迁移）。 */
  page: Page;
  /** 账本分配的稳定 pageId（可选缓存，真源仍在 PageLedger）。 */
  pageId?: string;
  /** 摘除当前页 dialog 监听（换页 / 回收时调用）。 */
  offPage?: () => void;
  pageUrl?: string;
  pageTitle?: string;
  /** `{html}` 静态注入的合成文档身份（`html-inject://<hash>`），仅在 `page.url()` 为 `about:blank` 时对外暴露。 */
  syntheticDocumentUrl?: string;
  syntheticDocumentHash?: string;

  // ---- 逐页 Mock 规则、1-to-1 运行时与诊断（10 + 3） ----
  pageMocks: MockRouteEntry[] = [];
  mockRuntime?: MockPageRuntime;
  inFlightRuntimeInstall?: InFlightPageMockInstall;
  pageMockResetEpoch = 0;
  pageUnmatchedPolicyOverride?: MockUnmatchedPolicy;
  pageUnmatchedPolicyExplicit?: boolean;
  mockHits?: MockRequestHit[];
  mockMethodMismatches?: MockMethodMismatchRecord[];
  mockBlockedRequests?: MockBlockedRequestRecord[];
  mockUnmatchedPassthroughCount?: number;
  droppedPageMockCount?: number;
  droppedPageMockIds?: string[];
  expiredPageMocks?: ExpiredPageMockRecord[];

  // ---- 视觉与截图缓存（8） ----
  screenshot?: string;
  screenshotUrl?: string;
  screenshotAt = 0;
  shotScale?: { shotW: number; shotH: number; cssW: number; cssH: number };
  shotClipMap?: ShotClipMap;
  lastScreenshotSurface?: ScreenshotSurface;
  lastScreenshotProvenance?: CaptureProvenance;
  lastScreenshotProvenanceRecord?: ScreenshotProvenanceRecord;

  // ---- CDP 与 DOM / 快照（11 + 1） ----
  cdp?: CDPSession;
  cdpForPage?: Page;
  domInfo?: Map<number, DomInfoEntry>;
  domInfoLoaders?: string;
  readonly sensitiveUids = new Set<number>();
  readonly uidRegistry = new UidRegistry();
  snapPage?: Page;
  lastSnapshotText?: string;
  lastSnapshotFullText?: string;
  lastSnapshotFullTruncated?: boolean;
  lastSnapshotBoxes?: Map<number, SnapshotBoxEntry>;
  /** 本 renderer 活会话已安装的 CDP initScript 标识映射（scriptKey -> CDP identifier）。 */
  initScriptCdpIds?: Map<string, string>;
  /** 本页通过 `evaluate_script({ initScriptAction })` 登记的托管脚本 id → CDP identifier。 */
  managedInitScriptCdpIds?: Map<string, string>;

  // ---- 交互与仿真（2；原 pageViewports 退场并入 emulation.viewport） ----
  pendingDialog?: PendingDialogEntry;
  emulation?: EmulationState;

  // ---- 页级长采集器（8） ----
  recording?: AgentRecordingSession;
  perfTrace?: ActivePerfTrace;
  lastPerfReport?: PerfTraceReport;
  cdpIssues?: CdpIssueCollectorState;
  coverage?: CodeCoverageSession;
  pendingCoverageMigration?: PendingCoverageMigration;
  lastCoverageLost?: CoverageLostRecord;
  lastCoverageLostReason?: string;

  /** Wave 4.1 预留：隔离上下文污点身份（默认 undefined）。 */
  secretContextId?: string;

  constructor(bucket: SessionBucket, page: Page, pageId?: string) {
    this.bucket = bucket;
    this.page = page;
    if (pageId) this.pageId = pageId;
  }

  /** 同源跨进程 Page 重建迁移：替换底层 Page 句柄并清空旧 renderer 易失 CDP/快照句柄，保留页级规则与仿真意图。 */
  rebindPage(newPage: Page, pageId?: string): void {
    this.offPage?.();
    this.offPage = undefined;
    this.page = newPage;
    if (pageId) this.pageId = pageId;
    this.cdp = undefined;
    this.cdpForPage = undefined;
    this.domInfo = undefined;
    this.domInfoLoaders = undefined;
    this.sensitiveUids.clear();
    this.uidRegistry.clear();
    this.snapPage = undefined;
    this.lastSnapshotText = undefined;
    this.lastSnapshotFullText = undefined;
    this.lastSnapshotFullTruncated = undefined;
    this.lastSnapshotBoxes = undefined;
    this.initScriptCdpIds = undefined;
    this.mockRuntime = undefined;
    this.inFlightRuntimeInstall = undefined;
    this.screenshot = undefined;
    this.screenshotUrl = undefined;
    this.screenshotAt = 0;
    this.shotScale = undefined;
    this.shotClipMap = undefined;
    for (const entry of this.pageMocks) {
      if (entry.active) entry.page = newPage;
    }
  }
}
