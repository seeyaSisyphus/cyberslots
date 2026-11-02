/**
 * SlashSheet — 手机端斜线命令补全弹层（桌面 SlashMenu 同款交互）。
 *
 * 触发：输入框内容仅为 `/token`（/ 开头、无空格无换行）时由 SessionPage
 * 唤起。与桌面同触发条件，实时过滤候选（名称精确 > 前缀 > 子串 > 描述命中），
 * 分 命令组 / 技能组 / 引擎命令组 三区展示。
 * 手机端交互：底部贴在输入卡片上方弹出，点击候选行插入触发词。
 */

import { useEffect, useMemo, useState } from 'react';

import type { RemoteSlashItem } from '../rpc/protocol';
import { client } from '../store/remoteStore';
import { useT } from '../i18n';
import { BrandSpinner } from './BrandSpinner';
interface Props {
  sessionId: string;
  /** 斜线后的查询串（不含 /）；null = 未触发。 */
  query: string | null;
  /** 会话是否 starting（引擎启动中：空结果展示等待态）。 */
  starting: boolean;
  /** 选中候选。 */
  onPick: (name: string) => void;
  onDismiss: () => void;
  /** 输入框原地上浮态：浮于卡片内部底栏上方，避免挤占或顶出标题栏下方空间。 */
  inside?: boolean;
}

/** 过滤 + 排序：与桌面 Composer.slashMatches 同口径。 */
function filterItems(items: RemoteSlashItem[], q: string): RemoteSlashItem[] {
  const low = q.toLowerCase();
  const rank = (it: RemoteSlashItem): number => {
    if (!low) return 0;
    const name = it.name.toLowerCase();
    if (name === low) return 0;
    if (name.startsWith(low)) return 1;
    if (name.includes(low)) return 2;
    return it.description.toLowerCase().includes(low) ? 3 : -1;
  };
  const hit = items.filter((it) => rank(it) >= 0);
  hit.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return [
    ...hit.filter((i) => i.kind === 'command'),
    ...hit.filter((i) => i.kind === 'skill'),
    ...hit.filter((i) => i.kind === 'builtin'),
  ];
}
const SCOPE_BORDER: Record<RemoteSlashItem['scope'], string> = {
  global: 'border-line text-ink-faint',
  project: 'border-accent/40 text-accent',
};

export function SlashSheet({ sessionId, query, starting, onPick, onDismiss, inside = false }: Props): JSX.Element | null {
  const t = useT();

  const kindLabels: Record<RemoteSlashItem['kind'], string> = {
    command: t('slashKindCommand'),
    skill: t('slashKindSkill'),
    builtin: t('slashKindBuiltin'),
  };

  const badgeOf = (item: RemoteSlashItem): { label: string; cls: string } => {
    if (item.kind === 'builtin') return { label: t('slashScopeEngine'), cls: 'border-info/40 text-info' };
    const label = item.scope === 'global' ? t('slashScopeGlobal') : t('slashScopeProject');
    return { label, cls: SCOPE_BORDER[item.scope] };
  };
  const [items, setItems] = useState<RemoteSlashItem[]>([]);
  const [loading, setLoading] = useState(false);

  // 每次打开重新拉（目录扫描轻量；用户可能刚装了新 skill/command）。
  // starting 状态变化（引擎启动完成进入 ready）也重拉以获取刚就绪的推送命令。
  useEffect(() => {
    if (query === null) return;
    let live = true;
    setLoading(true);
    void client
      .call<RemoteSlashItem[]>('slash.list', { sessionId }, 10_000)
      .then((r) => live && setItems(r))
      .catch(() => live && setItems([]))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [sessionId, query !== null, starting]);

  const matches = useMemo(() => (query === null ? [] : filterItems(items, query)), [items, query]);

  if (query === null) return null;

  const empty = matches.length === 0 && !loading;

  // 分组标题在 kind 边界处插入（父组件保证同 kind 连续）。
  let lastKind: RemoteSlashItem['kind'] | null = null;

  return (
    <div
      className={`view-enter overflow-hidden rounded-2xl shadow-lg ${inside ? 'absolute bottom-14 left-3.5 right-3.5 z-30' : 'mb-1.5'}`}
      style={{ border: '1px solid var(--line)', background: 'var(--bg-input)' }}
    >
      <div className="no-scrollbar max-h-56 overflow-y-auto py-1">
        {empty &&
          (starting ? (
            <div className="flex items-center gap-2 px-3 py-2.5 text-[13px]" style={{ color: 'var(--ink-faint)' }}>
              <BrandSpinner size={12} color="var(--accent)" />
              <span>{t('slashEngineStarting')}</span>
            </div>
          ) : (
            <div className="px-3 py-2 text-[13px]" style={{ color: 'var(--ink-faint)' }}>
              {t('slashNoMatches')}
            </div>
          ))}
        {loading && matches.length === 0 && !empty && (
          <div className="flex items-center gap-2 px-3 py-2.5 text-[13px]" style={{ color: 'var(--ink-faint)' }}>
            <BrandSpinner size={12} color="var(--accent)" />
            <span>{t('loading')}</span>
          </div>
        )}
        {matches.map((item) => {
          const showHeader = item.kind !== lastKind;
          lastKind = item.kind;
          const badge = badgeOf(item);
          return (
            <div key={`${item.kind}:${item.name}`}>
              {showHeader && (
                <div className="px-3 pb-0.5 pt-1.5 text-[11px] font-medium" style={{ color: 'var(--ink-faint)' }}>
                  {kindLabels[item.kind]}
                </div>
              )}
              <button
                onClick={() => onPick(item.name)}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left active:opacity-70"
                style={{ background: 'transparent' }}
              >
                <span className="shrink-0 text-[13px] font-medium" style={{ color: 'var(--ink)' }}>
                  /{item.name}
                </span>
                <span
                  className="min-w-0 flex-1 truncate text-right text-[11.5px]"
                  style={{ color: 'var(--ink-faint)' }}
                >
                  {item.description}
                </span>
                <span
                  className={`shrink-0 rounded-md border px-1.5 py-px text-[10px] ${badge.cls}`}
                >
                  {badge.label}
                </span>
              </button>
            </div>
          );
        })}
      </div>
      {/* 底部提示行 */}
      <div
        className="border-t px-3 py-1 text-[10.5px]"
        style={{ borderColor: 'var(--line)', color: 'var(--ink-faint)' }}
      >
        {starting && matches.length === 0 ? t('slashBottomHintStarting') : t('slashBottomHint')}
      </div>
    </div>
  );
}
