/**
 * fileSaveCoordinator — 工作区文件写盘的跨挂载串行化与安全保存协调器。
 *
 * 解决三类高危数据竞态：
 *  1. 跨挂载并发乱序写盘：同一 `(sessionId, canonicalPath)` 任一时刻最多一个 `fsWrite` 在途，
 *     后续保存排队等待前一次完成，防止旧写晚到把磁盘回退到旧版。
 *  2. 保存中继续输入草稿被旧回包抹掉：写盘成功后先比对 store 中最新快照的 `draft`，
 *     若已产生新输入则保留新 `draft` 仅推进 `baseline`，绝不粗暴清脏。
 *  3. 批量/单标签关闭前磁盘冲突与会话删除墓碑：关闭前写盘先重读磁盘核对 `baseline`、
 *     二进制 NUL、大文件截断与已确认冲突签名；会话已被删除（tombstone）时中止写盘且
 *     禁止回写 store 复活已清理桶。
 */

import { useChatStore } from '../../store/chatStore';
import {
  computeContentSignature,
  isSessionMemoryDeleted,
  panelPathKey,
  peekFilePreviewMemory,
  type CanonicalPathOptions,
} from '../../store/rightPanelMemoryStore';
import { isConflictAcknowledged } from './filePreviewMemory';
import { findFilePreviewSnap } from './workspaceTabs';

const saveChains = new Map<string, Promise<void>>();

export interface FileSavedEvent {
  sessionId: string;
  canonicalKey: string;
  savedDraft: string;
  /** 若写盘期间 store 已存在比 savedDraft 更新的草稿，随事件一并透传防止存活实例用旧 draft 覆盖 store。 */
  newerDraft?: string;
}

const savedListeners = new Set<(ev: FileSavedEvent) => void>();

/** 订阅同 `(sessionId, canonicalPath)` 跨挂载/批量落盘成功事件，让存活 FilePreview 同步推进本地基线 `text`。 */
export function subscribeFileSaved(listener: (ev: FileSavedEvent) => void): () => void {
  savedListeners.add(listener);
  return () => {
    savedListeners.delete(listener);
  };
}

function emitFileSaved(ev: FileSavedEvent): void {
  for (const listener of savedListeners) {
    try {
      listener(ev);
    } catch {
      /* 单个订阅方异常不得影响其他订阅方或写盘链 */
    }
  }
}

function chainKey(sessionId: string, path: string, pathOpts: CanonicalPathOptions): string {
  return `${sessionId}\0${panelPathKey(path, pathOpts)}`;
}

/** 按 `(sessionId, canonicalPath)` 串行化异步保存任务，尾任务结束后自动清理表项零泄漏。 */
export function enqueueFileSave<T>(
  sessionId: string,
  path: string,
  pathOpts: CanonicalPathOptions,
  task: () => Promise<T>,
): Promise<T> {
  const key = chainKey(sessionId, path, pathOpts);
  const prev = saveChains.get(key);
  const run = prev ? prev.then(task, task) : Promise.resolve().then(task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  saveChains.set(key, tail);
  void tail.finally(() => {
    if (saveChains.get(key) === tail) saveChains.delete(key);
  });
  return run;
}

/**
 * 写盘成功后的 store 快照收敛：
 *  - 若会话已进入删除墓碑：禁止回写 store，避免复活已清理桶；
 *  - 若写盘期间用户继续编辑（最新快照的 `draft !== savedDraft`）：保留新草稿，仅将 `baseline` 推进到 `savedDraft`；
 *  - 否则清脏写回 `{ mode, ...full }`。
 * 返回 `stillDirty`：写盘后是否仍有更新的未保存草稿。
 */
export function reconcileSnapshotAfterSave(
  sessionId: string,
  path: string,
  pathOpts: CanonicalPathOptions,
  savedDraft: string,
  stayMode: 'preview' | 'source' | 'edit',
  full: boolean,
): boolean {
  if (isSessionMemoryDeleted(sessionId)) return false;
  const st = useChatStore.getState();
  const found = findFilePreviewSnap(st.filePreviewViews[sessionId], path, pathOpts);
  const targetKey = found?.key ?? path;
  const latestSnap = found?.snap;
  const hasNewerDraft =
    latestSnap?.draft !== undefined &&
    latestSnap.draft !== savedDraft;
  const canonicalKey = panelPathKey(path, pathOpts);
  if (hasNewerDraft) {
    st.setFilePreviewView(sessionId, targetKey, {
      mode: latestSnap.mode,
      draft: latestSnap.draft,
      baseline: savedDraft,
      ...(full || latestSnap.full ? { full: true } : {}),
    });
    emitFileSaved({ sessionId, canonicalKey, savedDraft, newerDraft: latestSnap.draft });
    return true;
  }
  st.setFilePreviewView(sessionId, targetKey, {
    mode: stayMode,
    ...(full ? { full: true } : {}),
  });
  emitFileSaved({ sessionId, canonicalKey, savedDraft });
  return false;
}

export type CloseSaveOutcome =
  | { ok: true; stillDirty: boolean }
  | { ok: false; reason: 'session-deleted' | 'readonly' | 'conflict' | 'error'; message?: string };

/**
 * 批量/单标签「保存并关闭」专用安全写盘：
 * 串行排队 → 会话存活检查 → 只读检查 → 读盘核对基线/二进制/截断/已确认冲突 → 写盘 → 安全收敛快照。
 */
export function safeWriteDraftForClose(params: {
  sessionId: string;
  path: string;
  root: string;
  readOnly: boolean;
}): Promise<CloseSaveOutcome> {
  const { sessionId, path, root, readOnly } = params;
  const pathOpts: CanonicalPathOptions = { root, sessionId };
  return enqueueFileSave(sessionId, path, pathOpts, async (): Promise<CloseSaveOutcome> => {
    if (isSessionMemoryDeleted(sessionId)) {
      return { ok: false, reason: 'session-deleted' };
    }
    if (readOnly) {
      return { ok: false, reason: 'readonly' };
    }

    const found = findFilePreviewSnap(useChatStore.getState().filePreviewViews[sessionId], path, pathOpts);
    const snap = found?.snap;
    const draft = snap?.draft;
    if (!snap || draft === undefined || draft === snap.baseline) {
      return { ok: true, stillDirty: false };
    }

    const full = Boolean(snap.full);
    if (snap.baseline !== undefined) {
      try {
        const disk = await window.cyberslots.fsRead(path, full);
        if (isSessionMemoryDeleted(sessionId)) {
          return { ok: false, reason: 'session-deleted' };
        }
        if (disk.text.slice(0, 8192).includes('\0')) {
          return { ok: false, reason: 'conflict', message: 'binary' };
        }
        const acked = isConflictAcknowledged(sessionId, path, pathOpts, disk.text, draft, snap.baseline);
        if (disk.truncated && !full && !acked) {
          return { ok: false, reason: 'conflict', message: 'truncated' };
        }
        if (disk.text !== snap.baseline && !acked) {
          return { ok: false, reason: 'conflict' };
        }
      } catch (err) {
        if (isSessionMemoryDeleted(sessionId)) {
          return { ok: false, reason: 'session-deleted' };
        }
        // 文件已被外部删除（orphan 态）时允许「保存并关闭」重建文件；权限/占用错误则阻断写入。
        let exists = true;
        try {
          exists = await window.cyberslots.fsExists(path);
        } catch {
          exists = true;
        }
        if (exists) {
          return {
            ok: false,
            reason: 'error',
            message: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }

    if (isSessionMemoryDeleted(sessionId)) {
      return { ok: false, reason: 'session-deleted' };
    }

    try {
      await window.cyberslots.fsWrite(path, draft, root);
    } catch (err) {
      return {
        ok: false,
        reason: 'error',
        message: err instanceof Error ? err.message : String(err),
      };
    }

    if (isSessionMemoryDeleted(sessionId)) {
      return { ok: false, reason: 'session-deleted' };
    }

    const memPost = peekFilePreviewMemory(sessionId, path, pathOpts);
    if (memPost) {
      memPost.contentSignature = computeContentSignature(draft);
      memPost.acknowledgedConflict = null;
    }

    const stillDirty = reconcileSnapshotAfterSave(sessionId, path, pathOpts, draft, snap.mode, full);
    return { ok: true, stillDirty };
  });
}
