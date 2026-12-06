/**
 * AppUpdateBadge — 标题栏右侧的「有新版本」常驻徽标（公告卡收起后的承接入口）。
 *
 * 零占位：无可用更新时不渲染任何节点（与 ControlStatusBadges 同口径）。点击打开
 * AppUpdateDialog。判据走 `@shared/appUpdate.isAppUpdateAvailable`（与公告卡、关于页同源）。
 */

import { ArrowUpCircle } from 'lucide-react';

import { isAppUpdateAvailable } from '@shared/appUpdate';
import { useT } from '../i18n';
import { useAppUpdateStore } from '../store/appUpdateStore';
import { IconButton } from './IconButton';

export function AppUpdateBadge(): JSX.Element | null {
  const t = useT();
  const state = useAppUpdateStore((s) => s.state);
  const openDialog = useAppUpdateStore((s) => s.openDialog);
  if (!state || !isAppUpdateAvailable(state)) return null;
  const version = state.release?.version ?? '';
  return (
    <span data-app-update-badge className="inline-flex shrink-0">
      <IconButton
        label={t('appUpdateBadgeTip', { version })}
        tone="accent"
        tipSide="bottom"
        onClick={openDialog}
      >
        <ArrowUpCircle size={14} />
      </IconButton>
    </span>
  );
}
