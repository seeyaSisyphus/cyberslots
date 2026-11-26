/**
 * WelcomeOverlay — 新用户首启欢迎层（04-48，z-[95]：介于启动蒙层 z-[100]
 * 与既有弹窗之间）：
 *  - 视觉轴严格居中对齐：品牌 Logo + 欢迎标题 + 副标题置顶，语言 / 主题快捷胶囊居中紧随其下
 *  - 自适应分流（@shared/onboarding）：
 *    · ≥1 个就绪引擎：居中就绪引擎徽章条 + 折叠未检测到引擎，主按钮「创建新对话」直达新建页
 *    · 0 个就绪引擎：展开交互式引擎就绪面板（安装/登录命令复制 + 去设置），主按钮「仍要继续」不锁死
 *  - 自动打开判定在 App.tsx 启动蒙层淡出处（!onboardingCompleted && 无历史会话）；
 *    退出统一幂等写入 onboardingCompleted: true，重放/全未装横幅共用本层。
 */

import { Flag, Globe, Languages, MessageSquarePlus, MessagesSquare, Monitor, Palette } from 'lucide-react';

import { summarizeOnboardingEngines } from '@shared/onboarding';
import type { AppSettings, ThemeMode } from '@shared/types';
import { useLang, useT, type MsgKey } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { useEngineConfigsSnapshot } from '../../store/engineConfigsSnapshot';
import { useEscClose } from '../../hooks/useEscClose';
import { useOverlayTransition } from '../../hooks/useOverlayTransition';
import { BrandHero } from '../brand';
import { useEngineOrder } from '../EngineIcon';
import EngineReadyPanel from './EngineReadyPanel';

const CAPS: Array<{ icon: typeof Flag; titleKey: MsgKey; descKey: MsgKey }> = [
  { icon: MessagesSquare, titleKey: 'onboardingCapSessions', descKey: 'onboardingCapSessionsDesc' },
  { icon: Flag, titleKey: 'onboardingCapRace', descKey: 'onboardingCapRaceDesc' },
  { icon: Globe, titleKey: 'onboardingCapBrowser', descKey: 'onboardingCapBrowserDesc' },
  { icon: Monitor, titleKey: 'onboardingCapDesktop', descKey: 'onboardingCapDesktopDesc' },
];

const THEME_OPTIONS: Array<{ value: ThemeMode; key: MsgKey }> = [
  { value: 'light', key: 'modeLight' },
  { value: 'white', key: 'modeWhite' },
  { value: 'dark', key: 'modeDark' },
  { value: 'system', key: 'modeSystem' },
];

export default function WelcomeOverlay(): JSX.Element | null {
  const t = useT();
  const lang = useLang();
  const open = useChatStore((s) => s.onboardingOpen);
  const availability = useChatStore((s) => s.engineAvailability);
  const settings = useChatStore((s) => s.settings);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const openNewSession = useChatStore((s) => s.openNewSession);
  const sessionsEmpty = useChatStore((s) => s.sessions.length === 0);
  const snap = useEngineConfigsSnapshot();
  const engineOrder = useEngineOrder();
  const { mounted, stage } = useOverlayTransition(open);

  const finish = (): void => {
    if (!open) return;
    useChatStore.setState({ onboardingOpen: false });
    void useChatStore.getState().saveSettings({ onboardingCompleted: true }).catch(() => undefined);
  };

  useEscClose(open, finish);
  if (!mounted) return null;

  const summary = summarizeOnboardingEngines(engineOrder, availability, snap);
  const currentLang: AppSettings['language'] = settings?.language ?? lang;
  const currentTheme: ThemeMode = settings?.themeMode ?? 'system';

  const startNewChat = (): void => {
    finish();
    openNewSession();
  };

  const continueNoEngine = (): void => {
    finish();
    if (sessionsEmpty) openNewSession();
  };

  return (
    <div
      data-airspace-safe="welcome-overlay"
      className={`fixed inset-0 z-[95] overflow-y-auto bg-bg-canvas px-6 ${
        stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'
      }`}
    >
      <div className="flex min-h-full w-full items-center justify-center py-8">
        <div
          className={`flex w-full max-w-[560px] flex-col items-center gap-5 ${
            stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'
          }`}
        >
          {/* Hero 置顶居中，语言与主题快捷切换居中置于副标题下方 */}
          <div className="flex w-full flex-col items-center gap-1.5 text-center">
            <BrandHero size={64} />
            <h1 className="text-lg font-semibold text-ink">{t('onboardingTitle')}</h1>
            <p className="max-w-[460px] text-ui leading-5 text-ink-soft">{t('onboardingSubtitle')}</p>

            <div
              data-testid="onboarding-quick-prefs"
              className="mt-2 flex flex-wrap items-center justify-center gap-2 text-[11px]"
            >
              <div className="inline-flex items-center rounded-full border border-line bg-bg-panel p-0.5">
                <Languages size={12} className="ml-2 mr-1 shrink-0 text-ink-faint" />
                {(['zh', 'en'] as const).map((code) => {
                  const active = currentLang === code;
                  return (
                    <button
                      key={code}
                      type="button"
                      onClick={() => void saveSettings({ language: code }).catch(() => undefined)}
                      className={`rounded-full px-2.5 py-0.5 transition ${
                        active ? 'bg-bg font-medium text-ink shadow-sm' : 'text-ink-faint hover:text-ink'
                      }`}
                    >
                      {code === 'zh' ? t('langZh') : t('langEn')}
                    </button>
                  );
                })}
              </div>
              <div className="inline-flex items-center rounded-full border border-line bg-bg-panel p-0.5">
                <Palette size={12} className="ml-2 mr-1 shrink-0 text-ink-faint" />
                {THEME_OPTIONS.map(({ value, key }) => {
                  const active = currentTheme === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      onClick={() => void saveSettings({ themeMode: value }).catch(() => undefined)}
                      className={`rounded-full px-2.5 py-0.5 transition ${
                        active ? 'bg-bg font-medium text-ink shadow-sm' : 'text-ink-faint hover:text-ink'
                      }`}
                    >
                      {t(key)}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <section className="w-full">
            <h2 className="mb-2 text-center text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
              {t('onboardingEngineSection')}
            </h2>
            <EngineReadyPanel mode="adaptive" onBeforeNavigate={finish} />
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

          <p className="-mt-3 text-center text-[11px] text-ink-faint">{t('onboardingMore')}</p>

          <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
            {summary.anyUsable ? (
              <>
                <button
                  type="button"
                  onClick={startNewChat}
                  className="inline-flex items-center gap-2 rounded-lg bg-accent px-7 py-2 text-ui font-medium text-white transition hover:opacity-90"
                >
                  <MessageSquarePlus size={15} />
                  <span>{t('onboardingCreateChat')}</span>
                </button>
                <button
                  type="button"
                  onClick={finish}
                  className="rounded-lg px-4 py-2 text-ui text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
                >
                  {t('onboardingSkip')}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={continueNoEngine}
                  className="rounded-lg bg-accent px-8 py-2 text-ui font-medium text-white transition hover:opacity-90"
                >
                  {t('onboardingStartNoEngine')}
                </button>
                <button
                  type="button"
                  onClick={finish}
                  className="rounded-lg px-4 py-2 text-ui text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
                >
                  {t('onboardingSkip')}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
