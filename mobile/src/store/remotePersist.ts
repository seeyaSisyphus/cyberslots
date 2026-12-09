/**
 * remotePersist — 手机端 persist 的纯件宿主（无单例、无接线、无副作用）。
 *
 * 只放**可纯化**的持久化语义：持久化键名、草稿上限、PersistedState 类型与
 * partialize 纯函数。刻意不 import store / rpc client / storage ——
 * 依赖方向保持 pages → store → remotePersist，避免循环依赖与模块加载期 TDZ。
 *
 * 契约 20：name 逐字 `cyberlots-remote`、storage 仍由 store 侧组装
 * `createJSONStorage(() => dualStorage)`，三层存储与 cookie 凭据子集不在此处。
 * 契约 35：draftImages / draftDocs 纯内存，绝不进 partialize；queues 的
 * imageDatas / documentDatas 持久化时剥离，只留 imageCount / documentCount。
 * 契约 308：超长草稿只决定「存不存」，整条跳过持久化；**绝不 slice 裁剪内容**。
 */

import type { DraftFileChip } from '@shared/fileChips';
import type { RemoteSelectionRef, RemoteUserAttachment } from '@shared/remote';
import { sanitizeSessionLinkDraftItems, type SessionLinkDraftItem } from '@shared/sessionLink';
import { sanitizeXAgentDispatch, type XAgentDispatchSpec } from '@shared/xagentDispatch';

/** persist 键名（逐字保持，改名会让存量凭据/队列/草稿全部静默丢失）。 */
export const PERSIST_KEY = 'cyberlots-remote';

/** 草稿持久化的单条上限（字符）：**只决定存不存，绝不裁剪内容**。
 *  超限的草稿整条跳过持久化（内存里仍是全量，本次会话内编辑/发送不受影响），
 *  避免长文把 localStorage 配额撑爆、连带把 queues/凭据等其他键一起写失败。
 *  为什么不是 `slice(0, N)`：截断会静默吃掉用户正文，重载后只剩半截且无任何提示
 *  —— 用户侧表现为「草稿被吞了」。宁可整条不持久化（重载后为空、可重新粘贴），
 *  也不给出一份看似完整实则残缺的草稿。 */
export const DRAFT_PERSIST_MAX_CHARS = 200_000;

/** partialize 的输入队列项：store 的 QueuedMessage 是它的结构超集。 */
interface ProjectableQueuedMessage {
  id: string;
  text: string;
  createdAt: number;
  imageCount?: number;
  /** 仅内存：base64 体积大，持久化会撑爆 localStorage，投影时剥离。 */
  imageDatas?: RemoteUserAttachment[];
  documentCount?: number;
  /** 仅内存：同 imageDatas，投影时剥离。 */
  documentDatas?: RemoteUserAttachment[];
  fileAttachments?: string[];
  selections?: RemoteSelectionRef[];
  /** 仅内存：手机本地赛马产物选区快照（体积可能较大，持久化时剥离）。 */
  localSelections?: unknown;
  synced?: boolean;
  retryNonce?: string;
  retryAt?: number;
  fallbackForClientId?: string;
  xagentDispatch?: XAgentDispatchSpec;
  sessionLinks?: SessionLinkDraftItem[];
}

/** 持久化投影后的队列项（imageDatas / documentDatas 已剥离，其余字段逐字保留）。 */
interface PersistedQueuedMessage {
  id: string;
  text: string;
  createdAt: number;
  imageCount?: number;
  documentCount?: number;
  fileAttachments?: string[];
  selections?: RemoteSelectionRef[];
  synced?: boolean;
  retryNonce?: string;
  retryAt?: number;
  fallbackForClientId?: string;
  xagentDispatch?: XAgentDispatchSpec;
  sessionLinks?: SessionLinkDraftItem[];
}

export interface PersistedState {
  relayUrl: string;
  relayCandidates: string[];
  hostId: string;
  deviceToken: string;
  deviceId: string;
  deviceName: string;
  queues: Record<string, ProjectableQueuedMessage[]>;
  /** 输入框草稿（按会话记忆，切换/重开不丢；图片附件不持久化）。 */
  drafts: Record<string, string>;
  /** 输入框文件引用魔法贴草稿（纯路径小对象，随 drafts 持久化防重启丢引用）。 */
  draftFiles: Record<string, DraftFileChip[]>;
  /** 本机已读账（sessionId → 已读到的桌面 updatedAt）。 */
  locallyRead: Record<string, number>;
}

/**
 * persist partialize：恰好 10 个键。
 *
 * - queues：逐会话逐条投影，**剥离 imageDatas / documentDatas**（base64 撑爆配额），
 *   计数取 `*Datas.length || *Count`；text 原样不截断（契约 308）。
 * - drafts：过滤空串；超 DRAFT_PERSIST_MAX_CHARS 整条跳过（不裁剪）；按插入序
 *   slice(-10) —— 因此 setDraft 更新既有键时必须把它挪到对象末尾。
 * - draftFiles：过滤空数组，同样只留最近 10 个会话。
 * - locallyRead：原样持久化（纯数字映射，体积可忽略；上限裁剪在 action 里）。
 */
export function partializePersistedState(s: PersistedState): PersistedState {
  return {
    relayUrl: s.relayUrl,
    relayCandidates: s.relayCandidates,
    hostId: s.hostId,
    deviceToken: s.deviceToken,
    deviceId: s.deviceId,
    deviceName: s.deviceName,
    queues: Object.fromEntries(
      Object.entries(s.queues).map(([sid, list]) => [
        sid,
        list.map(
          (q): PersistedQueuedMessage => ({
            id: q.id,
            text: q.text,
            createdAt: q.createdAt,
            imageCount: q.imageDatas?.length || q.imageCount,
            documentCount: q.documentDatas?.length || q.documentCount,
            fileAttachments: q.fileAttachments,
            ...(q.selections?.length ? { selections: q.selections } : {}),
            synced: q.synced,
            retryNonce: q.retryNonce,
            ...(q.retryAt !== undefined ? { retryAt: q.retryAt } : {}),
            fallbackForClientId: q.fallbackForClientId,
            ...(sanitizeXAgentDispatch(q.xagentDispatch) ? { xagentDispatch: sanitizeXAgentDispatch(q.xagentDispatch) } : {}),
            ...(sanitizeSessionLinkDraftItems(q.sessionLinks)
              ? { sessionLinks: sanitizeSessionLinkDraftItems(q.sessionLinks) }
              : {}),
          }),
        ),
      ]),
    ),
    // 草稿只留最近 10 个会话；**超长草稿整条不持久化**（见
    // DRAFT_PERSIST_MAX_CHARS）—— 绝不裁剪内容，正文永远是用户写的全量。
    drafts: Object.fromEntries(
      Object.entries(s.drafts)
        .filter(([, t]) => t.trim() && t.length <= DRAFT_PERSIST_MAX_CHARS)
        .slice(-10),
    ),
    // 文件魔法贴草稿与 drafts 同口径只留最近 10 个会话（纯路径小对象）。
    draftFiles: Object.fromEntries(
      Object.entries(s.draftFiles ?? {})
        .filter(([, f]) => f.length > 0)
        .slice(-10),
    ),
    // 本机已读账原样持久化（纯数字映射，体积可忽略；上限裁剪在 action 里）。
    locallyRead: s.locallyRead,
  };
}
