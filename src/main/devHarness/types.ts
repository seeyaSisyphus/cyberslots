import type { BrowserWindow } from 'electron';

import type { DomainEventBus } from '../app/domainEventBus';
import type { SessionManager } from '../engine/SessionManager';
import type { MainPerfMonitor, MainPerfSample } from '../system/perfMonitor';
import type { CompatAuditSnapshot } from '@shared/types';

export interface DevHarnessPorts {
  bootId: string;
  processStartedAt: number;
  appReadyAt: number;
  packaged: boolean;
  profileDir: string;
  sandboxDir: string;
  userDataDir: string;
  cdpPort: number | null;
  sessions: Pick<
    SessionManager,
    | 'flushMessageWrites'
    | 'persistMetasOrThrow'
    | 'metaOf'
    | 'hasPendingWork'
    | 'outboxList'
    | 'backgroundTasksSnapshot'
    | 'getMessages'
    | 'list'
  >;
  domainBus: DomainEventBus;
  mainWindow: () => BrowserWindow | undefined;
  mainPerfMonitor?: Pick<MainPerfMonitor, 'latest'>;
  collectMainPerfSample: () => MainPerfSample;
  compatAuditSnapshot: () => CompatAuditSnapshot;
  managedChildPids: () => number[];
  managedChildren?: () => Array<{ pid: number; identity?: string }>;
  requestQuit: () => void;
  token?: string;
}

export interface HarnessInstanceInfo {
  pid: number;
  identity: string;
  bootId: string;
  rendererEpoch: string;
  harnessPort: number;
  cdpPort: number | null;
  token: string;
  canonicalUserData: string;
  profileDir: string;
  sandboxDir: string;
  startedAt: string;
  withRemote?: boolean;
}

export interface HarnessHealth {
  bootId: string;
  rendererEpoch: string;
  pid: number;
  identity: string;
  canonicalUserData: string;
  profileDir: string;
  sandboxDir: string;
  ports: { harness: number; cdp: number | null };
  mainReady: boolean;
  rendererReady: boolean;
  windowVisible: boolean;
  windowMinimized: boolean;
  visibilityState: string;
  dpr: number;
  zoomFactor: number;
  hmr: boolean;
  headless: boolean;
  perfLoggingEnabled: { main: boolean; renderer: boolean };
  electron: string;
  node: string;
  startup: Record<string, number | string | undefined>;
}
