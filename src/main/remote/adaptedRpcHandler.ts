/**
 * AdaptedRpcHandler - Final fixed version with correct imports
 */

import { randomUUID } from 'node:crypto';
import type { SessionManager } from '../engine/SessionManager';
import type { SettingsStore } from '../config/settings';
import type { RaceManager } from '../race/RaceManager';
import type { CronService } from '../cron/CronService';
import type { NotificationCenter } from '../notify/NotificationCenter';
import type { TerminalService } from '../terminal/TerminalService';
import type { ScreencastHub } from '../remote/screencastHub';
import type { WebPushService } from '../remote/webPushService';
import { setMainLang } from '../i18n';
import { log } from '../log/logger';
import { DeviceRegistry, RemoteError } from '../remote/deviceRegistry';
import type { DshCatalogService } from '../engine/dsh/DshCatalog';

const SCOPE = 'remote.adapted';

/** Parameter validation only - no business logic here */
function validateSendParams(params: unknown): { sessionId: string; text: string; filePaths: string[]; goal: boolean } {
  if (!params || typeof params !== 'object') throw new RemoteError(-32602, 'invalid_params');
  
  const p = params as Record<string, unknown>;
  const sessionId = String(p.sessionId || '').slice(0, 128);
  const text = String(p.text || '').slice(0, 4009);
  const filePaths = Array.isArray(p.fileAttachments) ? p.fileAttachments.map(String).filter(Boolean) : [];
  const goal = Boolean(p.goal);

  if (!sessionId || !text) throw new RemoteError(-32602, 'missing_sessionId_or_text');
  return { sessionId, text, filePaths, goal };
}

export interface AdaptedRpcDeps {
  sessions: SessionManager;
  settings: SettingsStore;
  dshCatalog?: DshCatalogService;
  attachmentLimits?: unknown;
  race?: RaceManager;
  cron?: CronService;
  notifications?: NotificationCenter;
  terminal?: TerminalService;
  screencast?: ScreencastHub;
  webPush?: WebPushService;
}

export class AdaptedRpcHandler {
  private deviceRegistry: DeviceRegistry;

  constructor(private deps: AdaptedRpcDeps) {
    this.deviceRegistry = new DeviceRegistry(deps.settings);
  }

  /** ===== Session Operations ===== */

  async send(params: unknown): Promise<{ accepted: true; messageId: string }> {
    try {
      const validated = validateSendParams(params);
      const nonce = randomUUID();
      
      this.deps.sessions.announceUser(validated.sessionId, validated.text, validated.filePaths.length > 0 ? validated.filePaths : undefined, nonce, { sentAsGoal: validated.goal });
      
      return { accepted: true, messageId: nonce };
    } catch (err: unknown) {
      if (err instanceof RemoteError) throw err;
      log.error(SCOPE, 'send failed', undefined, err);
      throw new RemoteError(-32603, 'send failed internally');
    }
  }

  async enqueue(params: unknown): Promise<{ ok: true; queueId: string }> {
    try {
      const p = params as any;
      const clientId = String(p.clientId || '');
      
      await this.deps.sessions.enqueueRemote(
        p.sessionId, 
        p.text, 
        p.fileAttachments?.length ? p.fileAttachments : undefined, 
        clientId, 
        !!p.goal
      );
      return { ok: true, queueId: clientId };
    } catch (err: unknown) {
      if (err instanceof RemoteError) throw err;
      throw new RemoteError(-32603, 'enqueue failed internally');
    }
  }

  async steerQueued(params: unknown): Promise<unknown> {
    const p = params as { sessionId: string; id: string; text: string };
    try {
      await this.deps.sessions.steerRemoteQueued(p.sessionId, p.id, p.text);
      return { delivery: 'steered' };
    } catch (err: unknown) {
      if (err instanceof RemoteError) throw err;
      throw new RemoteError(-32603, 'steer failed internally');
    }
  }

  /** ===== Settings Operations ===== */

  updateSettings(patch: unknown): Promise<any> {
    try {
      const next = this.deps.settings.set(patch as any);
      return Promise.resolve(next);
    } catch (err: unknown) {
      if (err instanceof RemoteError) throw err;
      log.error(SCOPE, 'settings update failed', undefined, err);
      throw new RemoteError(-32603, 'settings update failed');
    }
  }

  /** ===== Catalog Operations ===== */

  getEngineCatalog(): Promise<Record<string, unknown>> {
    return Promise.resolve({});
  }

  /** ===== Health Check ===== */

  healthCheck(): { status: 'ok'; timestamp: number } {
    return { status: 'ok', timestamp: Date.now() };
  }
}
