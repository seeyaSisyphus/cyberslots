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
import { ChevronRight, Info, X } from 'lucide-react';

import type { SessionChangeEntry } from '@shared/ipc';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { changesSignature } from '@shared/changesVisibility';
import { changeStatCh, DiffStat } from './changeStats';
import { FileLabel } from './changedFilePath';
import { CollapsibleGroup } from './CollapsibleGroup';
import { Tip } from './Tip';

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
    <div className="group border-b border-line bg-bg-panel">
      {/* 【各类别 rail 右侧对齐守卫】：pr-8 (32px) 为右侧 X 关闭按钮预留绝对定位槽位，
          与 PlanWidget 等 TopRails 各类行条右侧文字边缘与 absolute right-1 关闭按钮绝对对齐贯通！
          严禁随意改动此处的 pr-8 或 button 内边距！ */}
      <div className="relative flex items-center py-1.5 pr-8">
        <button
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-center gap-2 pl-3 text-[12px] transition"
        >
          <ChevronRight size={12} className={`shrink-0 text-ink-faint transition-transform ${open ? 'rotate-90' : ''}`} />
          <span className="shrink-0 font-medium text-ink">{t('wsChangesCount', { n: entries.length })}</span>
          <span className="flex-1" />
          <DiffStat adds={adds} dels={dels} ch={statCh} />
        </button>
        <Tip content={t('changesDismissHint')}>
          <button
            onClick={() => useChatStore.getState().dismissChanges(sessionId, changesSignature(entries))}
            aria-label={t('changesDismissHint')}
            className="absolute right-1 top-1/2 -translate-y-1/2 grid h-6 w-6 place-items-center rounded text-ink-faint opacity-0 transition hover:bg-bg-hover hover:text-ink group-hover:opacity-100 focus-visible:opacity-100"
          >
            <X size={12} />
          </button>
        </Tip>
      </div>
      <CollapsibleGroup expanded={open}>
        <ul className="no-scrollbar max-h-44 space-y-1 overflow-y-auto pl-3 pr-8 pb-2 pt-0.5">
          {entries.map((e) => {
            const untracked = e.tracked === false;
            return (
              <li key={e.path} className="flex items-baseline gap-2 text-ui transition hover:bg-bg-hover">
                {untracked ? (
                  // 影子 git 不可见（嵌套仓库/目录外）：无行数、不提供 diff 跳转。
                  <>
                    <FileLabel path={e.path} name={e.name} root={cwd} faint />
                    <Tip content={t('wsUntrackedFileTitle')}>
                      <span className="shrink-0 self-center text-ink-faint">
                        <Info size={12} />
                      </span>
                    </Tip>
                  </>
                ) : (
                  <Tip content={e.path}>
                    <button
                      onClick={() => useChatStore.getState().requestChangePreview(sessionId, e.path)}
                      className="flex min-w-0 flex-1 items-baseline gap-2 text-left"
                    >
                      <FileLabel path={e.path} name={e.name} root={cwd} tip={false} />
                      {e.status === 'accepted' && (
                        <span className="shrink-0 self-center rounded bg-ok/10 px-1 text-[10px] text-ok">{t('wsAcceptedFile')}</span>
                      )}
                      <DiffStat adds={e.adds} dels={e.dels} ch={statCh} />
                    </button>
                  </Tip>
                )}
              </li>
            );
          })}
        </ul>
      </CollapsibleGroup>
    </div>
  );
}
