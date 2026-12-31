/**
 * 桌面审批按钮统一视觉层级（总控台 SessionCard / 赛马泳道 RaceLane / 对话内 PermissionSheet 共用）。
 * - allow_once：唯一实色主操作（bg-accent text-white）；
 * - allow_session：柔和同色系浅底（bg-accent/15 text-ink），不与主操作争抢视觉重量；
 * - allow_all：弱红警示底衬（bg-err/10 text-err），与手机端 ApprovalCard 风险语义统一；
 * - reject：无硬框暖中性底衬（bg-ink/5 text-ink-soft），融入暖色/纸面卡底，悬停泛红；
 * - choice：中性柔和底衬（bg-ink/5 text-ink）。
 */
import type { ApprovalButtonRole } from '@shared/approvalOptions';

export const COMPACT_APPROVAL_BUTTON_CLASS: Record<ApprovalButtonRole, string> = {
  allow_once: 'bg-accent font-medium text-white hover:opacity-90',
  allow_session: 'bg-accent/15 font-medium text-ink hover:bg-accent/25',
  allow_all: 'bg-err/10 font-medium text-err hover:bg-err/20',
  reject: 'bg-ink/5 text-ink-soft hover:bg-err/10 hover:text-err',
  choice: 'bg-ink/5 font-medium text-ink hover:bg-ink/10',
};

export const SHEET_APPROVAL_BUTTON_CLASS: Record<ApprovalButtonRole, string> = {
  allow_once: 'bg-accent font-medium text-white hover:opacity-90',
  allow_session: 'bg-accent/15 font-medium text-ink hover:bg-accent/25',
  allow_all: 'bg-err/10 font-medium text-err hover:bg-err/15',
  reject: 'bg-ink/5 font-medium text-ink-soft hover:bg-err/10 hover:text-err',
  choice: 'bg-ink/5 font-medium text-ink hover:bg-ink/10',
};

export const SHEET_APPROVAL_KEYCAP_CLASS: Record<ApprovalButtonRole, string> = {
  allow_once: 'bg-white/20 text-white',
  allow_session: 'bg-accent/15 text-ink-soft',
  allow_all: 'bg-err/10 text-err',
  reject: 'bg-ink/5 text-ink-faint',
  choice: 'bg-ink/5 text-ink-faint',
};
