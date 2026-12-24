/**
 * snapshotJournal —— 快照元数据日志、默认全量形态判据、代次守卫与原子提交（零反向宿主依赖）。
 *
 * 设计要点：
 * - 不复制快照正文（仅存哈希与元数据），`reclaimMemory` 可独立调用 `dropSnapshotFullTextOnly`
 *   而不推进 `captureSeq`；
 * - `buildBrowserSnapshot` 先把 `domInfo` / `uidRegistry` / `boxes` / `sensitiveUids` 暂存为局部对象，
 *   待 `enrichLiveFormStates` 与 `refreshPageInfo` 全部完成后再经 `commitSnapshotIfCurrent` 同步提交，
 *   防止 `await` 期间清缓存/切页污染新桶，也防止 `targetUid` 过期提前破坏旧快照。
 */

import { createHash } from "node:crypto";

import type { Page } from "playwright-core";

import { BUDGET } from "./budget";
import type { PageRef } from "./pageRef";
import { UidRegistry } from "./snapshot";
import type { DomInfoEntry } from "./snapshotWire";

export interface SnapshotBoxEntry {
  x: number;
  y: number;
  width: number;
  height: number;
  role?: string;
  name?: string;
}

export interface SnapshotMeta {
  page: Page;
  mainLoaderId: string;
  offset: number;
  maxChars: number;
  isDefaultFullShape: boolean;
  revision: number;
  captureSeq: number;
  contentHash: string;
}

interface JournalSlot {
  meta?: SnapshotMeta;
  captureSeq: number;
  revision: number;
}

const journalByRef = new WeakMap<PageRef, JournalSlot>();

function ensureSlot(ref: PageRef): JournalSlot {
  let slot = journalByRef.get(ref);
  if (!slot) {
    slot = { captureSeq: 0, revision: 0 };
    journalByRef.set(ref, slot);
  }
  return slot;
}

export function captureSnapshotSeq(ref: PageRef): number {
  return ensureSlot(ref).captureSeq;
}

/** 清理快照缓存时递增代次并清除元数据，使任何在途旧快照放弃写回。 */
export function invalidateSnapshotJournal(ref: PageRef): number {
  const slot = ensureSlot(ref);
  slot.captureSeq += 1;
  slot.meta = undefined;
  return slot.captureSeq;
}

export function getSnapshotMeta(ref: PageRef): SnapshotMeta | undefined {
  return journalByRef.get(ref)?.meta;
}

export function getSnapshotOffset(ref: PageRef): number {
  return journalByRef.get(ref)?.meta?.offset ?? 0;
}

/**
 * 归一化有效值判据：仅默认全量快照（无 depth/target/boxes/includeValues、offset=0、
 * interestingOnly=true、maxChars=BUDGET.snapshotMaxChars）可作为 `includeSnapshot:"diff"` 基线。
 */
export function isDefaultFullSnapshotShape(
  args: Record<string, unknown>,
  effectiveOffset: number,
  effectiveMaxChars: number,
): boolean {
  return (
    effectiveOffset === 0 &&
    args.depth === undefined &&
    args.target === undefined &&
    args.boxes !== true &&
    args.interestingOnly !== false &&
    args.includeValues !== true &&
    effectiveMaxChars === BUDGET.snapshotMaxChars
  );
}

/** 判断先前快照是否允许作为当前 `page`（及可选 `nextLoaderId`）的默认 diff 基线；禁止空 `loaderId` 判同文档。 */
export function canUseSnapshotAsDiffBaseline(
  meta: SnapshotMeta | undefined,
  ref: PageRef,
  page: Page,
  nextLoaderId?: string,
): boolean {
  if (!meta || ref.snapPage !== page || meta.page !== page || !meta.isDefaultFullShape) {
    return false;
  }
  if (!meta.mainLoaderId) return false;
  if (nextLoaderId !== undefined) {
    return Boolean(nextLoaderId && meta.mainLoaderId === nextLoaderId);
  }
  return true;
}

export function cloneUidRegistryForStage(src: UidRegistry, preserveEntries: boolean): UidRegistry {
  const staged = new UidRegistry();
  if (preserveEntries) {
    staged.restoreEntries(src.exportEntries());
  }
  staged.reserveNext(src.exportNext());
  return staged;
}

function commitUidRegistry(dst: UidRegistry, staged: UidRegistry): void {
  dst.clear();
  dst.restoreEntries(staged.exportEntries());
  dst.reserveNext(staged.exportNext());
}

function hashSnapshotText(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 12);
}

export interface StagedSnapshotCommit {
  expectedSeq: number;
  page: Page;
  mainLoaderId: string;
  domInfo: Map<number, DomInfoEntry>;
  domInfoLoaders: string;
  uidRegistry: UidRegistry;
  sensitiveUids: ReadonlySet<number>;
  boxes: Map<number, SnapshotBoxEntry> | undefined;
  text: string;
  fullText: string;
  fullTruncated: boolean;
  offset: number;
  maxChars: number;
  isDefaultFullShape: boolean;
}

/**
 * 同步原子提交快照：若 `await` 期间发生过缓存失效或另一次提交（`captureSeq !== expectedSeq`），
 * 拒绝覆盖并返回 `false`。
 */
export function commitSnapshotIfCurrent(ref: PageRef, staged: StagedSnapshotCommit): boolean {
  const slot = ensureSlot(ref);
  if (slot.captureSeq !== staged.expectedSeq) {
    return false;
  }
  ref.snapPage = staged.page;
  ref.domInfo = staged.domInfo;
  ref.domInfoLoaders = staged.domInfoLoaders;
  commitUidRegistry(ref.uidRegistry, staged.uidRegistry);
  ref.sensitiveUids.clear();
  for (const uid of staged.sensitiveUids) {
    ref.sensitiveUids.add(uid);
  }
  ref.lastSnapshotBoxes = staged.boxes;
  ref.lastSnapshotText = staged.text;
  ref.lastSnapshotFullText = staged.fullText;
  ref.lastSnapshotFullTruncated = staged.fullTruncated;

  const contentHash = hashSnapshotText(staged.text);
  const prev = slot.meta;
  const sameDoc = Boolean(prev?.mainLoaderId && staged.mainLoaderId && prev.mainLoaderId === staged.mainLoaderId);
  const changed = !prev || prev.page !== staged.page || !sameDoc || prev.contentHash !== contentHash;
  if (changed) {
    slot.revision += 1;
  }
  slot.captureSeq += 1;
  slot.meta = {
    page: staged.page,
    mainLoaderId: staged.mainLoaderId,
    offset: staged.offset,
    maxChars: staged.maxChars,
    isDefaultFullShape: staged.isDefaultFullShape,
    revision: slot.revision,
    captureSeq: slot.captureSeq,
    contentHash,
  };
  return true;
}
