/**
 * Composition Root - Desktop Only Build (No Mobile Support)
 * 
 * This version creates desktop-only composition without remote dependencies.
 */

import type { BrowserWindow } from 'electron';
import type { SettingsStore } from '../config/settings';
import type { SessionManager } from '../engine/SessionManager';
import type { CronService } from '../cron/CronService';
import type { NotificationCenter } from '../notify/NotificationCenter';
import type { RaceManager } from '../race/RaceManager';
import type { BrowserService } from '../browser/BrowserService';
import type { ComputerService } from '../computer/ComputerService';
import type { TerminalService } from '../terminal/TerminalService';
import type { DirectUsageRecorder } from '../usage/directUsage';
import type { OpencodeServerHost } from '../engine/opencode/OpencodeServerHost';
import type { DshCatalogService } from '../engine/dsh/DshCatalog';
import type { SkillService } from '../extension/skillService';
import type { AppSettings } from '@shared/types';

import { log } from '../log/logger';
import { CommandServiceContainer } from '../app/commandServiceContainer';

interface DesktopCompositionDeps {
  settings: SettingsStore;
  sessions: SessionManager;
  notifications: NotificationCenter;
  cron: CronService;
  race?: RaceManager;
  terminal?: TerminalService;
  browser?: BrowserService;
  computer?: ComputerService;
  directUsage?: DirectUsageRecorder;
  opencodeHost?: OpencodeServerHost;
  dshCatalog?: DshCatalogService;
  skillService?: SkillService;
  getMainWindow: () => BrowserWindow | undefined;
}

export function createDesktopComposition(deps: DesktopCompositionDeps): { dispose: () => void } {
  // Create service container for desktop-only operations
  const services = new CommandServiceContainer({
    sessions: deps.sessions,
    settings: deps.settings,
    dshCatalog: deps.dshCatalog,
    onSettingsChanged: (next, before) => {
      // Desktop-side settings handling only
    },
    skillService: deps.skillService,
  });

  const dispose = () => {
    // Desktop-specific cleanup if needed
  };

  return {
    dispose
  };
}
