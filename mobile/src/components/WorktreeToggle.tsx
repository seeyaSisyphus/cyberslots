/**
 * WorktreeToggle — 新建对话创建条里的「隔离 worktree」幽灵开关行（无边框、整行可点）。
 * GitBranch 图标 + 文案 + 开关 + 说明小字；available=false 置灰并点名非 git 目录；
 * 部分目录无 git（available=true 且 nonGitFolders 非空）给直通源目录提示。
 * checking = worktree.inspect 预查在途（图标位出 BrandSpinner、开关置灰）。
 */

import { GitBranch } from 'lucide-react';

import { useI18nStore, useT } from '../i18n';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';

/** 路径基名（Windows 反斜杠 / POSIX 斜杠通吃；去尾分隔符）。 */
function baseName(p: string): string {
  const norm = p.replace(/[\\/]+$/, '');
  const i = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  return i >= 0 ? norm.slice(i + 1) : norm;
}

export function WorktreeToggle({
  checked,
  onChange,
  available,
  nonGitFolders,
  checking = false,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  available: boolean;
  /** 非 git 目录清单（available=false 时点名；空数组 = 检查失败等其它不可用）。 */
  nonGitFolders?: string[];
  /** 可用性预查在途：开关置灰，说明行显示检查中文案。 */
  checking?: boolean;
}): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const disabled = checking || !available;
  const on = checked && !disabled;
  const names = (nonGitFolders ?? [])
    .map(baseName)
    .join(locale === 'zh' ? '、' : ', ');
  const hint = checking
    ? t('worktreeChecking')
    : !available
      ? nonGitFolders?.length
        ? t('worktreeNonGit', { names })
        : t('worktreeUnavailable')
      : nonGitFolders?.length
        ? t('worktreePartial', { names })
        : t('worktreeIsolateTip');

  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={on}
      onClick={() => {
        haptics.impact('light');
        onChange(!checked);
      }}
      className="flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left transition active:bg-bg-hover disabled:cursor-not-allowed"
    >
      <span className="flex h-5 w-5 shrink-0 items-center justify-center self-center" style={{ color: 'var(--ink-faint)' }}>
        {checking ? <BrandSpinner size={13} color="var(--accent)" /> : <GitBranch size={14} />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[12.5px] leading-snug" style={{ color: disabled ? 'var(--ink-faint)' : 'var(--ink-soft)' }}>
          {t('worktreeIsolate')}
        </span>
        <span className="block text-[10.5px] leading-4" style={{ color: 'var(--ink-faint)' }}>
          {hint}
        </span>
      </span>
      {/* 开关为纯视觉指示：整行按钮已承载点击，避免嵌套 button */}
      <span
        className="flex h-5 w-9 shrink-0 items-center self-center rounded-full transition"
        style={{ background: on ? 'var(--accent)' : 'var(--bg-active)', opacity: disabled ? 0.4 : 1 }}
        aria-hidden
      >
        <span
          className="block h-4 w-4 rounded-full bg-white shadow-sm transition"
          style={{ transform: on ? 'translateX(18px)' : 'translateX(2px)' }}
        />
      </span>
    </button>
  );
}
