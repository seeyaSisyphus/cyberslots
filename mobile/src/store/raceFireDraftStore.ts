/**
 * raceFireDraftStore — 手机端赛马发令配置草稿（静默保存与自动恢复）。
 *
 * 独立成模块而非塞进 `remoteStore.ts` / `remotePersist.ts`：
 * - 保持 `PERSIST_KEY = 'cyberlots-remote'` 的 10 键持久化不变量不变；
 * - 文本与配置落独立 localStorage 键（`cs.raceFireDrafts.v1`），按插入序只留最近 10 个会话；
 * - 契约 35：图片与文档附件仅存内存（`mediaBySession`），绝不写入 localStorage；
 * - 契约 308：单条草稿文本超 `DRAFT_PERSIST_MAX_CHARS` 时整条跳过持久化（内存仍保留全量，绝不裁剪）。
 */

import { isPlainRecord } from '@shared/jsonNarrow';
import {
  sanitizeRaceMaxRepairRounds,
  type RaceMaxRepairRounds,
  type RaceWorkflowMode,
} from '@shared/race';
import type { AuditorRole } from '@shared/raceAuditRoles';
import type { EngineId } from '@shared/types';
import type {
  RemoteRaceAdoptStrategy,
  RemoteRacePreJudgeMode,
  RemoteRaceRole,
  RemoteRaceRoleConfig,
} from '../rpc/protocol';
import { DRAFT_PERSIST_MAX_CHARS } from './remotePersist';
import type { DraftDocument, LocalImage } from './remoteStore';

export const RACE_FIRE_DRAFTS_KEY = 'cs.raceFireDrafts.v1';
export const MAX_PERSISTED_RACE_FIRE_DRAFTS = 10;

export interface RaceFireAuditorOverride {
  engine: EngineId;
  modelId?: string;
  effort?: string;
  presetId?: string;
}

export interface PersistedRaceFireDraft {
  mode: RaceWorkflowMode;
  prompt: string;
  sourcePlan: string;
  roles: Record<RemoteRaceRole, RemoteRaceRoleConfig>;
  racerC: boolean;
  preJudgeMode: RemoteRacePreJudgeMode;
  designateStrategy: RemoteRaceAdoptStrategy | '';
  designateComment: string;
  maxRepairRounds: RaceMaxRepairRounds;
  auditorPresetIds: string[];
  auditorOverrides: Partial<Record<AuditorRole, RaceFireAuditorOverride>>;
  /** 用户是否主动改过表单配置（用于区分“空表单自动物化”与“用户手动改过角色/模式”）。 */
  configCustomized?: boolean;
  savedAt: number;
}

export interface RaceFireDraftMedia {
  images: LocalImage[];
  docs: DraftDocument[];
}

export interface RaceFireDraftEntry {
  persisted: PersistedRaceFireDraft | null;
  media: RaceFireDraftMedia;
}

const VALID_MODES = new Set<string>(['full', 'plan_only', 'build_audit', 'audit_repair']);
const VALID_PRE_JUDGE_MODES = new Set<string>(['off', 'suggest', 'auto', 'designate']);

function isValidDraftShape(value: unknown): value is PersistedRaceFireDraft {
  if (!isPlainRecord(value)) return false;
  if (typeof value.mode !== 'string' || !VALID_MODES.has(value.mode)) return false;
  if (typeof value.prompt !== 'string' || typeof value.sourcePlan !== 'string') return false;
  if (typeof value.racerC !== 'boolean') return false;
  if (typeof value.preJudgeMode !== 'string' || !VALID_PRE_JUDGE_MODES.has(value.preJudgeMode)) return false;
  if (typeof value.designateStrategy !== 'string' || typeof value.designateComment !== 'string') return false;
  if (typeof value.savedAt !== 'number' || !Number.isFinite(value.savedAt)) return false;
  if (!isPlainRecord(value.roles)) return false;
  if (!Array.isArray(value.auditorPresetIds)) return false;
  if (!isPlainRecord(value.auditorOverrides)) return false;
  return true;
}

function sanitizeDraftForRestore(raw: PersistedRaceFireDraft): PersistedRaceFireDraft {
  return {
    ...raw,
    maxRepairRounds: sanitizeRaceMaxRepairRounds(raw.maxRepairRounds),
    auditorPresetIds: raw.auditorPresetIds.filter((id): id is string => typeof id === 'string' && id.length > 0),
    auditorOverrides: { ...raw.auditorOverrides },
    roles: { ...raw.roles },
  };
}

function readPersistedDrafts(): Record<string, PersistedRaceFireDraft> {
  try {
    const raw = localStorage.getItem(RACE_FIRE_DRAFTS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return {};
    const out: Record<string, PersistedRaceFireDraft> = {};
    for (const [sid, value] of Object.entries(parsed)) {
      if (sid && isValidDraftShape(value)) {
        out[sid] = sanitizeDraftForRestore(value);
      }
    }
    return out;
  } catch {
    return {};
  }
}

function draftTextLength(draft: PersistedRaceFireDraft): number {
  return draft.prompt.length + draft.sourcePlan.length + draft.designateComment.length;
}

function writePersistedDrafts(all: Record<string, PersistedRaceFireDraft>): void {
  try {
    const entries = Object.entries(all)
      .filter(([, draft]) => draftTextLength(draft) <= DRAFT_PERSIST_MAX_CHARS)
      .slice(-MAX_PERSISTED_RACE_FIRE_DRAFTS);
    if (entries.length === 0) {
      localStorage.removeItem(RACE_FIRE_DRAFTS_KEY);
      return;
    }
    localStorage.setItem(RACE_FIRE_DRAFTS_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // 存储不可用或配额已满时静默降级：内存草稿仍保持完整，不影响连接凭据与当前使用。
  }
}

let draftBySession: Record<string, PersistedRaceFireDraft> = readPersistedDrafts();
let mediaBySession: Record<string, RaceFireDraftMedia> = {};

/** 判断本次关闭是否应保留草稿：有文本/附件或用户改过配置即存，否则清空避免冻结默认配置。 */
export function shouldKeepRaceFireDraft(
  draft: Pick<PersistedRaceFireDraft, 'prompt' | 'sourcePlan' | 'designateComment' | 'configCustomized'>,
  media: RaceFireDraftMedia,
): boolean {
  return Boolean(
    draft.prompt.trim() ||
      draft.sourcePlan.trim() ||
      draft.designateComment.trim() ||
      media.images.length > 0 ||
      media.docs.length > 0 ||
      draft.configCustomized,
  );
}

/** 读取指定会话的发令草稿（文本/配置 + 内存附件）。无任何草稿时返回 null。 */
export function getRaceFireDraft(sessionId: string): RaceFireDraftEntry | null {
  if (!sessionId) return null;
  const persisted = draftBySession[sessionId] ?? null;
  const media = mediaBySession[sessionId] ?? { images: [], docs: [] };
  if (!persisted && media.images.length === 0 && media.docs.length === 0) return null;
  return {
    persisted: persisted ? sanitizeDraftForRestore(persisted) : null,
    media: {
      images: [...media.images],
      docs: [...media.docs],
    },
  };
}

/** 保存指定会话的发令草稿；重写既有键挪到末尾以便 LRU 按最近编辑保留。 */
export function saveRaceFireDraft(
  sessionId: string,
  persisted: PersistedRaceFireDraft,
  media: RaceFireDraftMedia,
): void {
  if (!sessionId) return;
  if (!shouldKeepRaceFireDraft(persisted, media)) {
    clearRaceFireDraft(sessionId);
    return;
  }
  const nextDrafts = { ...draftBySession };
  delete nextDrafts[sessionId];
  nextDrafts[sessionId] = sanitizeDraftForRestore(persisted);
  draftBySession = nextDrafts;

  const nextMedia = { ...mediaBySession };
  if (media.images.length > 0 || media.docs.length > 0) {
    nextMedia[sessionId] = {
      images: [...media.images],
      docs: [...media.docs],
    };
  } else {
    delete nextMedia[sessionId];
  }
  mediaBySession = nextMedia;

  writePersistedDrafts(draftBySession);
}

/** 清除指定会话的发令草稿（发令成功或用户删空回默认时调用）。 */
export function clearRaceFireDraft(sessionId: string): void {
  if (!sessionId) return;
  const hadDraft = sessionId in draftBySession;
  const hadMedia = sessionId in mediaBySession;
  if (!hadDraft && !hadMedia) return;
  if (hadDraft) {
    const nextDrafts = { ...draftBySession };
    delete nextDrafts[sessionId];
    draftBySession = nextDrafts;
    writePersistedDrafts(draftBySession);
  }
  if (hadMedia) {
    const nextMedia = { ...mediaBySession };
    delete nextMedia[sessionId];
    mediaBySession = nextMedia;
  }
}

/** 清空全部内存与持久化草稿（仅测试用）。 */
export function resetRaceFireDrafts(): void {
  draftBySession = {};
  mediaBySession = {};
  try {
    localStorage.removeItem(RACE_FIRE_DRAFTS_KEY);
  } catch {
    // ignore
  }
}
