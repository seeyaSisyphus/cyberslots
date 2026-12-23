import { engineDisplayLabel } from '@shared/types';
import type { SessionMeta } from '@shared/types';

export type CardBranchRole = 'parent' | 'switched' | 'fork';

export interface CardDisambiguation {
  /** 引擎短名（如 Claude / Codex / Kimi / DSH）。 */
  engineLabel: string;
  /** 会话模型 ID（空值或非字符串时省略）。 */
  modelId?: string;
  /** 父子 / 分支标识（仅在同名组内有父子或分支关系时生成）。 */
  branchRole?: CardBranchRole;
  /** 会话启动时间（有限正数 createdAt）。 */
  createdAt?: number;
  /** 同组内引擎、模型与分钟级时间仍完全相同时置 true，展示秒级时间以便区分。 */
  showSeconds?: boolean;
}

export interface BuildDisambiguationsOptions {
  /** 空标题在卡片展示层使用的兜底文案（如 `t('sessionFallback')`），避免空标题与字面兜底标题漏判为同名。 */
  fallbackTitle?: string;
  /** 上一轮返回值：字段未变的条目复用原对象引用，避免破坏 `React.memo`。 */
  prev?: ReadonlyMap<string, CardDisambiguation>;
  /** 格式化启动时间时使用的当前时刻（单测可注入）。 */
  now?: number;
}

const EMPTY_DISAMBIGUATIONS: ReadonlyMap<string, CardDisambiguation> = new Map();

function normalizedTitleKey(title: string | undefined, fallbackTitle?: string): string {
  const trimmed = (typeof title === 'string' ? title : '').trim();
  if (trimmed) return trimmed;
  return (fallbackTitle ?? '').trim();
}

function sameDisambiguation(a: CardDisambiguation, b: CardDisambiguation): boolean {
  return (
    a.engineLabel === b.engineLabel &&
    a.modelId === b.modelId &&
    a.branchRole === b.branchRole &&
    a.createdAt === b.createdAt &&
    a.showSeconds === b.showSeconds
  );
}

/**
 * 为总控台当前展示集中「标题相同」的卡片生成轻量区分元信息（引擎/模型、父子分支角色、启动时间）。
 * 标题唯一的卡片不返回条目，保持常规卡面零额外噪声；无同名卡片时直接返回共享空 Map 保持引用稳定。
 */
export function buildDuplicateCardDisambiguations(
  sessions: readonly SessionMeta[],
  opts?: BuildDisambiguationsOptions,
): ReadonlyMap<string, CardDisambiguation> {
  if (sessions.length < 2) return EMPTY_DISAMBIGUATIONS;

  const fallbackTitle = opts?.fallbackTitle;
  const prev = opts?.prev;
  const now = opts?.now ?? Date.now();

  const groups = new Map<string, SessionMeta[]>();
  for (const session of sessions) {
    const key = normalizedTitleKey(session.title, fallbackTitle);
    const list = groups.get(key);
    if (list) list.push(session);
    else groups.set(key, [session]);
  }

  let result: Map<string, CardDisambiguation> | null = null;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const groupIds = new Set(group.map((s) => s.id));
    const parentIds = new Set<string>();
    for (const session of group) {
      if (session.parentId && groupIds.has(session.parentId)) {
        parentIds.add(session.parentId);
      }
    }

    const drafts: Array<{ id: string; info: CardDisambiguation; minuteSig: string }> = [];
    const minuteCounts = new Map<string, number>();
    for (const session of group) {
      const hasParentInGroup = Boolean(session.parentId && groupIds.has(session.parentId));
      const hasChildInGroup = parentIds.has(session.id);
      let branchRole: CardBranchRole | undefined;
      if (session.chained && hasParentInGroup) {
        branchRole = 'switched';
      } else if (hasParentInGroup) {
        branchRole = 'fork';
      } else if (hasChildInGroup) {
        branchRole = 'parent';
      }
      const engineLabel = engineDisplayLabel(session.engine, { short: true });
      const modelId = (typeof session.modelId === 'string' ? session.modelId : '').trim() || undefined;
      const createdAt =
        typeof session.createdAt === 'number' && Number.isFinite(session.createdAt) && session.createdAt > 0
          ? session.createdAt
          : undefined;
      const minuteLabel = createdAt != null ? formatCardStartTime(createdAt, now, false) : '';
      const minuteSig = `${engineLabel}\0${modelId ?? ''}\0${minuteLabel}`;
      minuteCounts.set(minuteSig, (minuteCounts.get(minuteSig) ?? 0) + 1);
      drafts.push({
        id: session.id,
        minuteSig,
        info: {
          engineLabel,
          ...(modelId ? { modelId } : {}),
          ...(branchRole ? { branchRole } : {}),
          ...(createdAt != null ? { createdAt } : {}),
        },
      });
    }

    if (!result) result = new Map<string, CardDisambiguation>();
    for (const draft of drafts) {
      const needsSeconds = draft.info.createdAt != null && (minuteCounts.get(draft.minuteSig) ?? 0) > 1;
      const candidate: CardDisambiguation = needsSeconds
        ? { ...draft.info, showSeconds: true }
        : draft.info;
      const cached = prev?.get(draft.id);
      result.set(draft.id, cached && sameDisambiguation(cached, candidate) ? cached : candidate);
    }
  }

  if (!result) return EMPTY_DISAMBIGUATIONS;
  if (prev && prev.size === result.size) {
    let allSame = true;
    for (const [id, entry] of result) {
      if (prev.get(id) !== entry) {
        allSame = false;
        break;
      }
    }
    if (allSame) return prev;
  }
  return result;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 紧凑启动时刻：当天显示 `HH:mm`（必要时含 `:ss`），跨天显示 `MM-DD HH:mm`（必要时含 `:ss`）。 */
export function formatCardStartTime(createdAt: number, now = Date.now(), withSeconds = false): string {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return '';
  const dt = new Date(createdAt);
  const cur = new Date(now);
  const time = withSeconds
    ? `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}:${pad2(dt.getSeconds())}`
    : `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`;
  const sameDay =
    dt.getFullYear() === cur.getFullYear() &&
    dt.getMonth() === cur.getMonth() &&
    dt.getDate() === cur.getDate();
  if (sameDay) return time;
  return `${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())} ${time}`;
}
