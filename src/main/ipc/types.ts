/**
 * IPC domain registration shared context & small helpers.
 */

import { app } from 'electron';
import type { AppSettings, EngineCliUpdateProgress, EngineCliUpdateResult } from '@shared/types';
import type { ApplicationServices } from '../composition/application';
import type { SettingsStore } from '../config/settings';
import type { CronService } from '../cron/CronService';
import type { SessionManager } from '../engine/SessionManager';
import type { DshCatalogService } from '../engine/dsh/DshCatalog';
import type { OpencodeServerHost } from '../engine/opencode/OpencodeServerHost';
import type { SkillService } from '../extension/skillService';
import type { PetWindow } from '../pet/PetWindow';
import type { RaceManager } from '../race/RaceManager';
import type { TerminalService } from '../terminal/TerminalService';
import type { DirectUsageRecorder } from '../usage/directUsage';
import type { BrowserService } from '../browser/BrowserService';
import type { ComputerService } from '../computer/ComputerService';
import type { XAgentService } from '../xagent/XAgentService';

export interface IpcRegisterContext {
  sessions: SessionManager;
  directUsage: DirectUsageRecorder;
  settings: SettingsStore;
  cron: CronService;
  opencodeHost: OpencodeServerHost;
  dshCatalog: DshCatalogService;
  terminal: TerminalService;
  race: RaceManager;
  browser: BrowserService;
  computer: ComputerService;
  skillService: SkillService;
  pet?: PetWindow;
  broadcastSettings?: (next: AppSettings, before?: AppSettings) => void;
  onEngineCliUpdateOutcome?: (outcome: EngineCliUpdateResult) => void;
  onEngineCliUpdateProgress?: (progress: EngineCliUpdateProgress) => void;
  apps: ApplicationServices;
  relaunchApp?: () => void;
  xagent?: XAgentService;
}

export type IpcRegistrar = (ctx: IpcRegisterContext) => void;

/**
 * 原生「选文件夹」对话框的起点兜底（跟随「起始位置」设置）：主目录 → 显式传 home
 * （绕开 Electron 43 起的「下载目录」默认）；根层 → 不传（原生对话框没有根层概念，
 * 交回系统默认）。仅在本进程尚无「上次目录」记忆时生效（有记忆时仍回填上次目录）。
 */
export function nativePickFallback(settings: SettingsStore): string | undefined {
  return settings.get().folderPickerStart === 'home' ? app.getPath('home') : undefined;
}
