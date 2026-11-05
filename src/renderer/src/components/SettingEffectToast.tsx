/**
 * SettingEffectToast —— 设置生效提示卡（模型/思考档/权限/子代理）。
 * 数据源是 chatStore.raiseSettingEffectNotice 播下的一条通知，
 * 展示 10s 后自动收起，指针悬停期间不倒数。
 * 定位用 fixed，由 App 顶层挂载（不受任何滚动/裁剪容器影响）。
 */

import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';

import { modelSwitchIsHot } from '@shared/modelSwitchEffect';
import type { EngineId } from '@shared/types';
import type { MsgKey } from '../i18n';
import { useT } from '../i18n';
import { useChatStore, type SettingEffectItem } from '../store/chatStore';
import { useTopOverlaySlot } from '../store/topOverlayStore';
import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { BrandMark } from './brand';
import { IconButton } from './IconButton';

/** 运行中切换设置提示停留 10 秒。 */
const SETTING_EFFECT_MS = 10000;

/** 设置项 → 展示名 i18n key（与 effectBodyKey 的生效说明分开）。 */
const ITEM_NAME_KEYS: Record<SettingEffectItem, MsgKey> = {
  model: 'settingEffectItemModel',
  effort: 'settingEffectItemEffort',
  permission: 'settingEffectItemPermission',
  subagents: 'settingEffectItemSubagents',
};

/** 设置项 + 引擎 → 生效方式说明的 i18n key（每引擎一套，见 i18n/domains/settings）。 */
function effectBodyKey(engine: EngineId | undefined, item: SettingEffectItem): MsgKey {
  if (item === 'subagents') return 'settingEffectSubagents';
  if (item === 'effort') return 'settingEffectEffort';
  if (item === 'model') {
    // 「哪些引擎会话级热切」的判定在 @shared/modelSwitchEffect 单一真源（契约 311：
    // 禁止在渲染层就地硬编码引擎名列表）；本处只做「文案键」映射。
    return modelSwitchIsHot(engine) ? 'settingEffectModelHot' : 'settingEffectModelNextTurn';
  }
  switch (engine) {
    case 'codex':
      return 'settingEffectPermCodex';
    case 'opencode':
      return 'settingEffectPermOpencode';
    case 'claude':
      return 'settingEffectPermClaude';
    case 'kimi':
      return 'settingEffectPermKimi';
    case 'omp':
      // 共用 oh-my-pi 文案（**不落 default 的 codex 文案**，否则用户以为改的是
      // codex 的权限模型）。
      return 'settingEffectPermOmp';
    case 'dsh':
      // dsh 的 setMode 是热切权限预设（不重启、不取消回合），与 opencode 同族；
      // 此前落到 default → 显示 codex 的文案（用户以为改了别的引擎）。
      return 'settingEffectPermDsh';
    case 'pi':
      // Pi 核心**没有权限面**：只支持 default，auto/yolo 会被适配器显式拒绝；
      // 文案必须如实说明「没有可切换的权限档」，不得套别家语义。
      return 'settingEffectPermPi';
    case 'qoder':
      // Qoder 的 session/set_mode 是会话级热切；已弹出的审批卡仍需用户处理。
      return 'settingEffectPermQoder';
    default:
      // 兜底：未知引擎按「已热同步」表述（最保守，不承诺重启/不承诺生效时机）。
      // 注意新引擎接入时必须显式具名 —— 落这里等于套用别家语义（门禁的
      // fallback.settingEffectToast 面就是盯这条）。
      return 'settingEffectPermCodex';
  }
}

export default function SettingEffectToast(): JSX.Element | null {
  const t = useT();
  const notice = useChatStore((s) => s.settingEffectNotice);
  const dismiss = useChatStore((s) => s.dismissSettingEffectNotice);
  // open=true 播 pop-in，false 播 pop-out（离场帧期间仍渲染）。
  const { menuOpen, leaving } = useMenuAnimation(notice != null);
  // 离场动画期 notice 已被清空：把最后一条保留在 ref 里，避免播 pop-out 时被过早写定停止
  const lastNotice = useRef(notice);

  useEffect(() => {
    if (notice) lastNotice.current = notice;
  }, [notice]);

  // 顶部通知位单槽仲裁（替代旧 airspace 右移避让）：顶部居中同时避开右侧
  // WebContentsView 与底部 Composer，无需再看 dock 脸色。**必须在下方所有
  // early return 之前调用**：条件 hook 会破坏 React Hooks 顺序（#310 整树卸载，
  // 2026-08-27 事故）。
  const granted = useTopOverlaySlot('settingEffect', menuOpen && notice != null);

  useEffect(() => {
    // 只在真正拿到顶部槽位时才起倒计时（被压住期间计时会让提示在可见前就消失）。
    if (!notice || !granted) return;
    const timer = setTimeout(() => dismiss(), SETTING_EFFECT_MS);
    return () => clearTimeout(timer);
  }, [notice, granted, dismiss]);

  if (!menuOpen || !granted) return null;
  const shown = notice ?? lastNotice.current;
  if (!shown) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className={`pointer-events-none fixed inset-x-0 top-12 z-[70] flex justify-center px-4 select-none ${
        leaving ? 'pop-out pointer-events-none' : 'pop-in'
      }`}
    >
      <div className="pointer-events-auto group w-full max-w-[560px] rounded-2xl border border-line bg-bg-panel shadow-2xl">
        <div className="flex items-center gap-1.5 border-b border-line/50 px-3 py-2">
          <BrandMark size={16} className="shrink-0 self-center text-accent" />
          <span className="min-w-0 flex-1 truncate text-[12px] font-semibold leading-[22px] text-ink">
            {t('settingEffectTitle', { item: t(ITEM_NAME_KEYS[shown.item]) })}
          </span>
          {/* 关闭按钮：图标按钮需 aria-label（无可见文字） */}
          <IconButton
            onClick={dismiss}
            bare
            label={t('close')}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-faint opacity-0 transition-opacity duration-150 hover:bg-bg-hover hover:text-ink focus-visible:opacity-100 group-hover:opacity-100"
          >
            <X size={14} />
          </IconButton>
        </div>
        {/* line-clamp 自带 overflow: hidden → 安全行高 + 底部缓冲（契约 270，见 ui-guard U4）。 */}
        <p className="line-clamp-2 px-4 py-3 text-[12.5px] leading-normal text-ink-soft">{t(effectBodyKey(shown.engine, shown.item))}</p>
      </div>
    </div>
  );
}
