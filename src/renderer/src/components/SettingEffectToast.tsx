/**
 * SettingEffectToast —— 设置生效提示卡（模型/思考档/权限/子代理）。
 * 数据源是 chatStore.raiseSettingEffectNotice 播下的一条通知，
 * 展示 10s 后自动收起，指针悬停期间不倒数。
 * 定位用 fixed，由 App 顶层挂载（不受任何滚动/裁剪容器影响）。
 */

import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';

import {
  EFFORT_SWITCH_EFFECT,
  resolveStaticSettingEffect,
  type EffortSwitchEffect,
  type ModelSwitchEffect,
  type PermissionSwitchEffect,
} from '@shared/settingSwitchEffect';
import { engineManifest, type EngineManifest } from '@shared/engines';
import type { MsgKey } from '../i18n';
import { useT } from '../i18n';
import { useChatStore, type SettingEffectItem, type SettingEffectNotice } from '../store/chatStore';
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

const EFFORT_BODY_KEYS: Record<EffortSwitchEffect, MsgKey> = {
  'next-turn': 'settingEffectEffortNextTurn',
};

const MODEL_BODY_KEYS: Record<ModelSwitchEffect, MsgKey> = {
  hot: 'settingEffectModelHot',
  'next-turn': 'settingEffectModelNextTurn',
};

const PERM_BODY_KEYS: Record<PermissionSwitchEffect, MsgKey> = {
  live: 'settingEffectPermLive',
  'live-pending': 'settingEffectPermLivePending',
  'omp-yolo': 'settingEffectPermOmpYolo',
  'turn-end': 'settingEffectPermTurnEnd',
  'next-turn': 'settingEffectPermNextTurn',
  none: 'settingEffectPermNone',
};

// 编译期静态校验：manifest.permissionEffectKey 联合字面量必须全部落入 MsgKey，禁止弱类型为 string。
type _AssertManifestPermKeysInMsgKey = EngineManifest['permissionEffectKey'] extends MsgKey ? true : never;
const _assertManifestPermKeys: _AssertManifestPermKeysInMsgKey = true;
void _assertManifestPermKeys;

/** 设置项 + 生效判定 → 文案键（每项消费 `@shared/settingSwitchEffect` 编译期穷举映射）。 */
function effectBodyKey(shown: Pick<SettingEffectNotice, 'engine' | 'item' | 'effect'>): MsgKey {
  if (shown.item === 'subagents') return 'settingEffectSubagents';
  if (shown.item === 'effort') {
    const timing = shown.effect?.axis === 'effort' ? shown.effect.timing : EFFORT_SWITCH_EFFECT;
    return EFFORT_BODY_KEYS[timing];
  }
  if (shown.item === 'model') {
    const fallback = resolveStaticSettingEffect({ axis: 'model', engine: shown.engine });
    const timing: ModelSwitchEffect =
      shown.effect?.axis === 'model'
        ? shown.effect.timing
        : fallback.axis === 'model'
          ? fallback.timing
          : 'next-turn';
    return MODEL_BODY_KEYS[timing];
  }
  const manifest = engineManifest(shown.engine);
  if (shown.effect?.axis === 'permission') {
    // 当次运行时 timing 与该引擎静态默认档一致时，优先展示更丰富的逐引擎专属文案；
    // 若出现跨档分支（如 opencode/dsh → live-pending、omp yolo → omp-yolo），由 PERM_BODY_KEYS 穷举路由。
    if (manifest && shown.effect.timing === manifest.permissionSwitchEffect) {
      return manifest.permissionEffectKey;
    }
    return PERM_BODY_KEYS[shown.effect.timing];
  }
  return manifest?.permissionEffectKey ?? 'settingEffectPermCodex';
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
        <p className="line-clamp-2 px-4 py-3 text-[12.5px] leading-normal text-ink-soft">{t(effectBodyKey(shown))}</p>
      </div>
    </div>
  );
}
