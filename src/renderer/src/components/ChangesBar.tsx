/**
 * ChangesBar — 「N 个文件改动」行条，内嵌输入框顶部（与待办 / Goal 行条同区）：
 * 默认收起仅显示计数与 tracked 条目的 +a/−b 合计，点击展开文件清单（tracked
 * 条目点击跳右侧变更面板 diff；git 不可见条目只展示、挂说明图标）。行内路径
 * = 相对 cwd 目录前缀（弱化色）+ 文件名（FileLabel，与变更面板同规则）。可见性
 * 判定统一在 @shared/changesVisibility（唯一真源，与 Composer 外层容器共用，防空壳条）。
 * 数据复用 useChangedFiles（主进程台账，编辑/回合结束自动重取），不另建推送。
 * 展开/收起走 CollapsibleGroup 高度动画（grid-template-rows 0fr↔1fr 200ms）。
 */

import { FileDiff, GitCommitHorizontal, Info } from 'lucide-react';

import type { SessionChangeEntry } from '@shared/ipc';
import { summarizeChanges } from '@shared/changesVisibility';
import { useRailExpanded } from '../hooks/useRailExpanded';
import { useChatStore } from '../store/chatStore';
import { requestFilePreviewWithFeedback } from '../linkActions';
import { useT } from '../i18n';
import { changeStatCh, DiffStat } from './changeStats';
import { FileLabel } from './changedFilePath';
import { CollapsibleGroup } from './CollapsibleGroup';
import {
  RailHeaderRow,
  RailLeadIcon,
  RailLeadSpacer,
  RailMetrics,
  RailRow,
  RailSubgroupToggle,
} from './railRow';
import { Tip } from './Tip';

/** 中性标注 chip 的统一视觉：10px 小字号、弱描边/弱底、不抢路径与统计的主层级。
 *  只作提示，不使用原生 title（避免与行级 Tip 形成双 tooltip）。 */
const CHANGE_CHIP_CLASS =
  'shrink-0 self-center whitespace-nowrap rounded border border-line/60 bg-bg-input/40 px-1 text-[10px] leading-4 text-ink-faint';

/**
 * 变更行的中性标注 chip（已暂存 / 部分已提交 / 已忽略 / 外部已改 / 纯格式 / 含格式）。
 * 唯一渲染真源：ChangesBar 与 WorkspacePanel 共用，保证两处口径一致。
 * 解释文本以 sr-only 附在 chip 内进入行按钮可访问名；无字段返回 null。
 * 刻意不渲染 verified —— 内容校验结论不做主列表徽标。
 */
export function ChangeEntryChips({
  entry,
  hideIgnoredChip = false,
}: {
  entry: SessionChangeEntry;
  /** 已置身于「已忽略」独立分组或全忽略视图内时省略重复的「已忽略」微标。 */
  hideIgnoredChip?: boolean;
}): JSX.Element | null {
  const t = useT();
  const chips: { label: string; hint: string }[] = [];
  if (entry.gitState === 'staged') {
    chips.push({ label: t('changesStagedChip'), hint: t('changesStagedTip') });
  } else if (entry.gitState === 'partial') {
    chips.push({ label: t('changesPartialChip'), hint: t('changesPartialTip') });
  } else if (entry.gitState === 'ignored' && !hideIgnoredChip) {
    chips.push({ label: t('changesIgnoredChip'), hint: t('changesIgnoredTip') });
  }
  if (entry.externalModified === true) {
    chips.push({ label: t('changesExternalChip'), hint: t('changesExternalTip') });
  }
  if (entry.formatting?.only === true) {
    chips.push({ label: t('changesFormatOnlyChip'), hint: t('changesFormatOnlyTip') });
  } else if (entry.formatting) {
    chips.push({
      label: t('changesFormatChip'),
      hint: t('changesFormatTip', { adds: entry.formatting.adds, dels: entry.formatting.dels }),
    });
  }
  if (chips.length === 0) return null;
  return (
    <>
      {chips.map((c) => (
        <span key={c.label} className={CHANGE_CHIP_CLASS}>
          {c.label}
          <span className="sr-only"> {c.hint}</span>
        </span>
      ))}
    </>
  );
}

/** 行级 tooltip 的标注说明段（与 {@link ChangeEntryChips} 同源）：
 *  调用方按「路径 · Git 状态说明 · 外部已改说明 · 格式说明」合成，全行只出现一个 tooltip。 */
export function changeEntryTips(entry: SessionChangeEntry, t: ReturnType<typeof useT>): string[] {
  const tips: string[] = [];
  if (entry.gitState === 'staged') tips.push(t('changesStagedTip'));
  else if (entry.gitState === 'partial') tips.push(t('changesPartialTip'));
  else if (entry.gitState === 'ignored') tips.push(t('changesIgnoredTip'));
  if (entry.externalModified === true) tips.push(t('changesExternalTip'));
  if (entry.formatting?.only === true) {
    tips.push(t('changesFormatOnlyTip'));
  } else if (entry.formatting) {
    tips.push(t('changesFormatTip', { adds: entry.formatting.adds, dels: entry.formatting.dels }));
  }
  return tips;
}

export default function ChangesBar({
  sessionId,
  entries,
  dismissKey,
}: {
  sessionId: string;
  entries: SessionChangeEntry[];
  /** 关闭键由父级（Composer，经 useChangesRailState）传入：所见清单与所落键
   *  同源同快照，杜绝叶子组件自起取数实例造成的键-清单分叉。 */
  dismissKey: string;
}): JSX.Element {
  const t = useT();
  // 三处展开态互相独立（root / committed / ignored），按会话持久化。
  const { open, toggle } = useRailExpanded({ sessionId, railId: 'changes' });
  // 部分提交时，输入框上方紧凑展开区里「已提交」子组默认折叠，优先露出待提交项。
  const { open: committedOpen, toggle: toggleCommitted } = useRailExpanded({
    sessionId,
    railId: 'changes',
    section: 'committed',
  });
  // 方案 3A：已忽略分组与待提交/已提交并存时默认折叠。
  const { open: ignoredOpen, toggle: toggleIgnored } = useRailExpanded({
    sessionId,
    railId: 'changes',
    section: 'ignored',
  });
  // 行内目录前缀以会话 cwd 为基准（影子 git 跟踪根 = cwd）。
  const cwd = useChatStore((s) => s.sessions.find((x) => x.id === sessionId)?.cwd ?? '');
  const summary = summarizeChanges(entries);
  const tracked = entries.filter((e) => e.tracked !== false);
  // 统计列宽：合计 + 全部 tracked 行一起取最长「+N」「−N」（tracked:false 行无统计，不参与）。
  const statCh = changeStatCh([...tracked, { adds: summary.activeAdds, dels: summary.activeDels }]);

  const title = summary.allIgnored
    ? t('wsChangesAllIgnored', { n: summary.ignoredCount })
    : summary.allCommitted
      ? t('wsChangesAllCommitted', { n: summary.committedCount })
      : summary.partialCommitted
        ? t('wsChangesPendingCount', { n: summary.uncommittedCount })
        : t('wsChangesCount', { n: summary.uncommittedCount });

  const renderEntryRow = (e: SessionChangeEntry, mode: 'uncommitted' | 'committed' | 'ignored'): JSX.Element => {
    const committedRow = mode === 'committed';
    const ignoredRow = mode === 'ignored';
    const mutedRow = committedRow || ignoredRow;
    const untracked = e.tracked === false;
    const tips = committedRow
      ? [e.path, t('wsCommittedTip'), ...changeEntryTips(e, t)]
      : untracked && ignoredRow
        ? [e.path, t('wsIgnoredPreviewTip')]
        : [e.path, ...changeEntryTips(e, t)];
    return (
      <RailRow as="li" key={e.path} className={`text-ui ${mutedRow ? 'opacity-70 transition-opacity hover:opacity-100' : ''}`}>
        {committedRow ? (
          <RailLeadIcon tone="text-ok">
            <GitCommitHorizontal size={11} />
          </RailLeadIcon>
        ) : (
          <RailLeadSpacer />
        )}
        {untracked ? (
          // 无影子基线文件（方案 1A .gitignore E2 文件 / git add -f 强跟文件 / 嵌套仓等）：
          // 无伪行数统计、不打开伪 diff，与移动端同构点击直达文件预览看现盘内容。
          <>
            <Tip
              content={
                ignoredRow
                  ? tips.join(' · ')
                  : [...tips, t('wsUntrackedFileTitle')].join(' · ')
              }
            >
              <button
                onClick={() => void requestFilePreviewWithFeedback(sessionId, e.path)}
                className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-left"
              >
                <FileLabel path={e.path} name={e.name} root={cwd} faint tip={false} />
                <ChangeEntryChips entry={e} hideIgnoredChip={ignoredRow} />
                {!mutedRow && e.status === 'accepted' && (
                  <span className="shrink-0 self-center rounded bg-ok/10 px-1 text-[10px] text-ok">{t('wsAcceptedFile')}</span>
                )}
                {!ignoredRow && (
                  <span className="shrink-0 self-center text-ink-faint">
                    <Info size={12} />
                  </span>
                )}
              </button>
            </Tip>
          </>
        ) : (
          <>
            <Tip content={tips.join(' · ')}>
              <button
                onClick={() => useChatStore.getState().requestChangePreview(sessionId, e.path)}
                className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-left"
              >
                <FileLabel path={e.path} name={e.name} root={cwd} faint={mutedRow} tip={false} />
                <ChangeEntryChips entry={e} hideIgnoredChip={ignoredRow} />
                {!mutedRow && e.status === 'accepted' && (
                  <span className="shrink-0 self-center rounded bg-ok/10 px-1 text-[10px] text-ok">{t('wsAcceptedFile')}</span>
                )}
              </button>
            </Tip>
            <RailMetrics>
              <DiffStat adds={e.adds} dels={e.dels} ch={statCh} />
            </RailMetrics>
          </>
        )}
      </RailRow>
    );
  };

  const showBadge = summary.partialCommitted || (!summary.allIgnored && summary.hasIgnored);

  return (
    <div className="border-b border-line bg-bg-panel/60">
      {/* 行条网格唯一真源：<RailHeaderRow> 左右对称 12px，标题内联箭头 + 悬停滑出隐藏钮，
          统计列常态与展开文件行同落 R-12。 */}
      <RailHeaderRow
        icon={<FileDiff size={13} strokeWidth={2} />}
        iconTone={summary.allCommitted ? 'text-ok' : summary.allIgnored ? 'text-ink-faint' : 'text-ink-soft'}
        title={title}
        badge={
          showBadge ? (
            <span className="flex shrink-0 items-center gap-1.5 text-[11px]">
              {summary.partialCommitted && (
                <span className="text-ok">· {t('wsChangesCommittedCount', { n: summary.committedCount })}</span>
              )}
              {!summary.allIgnored && summary.hasIgnored && (
                <span className="text-ink-faint">· {t('wsChangesIgnoredCount', { n: summary.ignoredCount })}</span>
              )}
            </span>
          ) : undefined
        }
        onClick={toggle}
        expanded={open}
        metrics={
          !summary.hasActiveTracked ? undefined : summary.allCommitted || summary.allIgnored ? (
            <span className="opacity-60">
              <DiffStat adds={summary.activeAdds} dels={summary.activeDels} ch={statCh} />
            </span>
          ) : (
            <DiffStat adds={summary.activeAdds} dels={summary.activeDels} ch={statCh} />
          )
        }
        dismiss={{
          label: t('changesDismissHint'),
          onClick: () => useChatStore.getState().dismissChanges(sessionId, dismissKey),
        }}
      />
      <CollapsibleGroup expanded={open}>
        {/* 清单行与主行同一网格（<RailRow as="li">）：无图标行用 <RailLeadSpacer> 占位，
            文件名仍起于 36px；统计列落 RailMetrics，与主行合计同一条 R-56 垂线。 */}
        <div className="no-scrollbar max-h-44 overflow-y-auto pb-2 pt-0.5">
          {summary.allIgnored ? (
            <ul className="space-y-1">
              {summary.ignored.map((e) => renderEntryRow(e, 'ignored'))}
            </ul>
          ) : (
            <>
              <ul className="space-y-1">
                {(summary.uncommittedCount > 0 ? summary.uncommitted : summary.committed).map((e) =>
                  renderEntryRow(e, summary.uncommittedCount > 0 ? 'uncommitted' : 'committed'),
                )}
              </ul>
              {summary.partialCommitted && (
                <>
                  <RailSubgroupToggle
                    label={t('wsChangesCommittedSection', { n: summary.committedCount })}
                    expanded={committedOpen}
                    onClick={toggleCommitted}
                    tone="text-ok/85"
                  />
                  <CollapsibleGroup expanded={committedOpen}>
                    <ul className="space-y-1 pt-0.5">
                      {summary.committed.map((e) => renderEntryRow(e, 'committed'))}
                    </ul>
                  </CollapsibleGroup>
                </>
              )}
              {summary.hasIgnored && (
                <>
                  <RailSubgroupToggle
                    label={t('wsChangesIgnoredSection', { n: summary.ignoredCount })}
                    expanded={ignoredOpen}
                    onClick={toggleIgnored}
                    tone="text-ink-faint"
                  />
                  <CollapsibleGroup expanded={ignoredOpen}>
                    <ul className="space-y-1 pt-0.5">
                      {summary.ignored.map((e) => renderEntryRow(e, 'ignored'))}
                    </ul>
                  </CollapsibleGroup>
                </>
              )}
            </>
          )}
        </div>
      </CollapsibleGroup>
    </div>
  );
}
