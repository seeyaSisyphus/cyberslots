/**
 * ChangesBar — 「N 个文件改动」行条，内嵌输入框顶部（与待办 / Goal 行条同区）：
 * 默认收起仅显示计数与 tracked 条目的 +a/−b 合计，点击展开文件清单（tracked
 * 条目点击跳右侧变更面板 diff；git 不可见条目只展示、挂说明图标）。行内路径
 * = 相对 cwd 目录前缀（弱化色）+ 文件名（FileLabel，与变更面板同规则）。可见性
 * 判定统一在 @shared/changesVisibility（唯一真源，与 Composer 外层容器共用，防空壳条）。
 * 数据复用 useChangedFiles（主进程台账，编辑/回合结束自动重取），不另建推送。
 * 展开/收起走 CollapsibleGroup 高度动画（grid-template-rows 0fr↔1fr 200ms）。
 */

import { useState } from 'react';
import { FileDiff, Info } from 'lucide-react';

import type { SessionChangeEntry } from '@shared/ipc';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { changesSignature } from '@shared/changesVisibility';
import { changeStatCh, DiffStat } from './changeStats';
import { FileLabel } from './changedFilePath';
import { CollapsibleGroup } from './CollapsibleGroup';
import { RailChevron, RailHeaderButton, RailHeaderRow, RailLeadIcon, RailLeadSpacer, RailMetrics, RailRow, RailTrail } from './railRow';
import { Tip } from './Tip';

/** 中性标注 chip 的统一视觉：10px 小字号、弱描边/弱底、不抢路径与统计的主层级。
 *  只作提示，不使用原生 title（避免与行级 Tip 形成双 tooltip）。 */
const CHANGE_CHIP_CLASS =
  'shrink-0 self-center whitespace-nowrap rounded border border-line/60 bg-bg-input/40 px-1 text-[10px] leading-4 text-ink-faint';

/**
 * 变更行的中性标注 chip（外部已改 / 纯格式 / 含格式）。
 * 唯一渲染真源：ChangesBar 与 WorkspacePanel 共用，保证两处口径一致。
 * 解释文本以 sr-only 附在 chip 内进入行按钮可访问名；无字段返回 null。
 * 刻意不渲染 verified —— 内容校验结论不做主列表徽标。
 */
export function ChangeEntryChips({ entry }: { entry: SessionChangeEntry }): JSX.Element | null {
  const t = useT();
  const chips: { label: string; hint: string }[] = [];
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
 *  调用方按「路径 · 外部已改说明 · 格式说明」合成，全行只出现一个 tooltip。 */
export function changeEntryTips(entry: SessionChangeEntry, t: ReturnType<typeof useT>): string[] {
  const tips: string[] = [];
  if (entry.externalModified === true) tips.push(t('changesExternalTip'));
  if (entry.formatting?.only === true) {
    tips.push(t('changesFormatOnlyTip'));
  } else if (entry.formatting) {
    tips.push(t('changesFormatTip', { adds: entry.formatting.adds, dels: entry.formatting.dels }));
  }
  return tips;
}

export default function ChangesBar({ sessionId, entries }: { sessionId: string; entries: SessionChangeEntry[] }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  // 行内目录前缀以会话 cwd 为基准（影子 git 跟踪根 = cwd）。
  const cwd = useChatStore((s) => s.sessions.find((x) => x.id === sessionId)?.cwd ?? '');
  // 合计只计 tracked 条目 —— git 不可见条目恒 0/0，展示出来反而误导。
  const tracked = entries.filter((e) => e.tracked !== false);
  const adds = tracked.reduce((n, e) => n + e.adds, 0);
  const dels = tracked.reduce((n, e) => n + e.dels, 0);
  // 统计列宽：合计 + 全部 tracked 行一起取最长「+N」「−N」（tracked:false 行无统计，不参与）。
  const statCh = changeStatCh([...tracked, { adds, dels }]);

  return (
    <div className="border-b border-line bg-bg-panel/60">
      {/* 行条网格唯一真源：<RailHeaderRow> 恒定 32px 隐藏槽，尾标槽（箭头）恒在右缘
          R-32、指标列右缘恒 R-56 —— 与全部同类行条逐像素贯通（契约 256 / 441 / 542）。 */}
      <RailHeaderRow
        dismiss={{
          label: t('changesDismissHint'),
          onClick: () => useChatStore.getState().dismissChanges(sessionId, changesSignature(entries)),
        }}
      >
        <RailHeaderButton onClick={() => setOpen(!open)} expanded={open}>
          <RailLeadIcon tone="text-ink-soft">
            <FileDiff size={13} strokeWidth={2} />
          </RailLeadIcon>
          <span data-rail-title className="shrink-0 font-medium text-ink">{t('wsChangesCount', { n: entries.length })}</span>
          <span className="flex-1" />
          <RailMetrics>
            <DiffStat adds={adds} dels={dels} ch={statCh} />
          </RailMetrics>
          <RailTrail>
            <RailChevron expanded={open} />
          </RailTrail>
        </RailHeaderButton>
      </RailHeaderRow>
      <CollapsibleGroup expanded={open}>
        {/* 清单行与主行同一网格（<RailRow as="li">）：无图标行用 <RailLeadSpacer> 占位，
            文件名仍起于 36px；统计列落 RailMetrics，与主行合计同一条 R-56 垂线。 */}
        <ul className="no-scrollbar max-h-44 space-y-1 overflow-y-auto pb-2 pt-0.5">
          {entries.map((e) => {
            const untracked = e.tracked === false;
            return (
              <RailRow as="li" key={e.path} className="text-ui">
                <RailLeadSpacer />
                {untracked ? (
                  // 影子 git 不可见（嵌套仓库/目录外）：无行数、不提供 diff 跳转。
                  <>
                    <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <FileLabel path={e.path} name={e.name} root={cwd} faint />
                      <ChangeEntryChips entry={e} />
                      <Tip content={t('wsUntrackedFileTitle')}>
                        <span className="shrink-0 self-center text-ink-faint">
                          <Info size={12} />
                        </span>
                      </Tip>
                    </span>
                    <RailTrail />
                  </>
                ) : (
                  <>
                    <Tip content={[e.path, ...changeEntryTips(e, t)].join(' · ')}>
                      <button
                        onClick={() => useChatStore.getState().requestChangePreview(sessionId, e.path)}
                        className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-left"
                      >
                        <FileLabel path={e.path} name={e.name} root={cwd} tip={false} />
                        <ChangeEntryChips entry={e} />
                        {e.status === 'accepted' && (
                          <span className="shrink-0 self-center rounded bg-ok/10 px-1 text-[10px] text-ok">{t('wsAcceptedFile')}</span>
                        )}
                      </button>
                    </Tip>
                    <RailMetrics>
                      <DiffStat adds={e.adds} dels={e.dels} ch={statCh} />
                    </RailMetrics>
                    <RailTrail />
                  </>
                )}
              </RailRow>
            );
          })}
        </ul>
      </CollapsibleGroup>
    </div>
  );
}
