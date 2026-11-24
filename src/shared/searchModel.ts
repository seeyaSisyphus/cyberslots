/**
 * searchModel — 跨端会话搜索状态机、折叠判据与键盘导航序列单一真源。
 *
 * 供桌面 `GlobalSearchDialog` / `ArchivedView`、手机 `SearchSheet` 与
 * `@shared-ui/hooks/useSessionSearchController` / `shared-ui` 组件共用。
 * 严格遵守 R2 纯净性（无 React、无 DOM 全局、仅 shared 内部相对依赖）。
 */

import type { SearchFilterMode } from './searchReturn';

export type { SearchFilterMode };

export type SearchPanelPhase = 'idle' | 'loading' | 'empty' | 'results';

export interface ResolveSearchPanelPhaseInput {
  readonly committedQuery: string;
  readonly searching: boolean;
  readonly hasResults: boolean;
  readonly quietRefresh?: boolean;
}

/**
 * 推导搜索面板当前展示阶段：
 * 1. 未提交有效搜索词 → `idle`（展示最近活跃列表或空提示）
 * 2. 主动搜索进行中（非静默对账）→ `loading`（即使旧命中仍在也切到加载态）
 * 3. 无可见分组结果 → `empty`
 * 4. 其余 → `results`
 */
export function resolveSearchPanelPhase({
  committedQuery,
  searching,
  hasResults,
  quietRefresh = false,
}: ResolveSearchPanelPhaseInput): SearchPanelPhase {
  if (!committedQuery.trim()) return 'idle';
  if (searching && !quietRefresh) return 'loading';
  if (!hasResults) return 'empty';
  return 'results';
}

export interface SearchNavHitLike {
  readonly sessionId: string;
  readonly messageId?: string;
  readonly kind?: 'title' | 'content';
  readonly snippet?: string;
  readonly msgKind?: string;
}

export interface SearchGroupLike<THit extends SearchNavHitLike = SearchNavHitLike> {
  readonly sessionId: string;
  readonly title?: string;
  readonly meta?: { readonly title?: string };
  readonly titleHit?: THit;
  readonly contentHits: readonly THit[];
  readonly totalMatches?: number;
}

export type SearchNavItemKind = 'group' | 'title' | 'content';

export interface SearchNavItem<
  TGroup extends SearchGroupLike = SearchGroupLike,
  THit extends SearchNavHitLike = TGroup extends SearchGroupLike<infer H> ? H : SearchNavHitLike,
> {
  readonly key: string;
  readonly sessionId: string;
  readonly kind: SearchNavItemKind;
  readonly group: TGroup;
  readonly hit?: THit;
  readonly messageId?: string;
  readonly snippet: string;
  readonly msgKind?: string;
}

const EMPTY_COLLAPSED: ReadonlySet<string> = new Set();

/**
 * 分组是否允许折叠（契约 227）：
 * 仅当当前过滤模式下确有至少一条正文命中行时才可折叠；
 * 「仅标题」过滤或纯标题命中的分组一律不可折叠。
 */
export function isSearchGroupFoldable<THit extends SearchNavHitLike>(
  group: Pick<SearchGroupLike<THit>, 'contentHits'>,
  filterMode: SearchFilterMode,
): boolean {
  return filterMode !== 'titles' && group.contentHits.length > 0;
}

/**
 * 是否需要渲染分组卡片下的子命中行列表：
 * - `titles`：单层平铺行，不渲染子行（消除重复标题行）
 * - `messages`：仅当存在正文命中行时渲染
 * - `all`：保留「全部」模式既定结构（存在标题命中或正文命中即渲染）
 */
export function shouldRenderSearchHitChildren<THit extends SearchNavHitLike>(
  group: Pick<SearchGroupLike<THit>, 'titleHit' | 'contentHits'>,
  filterMode: SearchFilterMode,
): boolean {
  if (filterMode === 'titles') return false;
  if (filterMode === 'messages') return group.contentHits.length > 0;
  return Boolean(group.titleHit) || group.contentHits.length > 0;
}

function resolveGroupTitle<THit extends SearchNavHitLike>(group: SearchGroupLike<THit>): string {
  return group.meta?.title ?? group.title ?? group.titleHit?.snippet ?? '';
}

/**
 * 构建扁平化键盘导航序列（纯函数）：
 * - `titles`：每个会话仅产出一条 `kind: 'title'` 项（`key: title-<sessionId>`），
 *   不再额外产出 `group-<sessionId>` 项，使 ↑/↓ 单次跨过整条会话且默认游标直落 index 0。
 * - `all` / `messages`：先产出分组头 `group-<sessionId>`；仅当未折叠（或不可折叠）时
 *   追加 `title`（非 `messages` 模式）与 `content`（非 `titles` 模式）子项。
 */
export function buildSearchNavItems<
  TGroup extends SearchGroupLike<THit>,
  THit extends SearchNavHitLike = SearchNavHitLike,
>(
  groups: readonly TGroup[],
  filterMode: SearchFilterMode,
  collapsed: ReadonlySet<string> = EMPTY_COLLAPSED,
): SearchNavItem<TGroup, THit>[] {
  const items: SearchNavItem<TGroup, THit>[] = [];

  for (const g of groups) {
    const title = resolveGroupTitle(g);
    if (filterMode === 'titles') {
      items.push({
        key: `title-${g.sessionId}`,
        sessionId: g.sessionId,
        kind: 'title',
        group: g,
        hit: g.titleHit,
        snippet: title,
      });
      continue;
    }

    items.push({
      key: `group-${g.sessionId}`,
      sessionId: g.sessionId,
      kind: 'group',
      group: g,
      snippet: title,
    });

    if (collapsed.has(g.sessionId) && isSearchGroupFoldable(g, filterMode)) continue;

    if (filterMode !== 'messages' && g.titleHit) {
      items.push({
        key: `title-${g.sessionId}`,
        sessionId: g.sessionId,
        kind: 'title',
        group: g,
        hit: g.titleHit,
        snippet: title,
      });
    }

    for (let i = 0; i < g.contentHits.length; i += 1) {
      const hit = g.contentHits[i]!;
      items.push({
        key: `content-${g.sessionId}-${hit.messageId ?? i}`,
        sessionId: g.sessionId,
        messageId: hit.messageId,
        kind: 'content',
        group: g,
        hit,
        snippet: hit.snippet ?? '',
        msgKind: hit.msgKind,
      });
    }
  }

  return items;
}

/** 计算当前 `filterMode` 下可见命中总数（tab 徽标仍读全量 `counts`）。 */
export function resolveVisibleMatchesCount(
  counts: { readonly all: number; readonly titles: number; readonly messages: number },
  filterMode: SearchFilterMode,
): number {
  if (filterMode === 'titles') return counts.titles;
  if (filterMode === 'messages') return counts.messages;
  return counts.all;
}
