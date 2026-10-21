/**
 * WelcomeOverlay — 新用户首启欢迎层（04-48，z-[95]：介于启动蒙层 z-[100]
 * 与既有弹窗之间）：衔接品牌启动蒙层的拉霸仪式 → 一句话价值主张 + 引擎
 * 就绪检查（EngineReadyPanel，全没装也只把 CTA 降级为「仍要继续」，不锁死）
 * + 三张能力卡速览。自动打开判定在 App.tsx 启动蒙层淡出处
 * （!onboardingCompleted && 无历史会话）；「开始使用/跳过/Esc」统一落
 * onboardingCompleted 标记，此后不再自动弹。「关于」页重放与落地页全引擎
 * 未装横幅共用本层（重放不预清标记，关闭时幂等重写 true）。
 */

import { Flag, Globe, MessagesSquare, Monitor } from 'lucide-react';

import { useT, type MsgKey } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { useEscClose } from '../../hooks/useEscClose';
import { useOverlayTransition } from '../../hooks/useOverlayTransition';
import { BrandHero } from '../brand';
import EngineReadyPanel from './EngineReadyPanel';

/** 能力速览卡：纯展示不做教学 —— 各功能的首次使用引导留给各自功能页。
 *  浏览器卡单列（不与电脑操作合并）：Console/Network 与 agent 自动/手动
 *  打通 + 截图批注回传是本程序内置浏览器的差异化卖点，值得独立一句。 */
const CAPS: Array<{ icon: typeof Flag; titleKey: MsgKey; descKey: MsgKey }> = [
  { icon: MessagesSquare, titleKey: 'onboardingCapSessions', descKey: 'onboardingCapSessionsDesc' },
  { icon: Flag, titleKey: 'onboardingCapRace', descKey: 'onboardingCapRaceDesc' },
  { icon: Globe, titleKey: 'onboardingCapBrowser', descKey: 'onboardingCapBrowserDesc' },
  { icon: Monitor, titleKey: 'onboardingCapDesktop', descKey: 'onboardingCapDesktopDesc' },
];

export default function WelcomeOverlay(): JSX.Element | null {
  const t = useT();
  const open = useChatStore((s) => s.onboardingOpen);
  const availability = useChatStore((s) => s.engineAvailability);
  const { mounted, stage } = useOverlayTransition(open);

  // 完成/跳过统一收口：两个按钮语义相同（跳过 = 也算完成引导），只是主次样式不同；
  // 标记写入幂等，「关于」页重放路径不预清标记也不会出问题。
  const finish = (): void => {
    if (!open) return;
    useChatStore.setState({ onboardingOpen: false });
    void useChatStore.getState().saveSettings({ onboardingCompleted: true }).catch(() => undefined);
  };
  useEscClose(open, finish);
  if (!mounted) return null;

  // 探测未返回（null）时按「有引擎」处理 —— 不因探测慢就把 CTA 文案降级。
  const anyEngine = !availability || Object.values(availability).some(Boolean);

  return (
    <div
      data-airspace-safe="welcome-overlay"
      className={`fixed inset-0 z-[95] flex items-center justify-center overflow-y-auto bg-bg-canvas px-6 ${
        stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'
      }`}
    >
      <div
        className={`flex w-full max-w-[560px] flex-col items-center gap-5 py-10 ${
          stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'
        }`}
      >
        <div className="flex flex-col items-center gap-1.5 text-center">
          <BrandHero size={64} />
          <h1 className="text-lg font-semibold text-ink">{t('onboardingTitle')}</h1>
          <p className="max-w-[440px] text-ui leading-5 text-ink-soft">{t('onboardingSubtitle')}</p>
        </div>

        <section className="w-full">
          <h2 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
            {t('onboardingEngineSection')}
          </h2>
          <EngineReadyPanel />
        </section>

        <div className="grid w-full grid-cols-2 gap-2">
          {CAPS.map(({ icon: Icon, titleKey, descKey }) => (
            <div key={titleKey} className="rounded-xl border border-line bg-bg p-3">
              <Icon size={16} className="text-accent" />
              <div className="mt-1.5 text-[12.5px] font-medium text-ink">{t(titleKey)}</div>
              <div className="mt-0.5 text-[11px] leading-4 text-ink-soft">{t(descKey)}</div>
            </div>
          ))}
        </div>

        {/* 第二环功能一行带过（纯文字不跳转）：露个脸即可，教学留给各自功能页。 */}
        <p className="-mt-3 text-center text-[11px] text-ink-faint">{t('onboardingMore')}</p>

        <div className="flex items-center gap-3 pt-1">
          <button
            onClick={finish}
            className="rounded-lg bg-accent px-8 py-2 text-ui font-medium text-white transition hover:opacity-90"
          >
            {anyEngine ? t('onboardingStart') : t('onboardingStartNoEngine')}
          </button>
          <button
            onClick={finish}
            className="rounded-lg px-4 py-2 text-ui text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
          >
            {t('onboardingSkip')}
          </button>
        </div>
      </div>
    </div>
  );
}
