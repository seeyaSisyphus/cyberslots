/**
 * WorktreeBranchChip — worktree 会话头部分支 chip：⎇ + 实时分支名（进入/切换会话时
 * 读一次 worktreeCurrentBranch，null 回落 meta 记录值；不轮询）。点击打开合流面板；
 * Tip 顶部为待处理状态与合流入口提示，下方逐条目列出检出完整路径与源仓库路径。
 * 待处理高亮（手机端头部徽标同口径）：冲突琥珀 / 有待提交或待合流金色 / 干净中性——
 * precheck 懒拉（进入会话 + 回合收尾 + 程序化提交 nonce），不读 worktreePending
 * 汇总表（它只有 ahead/merging，没有 dirty，表达不了「代码待提交」）。
 * 样式跟随旁边的 cwd 路径 chip。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { GitBranch, GitMerge } from 'lucide-react';

import type { SessionWorktree } from '@shared/types';
import { deriveWorktreeMergeRail, hasDirtyWorktreeEntries } from '@shared/worktreeMergeRail';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { rlog } from '../log/logger';
import { BUSY_STATUSES } from './WorktreeMergeBar';
import { Tip } from './Tip';

export default function WorktreeBranchChip({ sessionId, worktree }: { sessionId: string; worktree: SessionWorktree }): JSX.Element {
  const t = useT();
  const [branch, setBranch] = useState(worktree.branch);
  const [pending, setPending] = useState<{ ahead: number; dirty: boolean; merging: boolean } | null>(null);
  const status = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.status);
  const dirtyNonce = useChatStore((s) => s.worktreeDirtyNonce);
  useEffect(() => {
    setBranch(worktree.branch);
    let alive = true;
    window.cyberslots
      .worktreeCurrentBranch(sessionId)
      .then((b) => {
        if (alive && b) setBranch(b);
      })
      .catch((err) => rlog.error('chat', 'worktreeCurrentBranch ipc failed', { sessionId }, err));
    return () => {
      alive = false;
    };
  }, [sessionId, worktree.branch]);

  // 待处理探测：token 丢弃切会话后的迟到响应（合流条同款手法）。
  const toneReq = useRef(0);
  const pullTone = useCallback((): void => {
    const token = ++toneReq.current;
    window.cyberslots
      .worktreeMergePrecheck(sessionId)
      .then((r) => {
        if (toneReq.current !== token) return;
        if (!r) {
          setPending(null);
          return;
        }
        const rail = deriveWorktreeMergeRail(r.entries);
        const merging = rail?.mergeInProgress ?? false;
        const ahead = rail?.totalAhead ?? 0;
        const dirty = hasDirtyWorktreeEntries(r.entries);
        setPending(merging || ahead > 0 || dirty ? { merging, ahead, dirty } : null);
      })
      .catch(() => {
        if (toneReq.current === token) setPending(null);
      });
  }, [sessionId]);
  // 进入/切换会话拉一次；回合收尾（busy → 其它）与程序化提交（nonce 翻转）重拉。
  useEffect(() => {
    pullTone();
  }, [pullTone]);
  const prevStatus = useRef(status);
  useEffect(() => {
    const prev = prevStatus.current;
    prevStatus.current = status;
    if (prev && BUSY_STATUSES.has(prev) && !(status && BUSY_STATUSES.has(status))) pullTone();
  }, [status, pullTone]);
  const prevNonce = useRef(dirtyNonce);
  useEffect(() => {
    const prev = prevNonce.current;
    prevNonce.current = dirtyNonce;
    if (prev !== dirtyNonce) pullTone();
  }, [dirtyNonce, pullTone]);

  const tone: 'conflict' | 'pending' | null = pending?.merging ? 'conflict' : pending ? 'pending' : null;
  return (
    <Tip
      content={
        <div className="space-y-1.5">
          {/* 分支名只进悬浮层（用户决策：默认不外显——轻图标标身份即可） */}
          <div className="break-all font-mono text-ink">{branch}</div>
          {tone === 'conflict' ? (
            <div className="flex items-center gap-1 text-warn">
              <GitMerge size={11} className="shrink-0" />
              {t('worktreeBarConflict')}
            </div>
          ) : pending ? (
            <div className="flex items-center gap-1 text-accent">
              <GitMerge size={11} className="shrink-0" />
              {pending.ahead > 0 ? t('worktreeBarPending', { n: pending.ahead }) : t('worktreeMergeDirtyBadge')}
              {pending.ahead > 0 && pending.dirty ? ` · ${t('worktreeMergeDirtyBadge')}` : ''}
            </div>
          ) : null}
          <div className="flex items-center gap-1 text-accent">
            <GitMerge size={11} className="shrink-0" />
            {t('worktreeChipMergeTip')}
          </div>
          {worktree.entries.map((e) => (
            <div key={`${e.path}|${e.sourceRepo}`}>
              <div className="break-all font-mono">{e.path}</div>
              <div className="break-all font-mono text-ink-faint">
                {t('worktreeChipSource')} · {e.sourceRepo}
              </div>
            </div>
          ))}
        </div>
      }
    >
      <button
        onClick={() => useChatStore.getState().openWorktreeMerge(sessionId)}
        aria-label={branch}
        className={`flex shrink-0 cursor-pointer items-center rounded-md px-1.5 pb-[2px] pt-[4px] font-mono text-[11px] leading-[1.2] transition hover:bg-bg-hover ${
          tone === 'conflict'
            ? 'bg-warn/10 text-warn hover:text-warn'
            : tone === 'pending'
              ? 'bg-accent/10 text-accent hover:text-accent'
              : 'bg-bg-panel text-ink-soft hover:text-ink'
        }`}
      >
        <GitBranch size={11} className="shrink-0 self-center" />
      </button>
    </Tip>
  );
}
