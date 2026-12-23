/**
 * ModelVisibilitySheet — 移动端「模型展示管理」（对齐桌面设置页的 ModelVisibility）。
 *
 * 与桌面的关系：同一套数据模型（provider 分组 + 逐行眼睛开关 + 组级批量 + 搜索），
 * 但**触屏语境**不同，三处刻意偏离桌面：
 *   ① 桌面组头的批量按钮是 `opacity-0 group-hover:opacity-100`（hover 揭示）——
 *      触屏没有 hover，那等于按钮不存在。这里改成**常驻**双按钮：`全部隐藏` 与
 *      `全部显示` **同时在场**，与桌面一一对应。
 *      曾经做成「单个按钮按状态切换文案」，被用户否掉（「全部显示和全部隐藏是两个
 *      按钮吧？怎么少一个？」）—— 切换式只呈现一个动作，另一个动作的存在与位置无从
 *      得知，用户得先反推当前态才知道点下去会发生什么。双按钮是**可发现性**优先。
 *      代价是组头更宽，故两个按钮收敛为紧凑胶囊（`h-7` / `text-[11.5px]` / `px-2.5`），
 *      且 provider 名保持 `min-w-0 truncate`、按钮 `shrink-0`，窄屏优先挤名字不折行。
 *   ② 桌面隐藏行用 `opacity-45` —— 那是把**整行**（含点击热区）一起压暗，浅色主题下
 *      文字对比度反而更低（实测 2.93:1 → 本方案 2.56:1，深色 3.23:1 → 5.64:1）。
 *      这里改成**文字与眼睛图标降级**（`text-ink-faint` / `EyeOff`），行底保持中性
 *      （契约 149 去彩色行底）。注意：`--ink-faint` 是设计系统的三级墨色（浅色下本就
 *      低于 WCAG AA，占位符等同款），故浅色下仍不达 AA —— 这是既有设计系统特性，
 *      本方案只是不再**额外**压暗热区、且把深色主题显著改善。
 *   ③ 行高抬到 `min-h-[46px]`（桌面 `py-2` 约 32px 是鼠标尺寸）。
 *
 * 眼睛是**状态指示**而非独立按钮（与桌面同构：桌面眼睛是 `<span>`、整行才是开关）：
 * 一个动作一个触点，避免误触，状态经 `aria-pressed` 暴露。
 *
 * 写入走**增量** `{add,remove}`（见 `HiddenModelsDelta`）：本组件只报「这次改了哪几个
 * slug」，绝不整表下发 —— 整表会替用户没看过的模型做断言并静默抹掉另一端的改动。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, Eye, EyeOff, Search, X } from 'lucide-react';

import { fmtCtxWindow } from '@shared/format';
import { filterModelOptions, groupModelOptions, restoreHiddenVisibilityRows, type ModelOption } from '@shared/modelCatalog';
import { canonicalizeEngineModelIds, canonicalModelAliases } from '@shared/engineModelCatalog';
import type { HiddenModelsDelta } from '@shared/remote';

import { BrandSpinner } from './BrandSpinner';
import { Sheet } from './Sheet';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { haptics } from '../services/haptics';
import { useT } from '../i18n';
import type { RemoteVisibilityRow } from '../rpc/protocol';

export interface VisibilityGroup {
  providerID: string;
  name: string;
  rows: RemoteVisibilityRow[];
}

/** 展示管理行 → 共享选择器条目：分组/过滤走 `@shared/modelCatalog`（与桌面设置页、
 *  对话内模型列表同一份实现），行渲染仍是本组件自有（眼睛开关 / 折叠 / 批量语义不同）。 */
type VisibilityRowOption = RemoteVisibilityRow & ModelOption;

function toVisibilityOption(r: RemoteVisibilityRow, engineLabel = ''): VisibilityRowOption {
  return {
    ...r,
    value: r.slug,
    label: r.label,
    group: r.providerID,
    groupLabel: r.providerName || r.providerID || engineLabel,
  };
}

/** provider 分组，保持目录顺序（首次出现序）—— 分组真源在 `groupModelOptions`。 */
export function buildVisibilityGroups(rows: RemoteVisibilityRow[], engineLabel = ''): VisibilityGroup[] {
  return groupModelOptions(rows.map((row) => toVisibilityOption(row, engineLabel))).map((g) => ({
    providerID: g.group,
    name: g.groupLabel,
    rows: g.items,
  }));
}

/** 命中 slug / 展示名 / provider 名三处（`filterModelOptions` 的三字段口径）。 */
export function filterVisibilityRows(rows: RemoteVisibilityRow[], query: string, engineLabel = ''): RemoteVisibilityRow[] {
  return filterModelOptions(rows.map((row) => toVisibilityOption(row, engineLabel)), query);
}

export function ModelVisibilitySheet({
  open,
  onClose,
  engineLabel,
  engineId,
  rows,
  hiddenList,
  loading,
  failed,
  stale,
  hint,
  onPersist,
  onRetry,
  catalogRows,
  canonicalModelIds,
}: {
  open: boolean;
  onClose: () => void;
  /** 顶栏引擎徽标文案。 */
  engineLabel: string;
  engineId?: string;
  /** **全量**目录行（未过滤黑名单）：隐藏项必须在列表里，否则用户点不回来。 */
  rows: RemoteVisibilityRow[];
  /** `undefined` = 桌面未投影该字段（版本较旧）→ 只读态。 */
  hiddenList: string[] | undefined;
  loading: boolean;
  failed: boolean;
  /** 展示的是上次结果（本次刷新失败）—— 列表仍渲染，只加提示。 */
  stale: boolean;
  hint: string;
  onPersist: (delta: HiddenModelsDelta) => void;
  onRetry: () => void;
  catalogRows?: readonly RemoteVisibilityRow[];
  canonicalModelIds?: readonly string[];
}): JSX.Element | null {
  const t = useT();
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  /** 清空搜索后把焦点还给输入框（连续改词不必再点一次）。 */
  const inputRef = useRef<HTMLInputElement>(null);

  useBackIntercept(open, onClose, { modal: 'model-visibility' });

  // 关闭即复位（同 SelectSheet 的 handleClose 口径）。
  useEffect(() => {
    if (!open) {
      setQuery('');
      setExpanded(new Set());
    }
  }, [open]);

  const canonicalIds = useMemo(
    () => canonicalModelIds ?? (catalogRows ?? rows).map((row) => row.slug),
    [canonicalModelIds, catalogRows, rows],
  );
  const canonicalHidden = useMemo(
    () => canonicalizeEngineModelIds(engineId, hiddenList ?? [], canonicalIds),
    [engineId, hiddenList, canonicalIds],
  );
  const hidden = useMemo(() => new Set(canonicalHidden), [canonicalHidden]);
  const managementRows = useMemo(() => restoreHiddenVisibilityRows(rows, canonicalHidden), [rows, canonicalHidden]);
  const readOnly = hiddenList === undefined;
  const groups = useMemo(
    () => buildVisibilityGroups(managementRows, engineLabel)
      .map((group) => ({ ...group, allRows: group.rows, rows: filterVisibilityRows(group.rows, query, engineLabel) }))
      .filter((group) => group.rows.length > 0),
    [managementRows, query, engineLabel],
  );
  const q = query.trim();

  // 真实目录只有一个 provider 时默认展开；ghost 恢复行不抢占首次播种。
  //
  // 两个约束（都踩过）：
  //  ① 不能在依赖里放 `groups.length` —— 用户每敲一个搜索字符都可能改变分组数，那样会把
  //     `expanded` 整个重置（表现为「一边打字、展开的组一边自己折叠」）。
  //  ② 也不能只看 `[open]` —— 抽屉可以在**目录还在加载时**就被打开（入口只依赖
  //     `selectedEngine`，而目录 RPC 实测 4–46s），那时 `groups.length === 0`，
  //     等目录落地后 effect 不再重跑 → 单 provider 的目录**一行都不显示**，用户得自己点。
  // 故用「一次性播种」：在**首次拿到非空分组**时按规则播种一次，之后交给用户。
  const seededRef = useRef(false);
  useEffect(() => {
    if (!open) {
      seededRef.current = false;
      return;
    }
    const realRows = catalogRows ?? rows;
    const providerIds = new Set(realRows.map((row) => row.providerID));
    if (seededRef.current || loading || providerIds.size === 0) return;
    seededRef.current = true;
    setExpanded(providerIds.size === 1 ? new Set(providerIds) : new Set());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, groups.length, loading, catalogRows]);

  const toggleRow = (slug: string): void => {
    if (readOnly || loading) return;
    haptics.impact('light');
    if (hidden.has(slug)) {
      onPersist({ remove: canonicalModelAliases(engineId, slug, hiddenList ?? [], canonicalIds) });
    } else {
      onPersist({ add: [slug] });
    }
  };

  const toggleGroup = (g: VisibilityGroup & { allRows: RemoteVisibilityRow[] }, hide: boolean): void => {
    if (readOnly || loading || !g.allRows.length) return;
    haptics.impact('medium');
    const slugs = g.allRows.map((r) => r.slug);
    onPersist(hide ? { add: slugs } : {
      remove: [...new Set(slugs.flatMap((slug) => canonicalModelAliases(engineId, slug, hiddenList ?? [], canonicalIds)))],
    });
  };

  const shownTotal = managementRows.filter((r) => !hidden.has(r.slug)).length;

  return (
    <Sheet
      open={open}
      onClose={onClose}
      dock
      portal
      dismissable={false}
      cardClassName="h-[88vh] flex flex-col bg-bg overflow-hidden"
    >
      {/* 顶栏：标题 + 引擎徽标 + 显示计数 + 关闭（契约 42：无手柄、显式关闭键） */}
      <div className="flex shrink-0 items-center gap-2 px-4 pb-2 pt-3">
        <h3 className="shrink-0 text-[15px] font-semibold tracking-tight text-ink">{t('mvTitle')}</h3>
        <span className="shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium text-ink-soft" style={{ background: 'var(--bg-panel)' }}>
          {engineLabel}
        </span>
        <span className="min-w-0 flex-1 truncate text-[11px] tabular-nums text-ink-faint">
          {t('mvShown', { a: shownTotal, b: managementRows.length })}
        </span>
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            onClose();
          }}
          aria-label={t('close')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
        >
          <X size={16} />
        </button>
      </div>

      {/* 搜索（契约 57 同心圆角） */}
      <div className="shrink-0 px-4 pb-2">
        <div className="relative flex items-center rounded-[14px] bg-bg-panel px-3.5 py-2.5">
          <Search size={15} className="shrink-0 text-ink-faint" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('ocSearchModel')}
            className="min-w-0 flex-1 bg-transparent px-2 text-[13.5px] text-ink outline-none placeholder:text-ink-faint"
          />
          {query && (
            <button
              type="button"
              // 触屏：不加 preventDefault 的话，真机上按这一下会先把输入框失焦 →
              // 软键盘当场收起（搜索还没结束）。jsdom 不复现该行为，只能靠这条静态保证。
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => {
                haptics.impact('light');
                setQuery('');
                // 清空后把焦点还给输入框：连续改词不必再点一次。
                inputRef.current?.focus();
              }}
              // 专属词条：同屏若复用 `close`，读屏用户会听到两个「关闭」而无法分辨。
              aria-label={t('mvClearSearch')}
              // 28px 热区（ui.md 296 ② 的下限）；图标本身仍是 13px 视觉尺寸。
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:text-ink"
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      {/* 说明：引擎专属 hint + 当前模型保留规则（手机端无 hover，说明必须外显） */}
      <div className="shrink-0 space-y-1 px-4 pb-2 text-[11px] leading-relaxed text-ink-faint">
        <p>{hint}</p>
        <p>{t('mvCurrentModelNote')}</p>
      </div>

      {readOnly && (
        <div className="mx-4 mb-2 shrink-0 rounded-xl px-3.5 py-2 text-[11.5px] text-ink-faint" style={{ background: 'var(--bg-panel)' }}>
          {t('mvReadOnly')}
        </div>
      )}
      {((stale && !failed) || ((stale || failed) && managementRows.length > 0)) && !loading && (
        <div className="mx-4 mb-2 flex shrink-0 items-center justify-between gap-3 rounded-xl px-3.5 py-2 text-[11.5px] text-ink-faint" style={{ background: 'var(--bg-panel)' }}>
          <span>{t(failed ? 'engineCatalogFailed' : 'engineCatalogStale')}</span>
          <button type="button" onClick={onRetry} className="shrink-0 font-medium text-accent active:scale-95">
            {t('retry')}
          </button>
        </div>
      )}

      {/* 列表区：独立滚动容器（自带滚动条槽位，不与页面滚动互相争抢） */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-8">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-10 text-[12.5px] text-ink-faint">
            <BrandSpinner size={16} color="var(--accent)" />
            <span>{t('loading')}</span>
          </div>
        ) : failed && managementRows.length === 0 ? (
          <div className="flex items-center justify-between gap-3 rounded-2xl bg-bg-panel/75 px-4 py-3.5">
            <span className="text-[12.5px] text-ink-faint">{t('engineCatalogFailed')}</span>
            <button
              type="button"
              onClick={onRetry}
              className="shrink-0 rounded-lg px-2.5 py-1 text-[12px] font-medium text-accent active:scale-95"
              style={{ background: 'var(--bg-active)' }}
            >
              {t('retry')}
            </button>
          </div>
        ) : managementRows.length === 0 ? (
          // 目录确实为空（非失败）：载荷权威，不给重试按钮（点了也还是空）。
          <div className="py-10 text-center text-[12.5px] text-ink-faint">{t('mvEmpty')}</div>
        ) : groups.length === 0 ? (
          <div className="py-10 text-center text-[12.5px] text-ink-faint">{t('ocNoMatch')}</div>
        ) : (
          groups.map((g) => {
            // 搜索时全展开（否则命中项藏在折叠组里，用户以为没搜到）。
            const openGroup = !!q || expanded.has(g.providerID);
            const shown = g.allRows.filter((r) => !hidden.has(r.slug)).length;
            const allHidden = shown === 0;
            return (
              <section key={g.providerID} className="pb-1">
                {/* 组头：左半是折叠开关（大触点），右侧是常驻批量胶囊 */}
                <div className="flex min-h-[46px] items-center gap-2 px-1">
                  <button
                    type="button"
                    onClick={() => {
                      haptics.impact('light');
                      // **函数式更新**：同一批次内连点两个组头时，闭包里的 `expanded`
                      // 对两次点击是同一份快照 —— 用 `new Set(expanded)` 会让后一次覆盖
                      // 前一次（第一个组点了不展开）。`prev =>` 保证每次基于最新值。
                      setExpanded((prev) => {
                        const next = new Set(prev);
                        if (next.has(g.providerID)) next.delete(g.providerID);
                        else next.add(g.providerID);
                        return next;
                      });
                    }}
                    aria-expanded={openGroup}
                    className="flex min-w-0 flex-1 items-center gap-2 py-3 text-left"
                  >
                    <ChevronRight
                      size={14}
                      className={`shrink-0 text-ink-faint transition-transform ${openGroup ? 'rotate-90' : ''}`}
                    />
                    <span className="min-w-0 truncate text-[13.5px] font-medium text-ink">{g.name}</span>
                    <span className={`shrink-0 text-[11.5px] tabular-nums ${allHidden ? 'text-warn' : 'text-ink-faint'}`}>
                      {shown}/{g.allRows.length}
                    </span>
                  </button>
                  {!readOnly && (
                    // 双按钮常驻（对齐桌面）：两个动作各自可见可点，用户不必先反推当前态
                    // 才知道这一下会发生什么。紧凑胶囊（h-7 = 28px，即本仓触控热区下限，
                    // 见 ui.md 296）压住宽度，窄屏由 provider 名 `truncate` 让位，不折行。
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={loading}
                        onClick={() => toggleGroup(g, true)}
                        className="h-7 shrink-0 rounded-full px-2.5 text-[11.5px] font-medium text-ink-soft transition active:scale-95 disabled:opacity-40"
                        style={{ background: 'var(--bg-panel)' }}
                      >
                        {t('mvHideAll')}
                      </button>
                      <button
                        type="button"
                        disabled={loading}
                        onClick={() => toggleGroup(g, false)}
                        className="h-7 shrink-0 rounded-full px-2.5 text-[11.5px] font-medium text-ink-soft transition active:scale-95 disabled:opacity-40"
                        style={{ background: 'var(--bg-panel)' }}
                      >
                        {t('mvShowAll')}
                      </button>
                    </div>
                  )}
                </div>
                {openGroup && (
                  <div className="divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)]">
                    {g.rows.map((r) => {
                      const off = hidden.has(r.slug);
                      return (
                        <button
                          key={r.slug}
                          type="button"
                          disabled={readOnly}
                          onClick={() => toggleRow(r.slug)}
                          aria-pressed={off}
                          aria-label={`${r.label}: ${off ? t('mvShowModel') : t('mvHideModel')}`}
                          className="flex min-h-[46px] w-full items-center gap-2.5 px-3.5 py-3 text-left transition active:bg-bg-hover disabled:opacity-60"
                        >
                          <span className={`min-w-0 flex-1 truncate text-[13px] ${off ? 'text-ink-faint' : 'text-ink'}`}>
                            {r.label}
                          </span>
                          {r.contextWindow ? (
                            <span className="shrink-0 text-[11px] tabular-nums text-ink-faint">
                              {fmtCtxWindow(r.contextWindow)}
                            </span>
                          ) : null}
                          <span aria-hidden className={`shrink-0 ${off ? 'text-ink-faint' : 'text-ink-soft'}`}>
                            {off ? <EyeOff size={15} /> : <Eye size={15} />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })
        )}
      </div>
    </Sheet>
  );
}
