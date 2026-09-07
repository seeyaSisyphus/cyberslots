/**
 * WorktreeToggle — 「隔离 worktree」开关行：GitBranch 图标 + 文案 + 开关 + Tip。
 * 创建入口（EnginePick 弹层 / 落地页目标条）共用。available=false 时开关置灰，
 * Tip 点名非 git 目录（basename 列名）；checking = 可用性预查在途（置灰 + 检查文案）。
 * 混合模式（available 但有 nonGitFolders）：Tip 换为部分隔离说明，逐行列出
 * 将直写源目录的非 git 目录（totalFolders 用于算「N 个目录将建隔离检出」）。
 */

import { GitBranch } from 'lucide-react';

import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { Toggle } from './SettingsView';
import { Tip } from './Tip';

const baseName = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

export default function WorktreeToggle({
  checked,
  onChange,
  available,
  nonGitFolders,
  checking = false,
  hidden = false,
  totalFolders,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  available: boolean;
  /** 非 git 目录清单（available=false 时 Tip 点名）；空数组 = 检查失败等其它不可用。 */
  nonGitFolders?: string[];
  /** 可用性预查在途：开关置灰，Tip 显示检查中文案。 */
  checking?: boolean;
  hidden?: boolean;
  /** 目标目录总数（混合模式文案算 git 目录数）；缺省按 nonGitFolders+1 估算。 */
  totalFolders?: number;
}): JSX.Element | null {
  const t = useT();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  if (hidden) return null;

  const disabled = checking || !available;
  const mixed = available && (nonGitFolders?.length ?? 0) > 0;
  const gitCount = Math.max(1, (totalFolders ?? (nonGitFolders?.length ?? 0) + 1) - (nonGitFolders?.length ?? 0));
  const tip = checking
    ? t('worktreeChecking')
    : !available
      ? nonGitFolders?.length
        ? t('worktreeNonGit', { names: nonGitFolders.map(baseName).join(lang === 'zh' ? '、' : ', ') })
        : t('worktreeUnavailable')
      : mixed
        ? (
            <div className="space-y-1">
              <div>{t('worktreeMixedTip', { n: gitCount })}</div>
              {nonGitFolders!.map((f) => (
                <div key={f} className="break-all font-mono">{f}</div>
              ))}
            </div>
          )
        : t('worktreeIsolateTip');

  return (
    <Tip content={tip}>
      <div className="flex items-center gap-2">
        <GitBranch size={13} className="shrink-0 self-center text-ink-faint" />
        <span
          onClick={() => {
            if (!disabled) onChange(!checked);
          }}
          className={`self-center whitespace-nowrap text-ui ${disabled ? 'text-ink-faint' : 'cursor-pointer text-ink-soft'}`}
        >
          {t('worktreeIsolate')}
        </span>
        <Toggle checked={checked && available && !checking} onChange={onChange} disabled={disabled} />
      </div>
    </Tip>
  );
}
