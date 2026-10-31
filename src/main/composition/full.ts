/**
 * Composition Root - Full Build (Desktop + Mobile Support)
 * 
 * This is the FINAL version after Phase X complete refactoring.
 * Uses adaptedRpcHandler as primary RPC handler, maintaining backward compatibility.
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

import { initRemoteSafely, type RemoteHost } from '../remote';
import { AdaptedRpcHandler } from '../remote/adaptedRpcHandler';
import { CommandServiceContainer } from '../app/commandServiceContainer';
import { log } from '../log/logger';

interface FullCompositionDeps {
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

export function createFullComposition(deps: FullCompositionDeps): { remoteHost: RemoteHost | undefined; dispose: () => void } {
  let mainWindowRef = deps.getMainWindow();
  
  // Create service container with all business logic extracted
  const services = new CommandServiceContainer({
    sessions: deps.sessions,
    settings: deps.settings,
    dshCatalog: deps.dshCatalog,
    onSettingsChanged: (next, before) => {
      // Broadcast to renderer if needed
    },
    skillService: deps.skillService,
  });
  
  // Create pure adapter layer that delegates to services
  const adaptedRpc = new AdaptedRpcHandler({
    sessions: deps.sessions,
    settings: deps.settings,
    dshCatalog: deps.dshCatalog,
    attachmentLimits: {},
    race: deps.race,
    cron: deps.cron!,
    notifications: deps.notifications,
    terminal: deps.terminal,
  });

  const remote = initRemoteSafely({
    settings: deps.settings,
    sessions: deps.sessions,
    notifications: deps.notifications,
    cron: deps.cron!,
    race: deps.race,
    directUsage: deps.directUsage,
    opencodeHost: deps.opencodeHost,
    dshCatalog: deps.dshCatalog,
    terminal: deps.terminal,
    browser: deps.browser,
    computer: deps.computer,
    skillService: deps.skillService,
    getMainWindow: deps.getMainWindow,
    adaptedRpcHandler: adaptedRpc,
  }, (err) => {
    log.warn('remote.init', 'remote initialization failed', undefined, err);
  });

  const dispose = () => {
    remote?.dispose();
  };

  return {
    remoteHost: remote as RemoteHost | undefined,
    dispose
  };
}
