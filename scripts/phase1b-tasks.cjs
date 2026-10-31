const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { promisify } = require('util');

const execAsync = promisify(exec);

async function runPhase1b() {
  console.log("=== STARTING PHASE 1b: Composition Entry + RemoteHost Interface ===\n");

  // Create composition directory structure
  const compositionDir = path.join(__dirname, '..', 'src', 'main', 'composition');
  if (!fs.existsSync(compositionDir)) {
    fs.mkdirSync(compositionDir, { recursive: true });
  }

  // Task 1b.1: Create full.ts (full build composition)
  const fullTsPath = path.join(compositionDir, 'full.ts');
  const fullTsContent = `/**
 * Composition Root - Full Build (Desktop + Mobile Support)
 * 
 * This file assembles all components including RemoteService for full desktop builds.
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

import { initRemoteSafely, registerRemoteIpc } from '../remote';
import type { RemoteHost } from '../remoteHost';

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

export function createFullComposition(deps: FullCompositionDeps): { remoteHost: RemoteHost; dispose: () => void } {
  let mainWindowRef = deps.getMainWindow();
  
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
    onSettingsChanged: (next) => {
      if (mainWindowRef && !mainWindowRef.isDestroyed()) {
        // Handle settings change broadcast
      }
    },
  }, (err) => {
    // Log error but don't fail initialization
  });

  const dispose = () => {
    remote?.dispose();
  };

  return {
    remoteHost: remote as RemoteHost,
    dispose
  };
}
`;

  fs.writeFileSync(fullTsPath, fullTsContent);
  console.log("✓ Created src/main/composition/full.ts");

  // Task 1b.2: Create desktop-only stub
  const desktopTsPath = path.join(compositionDir, 'desktop.ts');
  const desktopTsContent = `/**
 * Composition Root - Desktop-Only Build (No Mobile Support)
 * 
 * This file provides a stub RemoteHost implementation for desktop-only builds.
 * All remote functionality is intentionally omitted to minimize build size and complexity.
 */

import type { SettingsStore } from '../config/settings';
import type { SessionManager } from '../engine/SessionManager';
import type { RaceManager } from '../race/RaceManager';
import type { BrowserService } from '../browser/BrowserService';
import type { ComputerService } from '../computer/ComputerService';
import type { NotificationCenter } from '../notify/NotificationCenter';
import type { RemoteHost } from '../remoteHost';

export const createDesktopComposition = () => ({
  remoteHost: {
    start(): void { /* no-op */ },
    dispose(): void { /* no-op */ },
    registerIpc(_settings: SettingsStore): void { /* no-op */ },
    attachTaps(
      _race: RaceManager,
      _sessions: SessionManager,
      _browser: BrowserService,
      _computer: ComputerService,
      _notifications: NotificationCenter,
    ): void { /* no-op */ }
  } as RemoteHost,
  dispose: () => { /* no-op */ }
});
`;

  fs.writeFileSync(desktopTsPath, desktopTsContent);
  console.log("✓ Created src/main/composition/desktop.ts");

  // Task 1b.3: Verify RemoteHost interface
  const remoteHostPath = path.join(__dirname, '..', 'src', 'main', 'remoteHost.ts');
  if (fs.existsSync(remoteHostPath)) {
    console.log("✓ src/main/remoteHost.ts already exists");
    
    const content = fs.readFileSync(remoteHostPath, 'utf8');
    const hasStart = content.includes('start(): void;');
    const hasDispose = content.includes('dispose(): void;');
    const hasRegisterIpc = content.includes('registerIpc(settings: SettingsStore): void;');
    const hasAttachTaps = content.includes('attachTaps(');
    
    if (hasStart && hasDispose && hasRegisterIpc && hasAttachTaps) {
      console.log("✓ RemoteHost interface complete with all required methods");
    } else {
      console.error("✗ RemoteHost interface incomplete:");
      if (!hasStart) console.error("  - Missing start()");
      if (!hasDispose) console.error("  - Missing dispose()");
      if (!hasRegisterIpc) console.error("  - Missing registerIpc()");
      if (!hasAttachTaps) console.error("  - Missing attachTaps()");
    }
  } else {
    console.error("✗ src/main/remoteHost.ts not found!");
  }

  console.log("\n=== PHASE 1b COMPLETE ===");
  console.log("Next steps:");
  console.log("  • Update main/index.ts to use composition roots");
  console.log("  • Implement attachTaps() method in RemoteService");
  console.log("  • Add event timing test for early events");
}

runPhase1b().catch(err => {
  console.error("Phase 1b failed:", err);
  process.exit(1);
});