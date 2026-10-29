/**
 * ContextOverflowPill — 输入框上方 rails 行条：当前上下文已超出模型窗口时浮现。
 *
 * 表达的是**派生状态**：`used > size`（当前占用 vs 当前所选模型的上下文窗口），
 * 由两个实时值决定 —— 切回更大窗口的模型、压缩完成即同帧消失。它不是一个回合里
 * 发生的事件，因此**绝不落进对话流**：旧实现在切模型时经 `appendSystemNote` 把
 * 警告永久写进消息流，用户换回大模型后那行「⚠ 当前上下文占用 571k 已超过新模型
 * 窗口 200k」仍横在历史里（2026-09-30 用户报障）。
 *
 * 数据源：runtime.usage（桌面 usage.update 事件喂的缓存 + 冷启动回落主进程种子），
 * 与桌面 ContextOverflowRail 同源同语义；判据与签名口径的唯一真源在
 * `@shared/contextWindowNotice`（双端共用）。
 * 样式遵循 rails 行条范式（ChangesStatusPill / ShadowGitPill 同款）：20px 定宽居中
 * 图标槽 + gap-1.5，整行点按压缩，左滑隐藏（SwipeRail）。
 */
import { useState } from 'react';
import { ChevronRight, TriangleAlert } from 'lucide-react';

import { contextOverflowSignature, isContextOverflow } from '@shared/contextWindowNotice';
import { fmtTokens } from '@shared/format';
import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { SwipeRail } from './SwipeRail';
import { haptics } from '../services/haptics';

/** 行条可见性（SessionPage 参与 rails 容器空壳守卫）：超窗且未被关闭。 */
export function useContextOverflowView(
  sessionId: string,
  usage: { used: number; size: number } | undefined,
): { used: number; size: number } | null {
  const dismissed = useRemoteStore((s) => s.ctxOverflowDismissed[sessionId]);
  if (!usage || !isContextOverflow(usage.used, usage.size)) return null;
  if (dismissed === contextOverflowSignature(usage.used, usage.size)) return null;
  return { used: usage.used, size: usage.size };
}

export function ContextOverflowPill({
  sessionId,
  used,
  size,
  separator = false,
}: {
  sessionId: string;
  used: number;
  size: number;
  separator?: boolean;
}): JSX.Element | null {
  const t = useT();
  const dismissed = useRemoteStore((s) => s.ctxOverflowDismissed[sessionId]);
  const dismiss = useRemoteStore((s) => s.dismissContextOverflow);
  const compactSession = useRemoteStore((s) => s.compactSession);
  // 压缩能力快照（单一真源 = 主进程 capabilities.compact，与 SessionToolbar 同解）：
  // 不支持的引擎（agy / dsh）**前置**隐藏压缩入口 —— 否则点按只发必败 IPC、
  // 用户拿到一个失败 Toast，而行条本身是该状态下唯一就地出口。
  const compactCapable = useRemoteStore(
    (s) => s.runtimeBySession[sessionId]?.capabilities?.compact !== false,
  );
  const [dismissingSig, setDismissingSig] = useState<string | null>(null);
  // 压缩在途（本地瞬态）：失败时 store 内已 toast 原因，行条保留可重试。
  const [compacting, setCompacting] = useState(false);

  const signature = contextOverflowSignature(used, size);
  // 离场态派生自「正在关闭的签名」：状态真变化（跨占用桶/换窗口）时离场态自动失效，
  // 行条带新内容原地弹出（与 ChangesStatusPill / ShadowGitPill 同手法）。
  const dismissing = dismissingSig !== null && dismissingSig === signature;
  if (dismissed === signature) return null;

  const handleDismiss = (): void => {
    if (dismissing) return;
    setDismissingSig(signature);
    setTimeout(() => {
      dismiss(sessionId, signature);
      setDismissingSig(null);
    }, 210);
  };

  return (
    <SwipeRail
      onDismiss={handleDismiss}
      onUndoDismiss={() => {
        dismiss(sessionId, '');
        setDismissingSig(null);
      }}
      dismissToastText={t('ctxOverflowDismissToast')}
      dismissing={dismissing}
      separator={separator}
      style={{ background: 'transparent' }}
    >
      <div className="flex min-h-[34px] items-center px-3 py-1.5 text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
        <button
          type="button"
          onClick={() => {
            if (compacting || !compactCapable) return;
            haptics.impact('light');
            setCompacting(true);
            void compactSession(sessionId)
              .catch(() => undefined)
              .finally(() => setCompacting(false));
          }}
          disabled={compacting}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left active:bg-ink/[0.04] active:opacity-90 rounded-lg transition"
        >
          <span className="flex h-5 w-5 shrink-0 items-center justify-center" style={{ color: 'var(--warn)' }}>
            <TriangleAlert size={12} />
          </span>
          <span className="min-w-0 flex-1 truncate font-medium" style={{ color: 'var(--ink)' }}>
            {t('ctxOverflowRail', { used: fmtTokens(used), size: fmtTokens(size) })}
          </span>
          {/* 动作区：能力门控（不支持的引擎不挂必败入口）+ 在途反馈
              （压缩是长动作，180s 超时；同族既有做法 = SessionToolbar 的
              BrandSpinner + 进行中文案，点完必须有受理迹象）。 */}
          {compactCapable && (
            <span className="flex shrink-0 items-center gap-1.5 font-medium" style={{ color: 'var(--accent)' }}>
              {compacting && <BrandSpinner size={11} color="var(--accent)" />}
              <span>{compacting ? t('ctxOverflowCompacting') : t('ctxOverflowCompact')}</span>
            </span>
          )}
          <span className="flex h-5 w-5 shrink-0 items-center justify-center">
            <ChevronRight size={12} className="shrink-0" />
          </span>
        </button>
        {/* 「换大模型」第二条出路（桌面同构）：dsh/agy 不支持压缩时这是行条上
            唯一可行的出口（底栏模型胶囊虽然常驻，但契约 272 要求两条出路就地可达）。
            与整行压缩按钮**互为兄弟**（不嵌套）→ 点它不会冒泡到压缩；
            左滑露出态下由 SwipeRail 的 capture 层优先收回（本按钮与其同层，不会被拦）。 */}
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            useRemoteStore.getState().requestModelPicker(sessionId);
          }}
          className="shrink-0 self-center rounded-md px-1.5 py-0.5 text-[11px] font-medium active:opacity-60"
          style={{ color: 'var(--accent)' }}
        >
          {t('ctxOverflowSwitch')}
        </button>
      </div>
    </SwipeRail>
  );
}

export default ContextOverflowPill;
