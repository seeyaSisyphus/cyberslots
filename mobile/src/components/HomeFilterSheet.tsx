/**
 * HomeFilterSheet — 首页「排序与视图」浮层卡片。
 *
 * 三段式信息架构（按语义分治控件形态）：
 *  1. 视图置顶：满宽 Segmented 滑动胶囊（按项目 / 平铺）；
 *  2. 排序方式：N 选 1 单选行（accent-soft 柔底 + 右侧对勾）；
 *  3. 过滤规则：无底衬幽灵行 + Switch 拨块（契约 1 去硬线 / 契约 2 去嵌套框 / 契约 149），
 *     整行可点、左侧中性墨色，状态唯一真源由右侧开关承载；平铺视图下「隐藏空组」
 *     常驻置灰不卸载（防高度跳变），保留原偏好。
 */

import { useEffect, useState } from 'react';
import { X } from 'lucide-react';

import { useT } from '../i18n';
import type { MobileMsgKey } from '../i18n';
import { haptics } from '../services/haptics';
import { Segmented } from './Segmented';
import { Sheet } from './Sheet';
import { Ic } from './TurnParts';
import type { SessionSortKey } from './sessionTree';

export const HOME_SORT_OPTIONS: ReadonlyArray<{ key: SessionSortKey; msgKey: MobileMsgKey }> = [
  { key: 'updatedAt', msgKey: 'sortRecent' },
  { key: 'updatedAtAsc', msgKey: 'sortOldest' },
  { key: 'title', msgKey: 'sortTitle' },
  { key: 'status', msgKey: 'sortStatus' },
  { key: 'unread', msgKey: 'sortUnread' },
];

const SORT_STORAGE_KEY = 'cs.mobile.home.sort';
const GROUP_STORAGE_KEY = 'cs.mobile.home.groupByProject';
const HIDE_EMPTY_GROUPS_STORAGE_KEY = 'cs.mobile.home.hideEmptyGroups';

export function useHomeFilterPrefs(): {
  groupByProject: boolean;
  setGroupByProject: (next: boolean) => void;
  sortKey: SessionSortKey;
  setSortKey: (next: SessionSortKey) => void;
  hideEmptyGroups: boolean;
  setHideEmptyGroups: (next: boolean) => void;
} {
  const [groupByProject, setGroupByProject] = useState<boolean>(() => {
    try {
      return localStorage.getItem(GROUP_STORAGE_KEY) !== '0';
    } catch {
      return true;
    }
  });
  const [sortKey, setSortKey] = useState<SessionSortKey>(() => {
    try {
      const v = localStorage.getItem(SORT_STORAGE_KEY);
      return HOME_SORT_OPTIONS.some((o) => o.key === v) ? (v as SessionSortKey) : 'updatedAt';
    } catch {
      return 'updatedAt';
    }
  });
  // 「隐藏无对话的工作区与项目」默认开启：显式存 '0' 才显示空组。
  const [hideEmptyGroups, setHideEmptyGroups] = useState<boolean>(() => {
    try {
      return localStorage.getItem(HIDE_EMPTY_GROUPS_STORAGE_KEY) !== '0';
    } catch {
      return true;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem(SORT_STORAGE_KEY, sortKey);
    } catch {
      /* 隐私模式等不可写场景静默忽略 */
    }
  }, [sortKey]);

  useEffect(() => {
    try {
      localStorage.setItem(GROUP_STORAGE_KEY, groupByProject ? '1' : '0');
    } catch {
      /* 隐私模式等不可写场景静默忽略 */
    }
  }, [groupByProject]);

  useEffect(() => {
    try {
      localStorage.setItem(HIDE_EMPTY_GROUPS_STORAGE_KEY, hideEmptyGroups ? '1' : '0');
    } catch {
      /* 隐私模式等不可写场景静默忽略 */
    }
  }, [hideEmptyGroups]);

  return {
    groupByProject,
    setGroupByProject,
    sortKey,
    setSortKey,
    hideEmptyGroups,
    setHideEmptyGroups,
  };
}

export interface HomeFilterSheetProps {
  open: boolean;
  onClose: () => void;
  groupByProject: boolean;
  onGroupByProjectChange: (next: boolean) => void;
  sortKey: SessionSortKey;
  onSortKeyChange: (next: SessionSortKey) => void;
  pendingOnly: boolean;
  onPendingOnlyChange: (next: boolean) => void;
  hideEmptyGroups: boolean;
  onHideEmptyGroupsChange: (next: boolean) => void;
  filterActive: boolean;
  onReset: () => void;
}

function FilterSwitchRow({
  label,
  checked,
  disabled = false,
  onToggle,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => {
        haptics.impact('light');
        onToggle();
      }}
      className="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-[13px] text-ink transition active:scale-[0.99] active:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-40"
    >
      <span className="min-w-0 flex-1 leading-snug">{label}</span>
      <span
        aria-hidden="true"
        className="flex h-5 w-9 shrink-0 items-center self-center rounded-full transition-colors duration-200"
        style={{ background: checked ? 'var(--accent)' : 'var(--bg-active)' }}
      >
        <span
          className="block h-4 w-4 rounded-full bg-white shadow-sm transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)]"
          style={{ transform: checked ? 'translateX(18px)' : 'translateX(2px)' }}
        />
      </span>
    </button>
  );
}

export function HomeFilterSheet({
  open,
  onClose,
  groupByProject,
  onGroupByProjectChange,
  sortKey,
  onSortKeyChange,
  pendingOnly,
  onPendingOnlyChange,
  hideEmptyGroups,
  onHideEmptyGroupsChange,
  filterActive,
  onReset,
}: HomeFilterSheetProps): JSX.Element {
  const t = useT();

  return (
    <Sheet open={open} onClose={onClose}>
      {/* 顶栏：标题 + 条件显现「重置」 + 1:1 正圆关闭按钮（契约 234） */}
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <span className="text-[14px] font-semibold tracking-tight text-ink">{t('sortAndView')}</span>
        <div className="flex items-center gap-1">
          {filterActive && (
            <button
              type="button"
              onClick={() => {
                haptics.impact('light');
                onReset();
              }}
              className="rounded-lg px-2 py-1 text-[12px] font-medium text-accent transition active:scale-95 active:bg-bg-hover"
            >
              {t('reset')}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              onClose();
            }}
            aria-label={t('close')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          >
            <X size={16} />
          </button>
        </div>
      </div>

      {/* 1. 视图置顶：满宽分段滑动胶囊 */}
      <Segmented
        fullWidth
        size="sm"
        value={groupByProject ? 'project' : 'flat'}
        onChange={(id) => onGroupByProjectChange(id === 'project')}
        options={[
          { id: 'project', label: t('viewByProject'), icon: <Ic name="folder" size={13} /> },
          { id: 'flat', label: t('viewFlat'), icon: <Ic name="list" size={13} /> },
        ]}
      />

      {/* 2. 排序方式：N 选 1 单选列表 */}
      <div className="mb-1 mt-3.5 px-3 text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
        {t('sortBy')}
      </div>
      <div className="space-y-0.5" role="radiogroup" aria-label={t('sortBy')}>
        {HOME_SORT_OPTIONS.map((opt) => {
          const active = opt.key === sortKey;
          return (
            <button
              key={opt.key}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => {
                haptics.selection();
                onSortKeyChange(opt.key);
              }}
              className={`flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-[13px] transition active:scale-[0.99] ${
                active ? 'font-medium text-accent' : 'text-ink active:bg-bg-hover'
              }`}
              style={{ background: active ? 'var(--accent-soft)' : 'transparent' }}
            >
              <span className="min-w-0 flex-1 truncate">{t(opt.msgKey)}</span>
              {active && <Ic name="check" size={14} />}
            </button>
          );
        })}
      </div>

      {/* 3. 过滤规则：无底衬幽灵行 + Switch 拨块（去嵌套灰卡与分割硬线，契约 1 / 2） */}
      <div className="mb-1 mt-3.5 px-3 text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
        {t('filter')}
      </div>
      <div className="space-y-0.5">
        <FilterSwitchRow
          label={t('pendingMergeOnly')}
          checked={pendingOnly}
          onToggle={() => onPendingOnlyChange(!pendingOnly)}
        />
        <FilterSwitchRow
          label={t('hideEmptyGroups')}
          checked={hideEmptyGroups}
          disabled={!groupByProject}
          onToggle={() => onHideEmptyGroupsChange(!hideEmptyGroups)}
        />
      </div>
    </Sheet>
  );
}
