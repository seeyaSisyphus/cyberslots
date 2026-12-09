/**
 * IPC registration — thin aggregator delegating to domain IPC modules under `src/main/ipc/*.ipc.ts`.
 */

import { app } from 'electron';
import { join } from 'node:path';
import type { EngineCliUpdateProgress, EngineCliUpdateResult } from '@shared/types';
import { createApplicationServices, type ApplicationServices } from './composition/application';
import type { BrowserService } from './browser/BrowserService';
import type { ComputerService } from './computer/ComputerService';
import type { SettingsStore } from './config/settings';
import { sanitizeCronAgentPreset, type CronService } from './cron/CronService';
import { normalizeCronHandover } from './cron/cronHandover';
import { actCronRail, attachCronRail } from './cron/rail';
import type { DshCatalogHostPort, OpencodeCatalogHostPort } from './engine/plugins';
import type { SessionManager } from './engine/SessionManager';
import type { SkillService } from './extension/skillService';
import { registerAppUpdateIpc } from './ipc/appUpdate.ipc';
import { registerCronIpc } from './ipc/cron.ipc';
import { registerEngineIpc } from './ipc/engine.ipc';
import { registerExtensionIpc } from './ipc/extension.ipc';
import { registerRaceIpc } from './ipc/race.ipc';
import { registerSessionIpc } from './ipc/session.ipc';
import { registerSessionLinkIpc } from './ipc/sessionLink.ipc';
import { registerSystemIpc } from './ipc/system.ipc';
import type { IpcRegisterContext, IpcRegistrar } from './ipc/types';
import { registerWorktreeIpc } from './ipc/worktree.ipc';
import { notificationCenter } from './notify/NotificationCenter';
import type { PetWindow } from './pet/PetWindow';
import type { RaceManager } from './race/RaceManager';
import type { TerminalService } from './terminal/TerminalService';
import { trustService } from './trust/trustService';
import type { DirectUsageRecorder } from './usage/directUsage';
import { registerExternalCaptureIpc } from './webbrowser/externalCapture';
import { registerWebBrowserIpc, type WebBrowserService } from './webbrowser/WebBrowserService';
import type { XAgentService } from './xagent/XAgentService';

export type { IpcRegisterContext, IpcRegistrar } from './ipc/types';
export { invalidateEngineConfigsSnapshot } from './ipc/engine.ipc';

const DOMAIN_IPC_REGISTRARS: readonly IpcRegistrar[] = [
  registerSessionIpc,
  registerSessionLinkIpc,
  registerEngineIpc,
  registerAppUpdateIpc,
  registerRaceIpc,
  registerCronIpc,
  registerWorktreeIpc,
  registerExtensionIpc,
  registerSystemIpc,
];

export function registerIpc(
  sessions: SessionManager,
  directUsage: DirectUsageRecorder,
  settings: SettingsStore,
  cron: CronService,
  opencodeHost: OpencodeCatalogHostPort,
  dshCatalog: DshCatalogHostPort,
  terminal: TerminalService,
  race: RaceManager,
  browser: BrowserService,
  computer: ComputerService,
  skillService: SkillService,
  pet?: PetWindow,
  webBrowser?: WebBrowserService,
  /** 引擎 CLI 升级终态出口（推渲染层）：直接升级与排队收口共用同一出口。
   *  升级期间用户可能已切走设置页（组件重挂载），结果必须主动告知而不是
   *  等它回来重拉，否则新实例会永远停在「升级中」。由 index.ts 注入。 */
  onEngineCliUpdateOutcome?: (outcome: EngineCliUpdateResult) => void,
  /** 升级实时进度出口（推渲染层）：阶段 / 字节 / 速度 / ETA。 */
  onEngineCliUpdateProgress?: (progress: EngineCliUpdateProgress) => void,
  /** 应用服务层实例（桌面 IPC 与手机 RPC 共用的唯一业务实现）。
   *
   *  生产入口由 `index.ts` 显式注入同一实例；缺省时走 `composition/application`
   *  的同一工厂（仅供测试/容错构造），**不得**在这里另写一份业务逻辑。 */
  application?: ApplicationServices,
  relaunchApp?: () => void,
  xagent?: XAgentService,
): void {
  // 唯一装配点：缺省时**懒建**。注册期不调用工厂 —— 生产入口恒显式注入，
  // 测试/容错构造则等真正读取某个服务时才落一次，避免注册阶段提前求值副作用。
  let fallbackApplications: ApplicationServices | undefined;
  const fallback = (): ApplicationServices =>
    (fallbackApplications ??= createApplicationServices({
      settings,
      sessions,
      cron,
      race,
      notifications: notificationCenter(),
      skillService,
      managedSkillsRoot: () => join(app.getPath('userData'), 'skills'),
      directUsage,
      xagent,
      cronAttachRail: (meta, parentId) => attachCronRail(sessions, cron, meta, parentId),
      cronHelpers: {
        actRail: actCronRail,
        sanitizeAgentPreset: sanitizeCronAgentPreset,
        normalizeHandover: normalizeCronHandover,
      },
      trust: trustService,
    }));
  const apps: ApplicationServices = application ?? {
    get settings() {
      return fallback().settings;
    },
    get sessionLifecycle() {
      return fallback().sessionLifecycle;
    },
    get archiveDeleteFlow() {
      return fallback().archiveDeleteFlow;
    },
    get sessionDispatch() {
      return fallback().sessionDispatch;
    },
    get sessionLink() {
      return fallback().sessionLink;
    },
    get skillProposal() {
      return fallback().skillProposal;
    },
    get worktree() {
      return fallback().worktree;
    },
    get workspaceCatalog() {
      return fallback().workspaceCatalog;
    },
    get cron() {
      return fallback().cron;
    },
    get subagentRole() {
      return fallback().subagentRole;
    },
    get raceControl() {
      return fallback().raceControl;
    },
  };
  // 内置浏览器（web:* 域，自带 ipcMain.handle 注册；cwdOf 解析会话工程根）。
  if (webBrowser) registerWebBrowserIpc(webBrowser, (id) => sessions.cwdOf(id) ?? '');
  // 外部窗口批注（来源 2 无 CDP 降级形态）：desktopCapturer 枚举 + 整窗截图，无服务依赖。
  registerExternalCaptureIpc();

  const ctx: IpcRegisterContext = {
    sessions,
    directUsage,
    settings,
    cron,
    opencodeHost,
    dshCatalog,
    terminal,
    race,
    browser,
    computer,
    skillService,
    pet,
    onEngineCliUpdateOutcome,
    onEngineCliUpdateProgress,
    apps,
    relaunchApp,
    xagent,
  };
  for (const register of DOMAIN_IPC_REGISTRARS) register(ctx);
}
