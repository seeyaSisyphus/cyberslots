import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import { isActiveBackgroundTask } from '@shared/backgroundTask';
import { perfLoggingEnabled } from '@shared/perfBudgets';
import { cutText } from '@shared/text';

import { log, setLogRunContext, subscribeLogWriteAck, type LogWriteAck } from '../log/logger';
import { identity as currentProcessIdentity } from '../platform/processIdentity';
import { registerManagedInterval, type ManagedIntervalHandle } from '../system/managedRuntime';
import { writeJsonAtomic } from '../util/atomicFile';
import { snapshotIpcPerformance } from '../util/ipcHandle';
import { canonicalPathOrAncestorOf } from '../util/pathIdentity';
import { setHarnessBoundarySink } from './boundary';
import { HarnessEventRing, type HarnessRingEvent } from './events';
import {
  configureHarnessIsolation,
  harnessEnabled,
  harnessOwnedSessionIds,
  harnessRunLease,
  harnessWithRemoteFlag,
  seedHarnessOwnedSessions,
  setHarnessOwnershipListener,
  setHarnessRunLease,
  validateHarnessRuntimeLayout,
} from './isolationPolicy';
import type { DevHarnessPorts, HarnessHealth, HarnessInstanceInfo } from './types';

interface RendererState {
  rendererEpoch: string;
  visibilityState: string;
  dpr: number;
  zoomFactor: number;
  perfLoggingEnabled: boolean;
}

interface PendingAck {
  promise: Promise<LogWriteAck>;
  resolve: (ack: LogWriteAck) => void;
  cancel: (error?: Error) => void;
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function authorized(req: IncomingMessage, token: string, port: number): boolean {
  if (req.headers.host !== `127.0.0.1:${port}`) return false;
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://127.0.0.1:${port}`) return false;
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return false;
  const presented = header.slice('Bearer '.length);
  return timingSafeEqual(digest(presented), digest(token));
}

function json(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function bodyJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 1024 * 1024) throw new Error('request body exceeds 1 MiB');
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('expected a JSON object');
  return parsed as Record<string, unknown>;
}

export class DevHarnessServer {
  private readonly ring: HarnessEventRing;
  private readonly token: string;
  private readonly sseClients = new Set<ServerResponse>();
  private readonly pendingAcks = new Map<string, PendingAck>();
  private ownershipWrite: Promise<void> = Promise.resolve();
  private readonly detachDomain: () => void;
  private readonly detachAck: () => void;
  private readonly sseHeartbeat: ManagedIntervalHandle;
  private rendererEpoch = '';
  private port = 0;
  private processIdentity = '';
  private readonly startup: Record<string, number | string | undefined>;

  private constructor(
    private readonly ports: DevHarnessPorts,
    private readonly server: Server,
  ) {
    this.startup = {
      processStartedAt: ports.processStartedAt,
      appReadyAt: ports.appReadyAt,
    };
    this.token = ports.token ?? randomUUID();
    this.ring = new HarnessEventRing(ports.bootId, 2000, harnessRunLease);
    this.detachDomain = this.ring.attachDomainBus(ports.domainBus);
    this.detachAck = subscribeLogWriteAck((ack) => {
      this.pendingAcks.get(ack.token)?.resolve(ack);
    });
    setHarnessOwnershipListener(() => {
      this.ownershipWrite = this.ownershipWrite
        .then(() => this.persistOwnership())
        .catch((error) => log.warn('harness', 'ownership ledger persist failed', undefined, error));
    });
    setHarnessBoundarySink((record) => this.ring.record(`ipc.${record.kind}`, { ...record }));
    this.sseHeartbeat = registerManagedInterval('dev-harness-sse', 15_000, () => {
      for (const client of this.sseClients) client.write(': heartbeat\n\n');
    });
  }

  static async start(ports: DevHarnessPorts): Promise<DevHarnessServer | undefined> {
    if (!harnessEnabled() || ports.packaged) return undefined;
    configureHarnessIsolation({ bootId: ports.bootId, profileDir: ports.profileDir, sandboxDir: ports.sandboxDir });
    validateHarnessRuntimeLayout();
    const ownershipFile = join(ports.profileDir, 'harness-owned-sessions.json');
    const loadedOwnership = await readFile(ownershipFile, 'utf8').then(
      (raw) => {
        const parsed = JSON.parse(raw) as { sessions?: unknown };
        if (!parsed || !Array.isArray(parsed.sessions)) throw new Error('ownership ledger must contain a sessions array');
        return parsed.sessions;
      },
      (error) => {
        if (error?.code === 'ENOENT') return [];
        throw new Error(`Harness ownership ledger is unreadable: ${error instanceof Error ? error.message : String(error)}`);
      },
    );
    seedHarnessOwnedSessions(loadedOwnership);
    const server = createServer();
    const instance = new DevHarnessServer(ports, server);
    try {
      server.on('request', (req, res) => void instance.handle(req, res));
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve());
      });
      const address = server.address() as AddressInfo | null;
      if (!address) throw new Error('Harness server did not bind a port');
      instance.port = address.port;
      instance.processIdentity = await currentProcessIdentity(process.pid) ?? '';
      if (!instance.processIdentity) throw new Error('Cannot establish Harness main process identity');
      await instance.persistInstance();
      log.info('harness', 'control plane ready', { port: instance.port, cdpPort: ports.cdpPort });
      return instance;
    } catch (error) {
      await instance.close().catch(() => undefined);
      throw error;
    }
  }

  private instanceInfo(): HarnessInstanceInfo {
    return {
      pid: process.pid,
      identity: this.processIdentity,
      bootId: this.ports.bootId,
      rendererEpoch: this.rendererEpoch,
      harnessPort: this.port,
      cdpPort: this.ports.cdpPort,
      token: this.token,
      canonicalUserData: canonicalPathOrAncestorOf(this.ports.userDataDir),
      profileDir: this.ports.profileDir,
      sandboxDir: this.ports.sandboxDir,
      startedAt: new Date(Number(this.startup.processStartedAt)).toISOString(),
      withRemote: harnessWithRemoteFlag(),
    };
  }

  private async persistOwnership(): Promise<void> {
    const file = join(this.ports.profileDir, 'harness-owned-sessions.json');
    await writeJsonAtomic(file, { sessions: harnessOwnedSessionIds() });
    await chmod(file, 0o600).catch(() => undefined);
  }

  private async persistInstance(): Promise<void> {
    await mkdir(this.ports.profileDir, { recursive: true, mode: 0o700 });
    await chmod(this.ports.profileDir, 0o700);
    const file = join(this.ports.profileDir, 'instance.json');
    await writeJsonAtomic(file, this.instanceInfo());
    await chmod(file, 0o600);
  }

  markStartup(name: string, at: number | string = Date.now()): void {
    const firstOnly = new Set(['processStartedAt', 'appReadyAt', 'mainWindowCreatedAt', 'didFinishLoadAt', 'rendererBootedAt']);
    if (firstOnly.has(name) && this.startup[name] !== undefined) return;
    this.startup[name] = at;
    this.ring.record('startup.mark', { name });
  }

  record(type: string, summary: Record<string, string | number | boolean | null | string[]> = {}): void {
    this.ring.record(type, summary);
  }

  private async rendererState(): Promise<RendererState | undefined> {
    const win = this.ports.mainWindow();
    if (!win || win.isDestroyed()) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const state = await Promise.race([
      win.webContents.executeJavaScript(`(() => {
        const hook = window.__CS_HARNESS__;
        return hook ? { ...hook.state(), rendererEpoch: hook.rendererEpoch } : null;
      })()`, true) as Promise<RendererState | null>,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 1_500);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
    if (!state) return undefined;
    if (state.rendererEpoch !== this.rendererEpoch) {
      this.rendererEpoch = state.rendererEpoch;
      this.markStartup(this.startup.rendererBootedAt === undefined ? 'rendererBootedAt' : 'rendererReloadedAt');
      await this.persistInstance();
      this.ring.record('renderer.epoch', { rendererEpoch: state.rendererEpoch });
    }
    return { ...state, zoomFactor: win.webContents.getZoomFactor() };
  }

  private async health(): Promise<HarnessHealth> {
    const renderer = await this.rendererState().catch(() => undefined);
    const win = this.ports.mainWindow();
    const windowAlive = Boolean(win && !win.isDestroyed());
    return {
      bootId: this.ports.bootId,
      rendererEpoch: this.rendererEpoch,
      pid: process.pid,
      identity: this.processIdentity,
      canonicalUserData: canonicalPathOrAncestorOf(this.ports.userDataDir),
      profileDir: this.ports.profileDir,
      sandboxDir: this.ports.sandboxDir,
      ports: { harness: this.port, cdp: this.ports.cdpPort },
      mainReady: true,
      rendererReady: renderer !== undefined,
      windowVisible: windowAlive && win!.isVisible(),
      windowMinimized: windowAlive && win!.isMinimized(),
      visibilityState: renderer?.visibilityState ?? 'unknown',
      dpr: renderer?.dpr ?? 0,
      zoomFactor: renderer?.zoomFactor ?? 0,
      hmr: process.env.HMR_OFF !== '1',
      headless: false,
      perfLoggingEnabled: { main: perfLoggingEnabled(), renderer: renderer?.perfLoggingEnabled ?? false },
      electron: process.versions.electron ?? 'unknown',
      node: process.versions.node,
      startup: { ...this.startup },
    };
  }

  private async settle(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = body.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('sessionId is required');
    const rawTurnId = body.turnId;
    if (
      rawTurnId !== undefined &&
      rawTurnId !== null &&
      (typeof rawTurnId !== 'number' || !Number.isSafeInteger(rawTurnId) || rawTurnId <= 0)
    ) {
      throw new Error('turnId must be a positive safe integer');
    }
    await Promise.all([
      this.ports.sessions.flushMessageWrites(sessionId),
      this.ports.sessions.persistMetasOrThrow(),
    ]);
    const meta = this.ports.sessions.metaOf(sessionId);
    if (!meta) return { settled: false, reason: 'session-missing', bootId: this.ports.bootId, seq: this.ring.currentSeq() };
    const pendingWork = this.ports.sessions.hasPendingWork(sessionId, true);
    const queued = this.ports.sessions.outboxList(sessionId).length;
    const background = this.ports.sessions.backgroundTasksSnapshot(sessionId);
    const backgroundKnown = background !== null || meta.status === 'closed';
    const activeBackground = (background?.tasks ?? []).filter(isActiveBackgroundTask).length;
    const messages = this.ports.sessions.getMessages(sessionId);
    const requestedTurnId = typeof rawTurnId === 'number' ? rawTurnId : undefined;
    const matchedTurnId = requestedTurnId === undefined
      ? [...messages].reverse().find((message) => message.kind === 'turn_end')?.turnId
      : messages.find((message) => message.kind === 'turn_end' && message.turnId === requestedTurnId)?.turnId;
    const turnMatched = requestedTurnId === undefined || matchedTurnId === requestedTurnId;
    const settled = !pendingWork && queued === 0 && backgroundKnown && activeBackground === 0 && turnMatched && meta.status !== 'running' && meta.status !== 'starting' && meta.status !== 'awaiting';
    return {
      settled,
      reason: settled ? 'settled' : pendingWork ? 'turn-or-retry-pending' : queued > 0 ? 'queued-messages' : !backgroundKnown ? 'background-unknown' : !turnMatched ? 'turn-mismatch' : activeBackground > 0 ? 'background-active' : 'session-not-idle',
      matchedTurnId,
      backgroundLedger: background === null ? 'null' : 'present',
      activeBackground,
      queued,
      bootId: this.ports.bootId,
      seq: this.ring.currentSeq(),
    };
  }

  private registerAck(token: string): PendingAck {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resolvePromise!: (ack: LogWriteAck) => void;
    let rejectPromise!: (error: Error) => void;
    const promise = new Promise<LogWriteAck>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    // 早退路径只取消等待，不让 5 秒后的 reject 变成未处理拒绝。
    void promise.catch(() => undefined);
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      this.pendingAcks.delete(token);
    };
    timer = setTimeout(() => {
      cleanup();
      rejectPromise(new Error('renderer log ACK timed out'));
    }, 5000);
    timer.unref();
    this.pendingAcks.set(token, {
      promise,
      resolve: (ack) => {
        cleanup();
        resolvePromise(ack);
      },
      cancel: (error) => {
        cleanup();
        if (error) rejectPromise(error);
      },
    });
    return this.pendingAcks.get(token)!;
  }

  private async flushLogs(): Promise<Record<string, unknown>> {
    const win = this.ports.mainWindow();
    const result: Record<string, unknown> = {
      ipc: snapshotIpcPerformance(),
      mobile: { unavailable: true, reason: 'mobile logId ACK is not connected in this run' },
    };
    if (!win || win.isDestroyed()) return { ...result, renderer: { degraded: 'window-unavailable' } };
    const token = randomUUID();
    const pending = this.registerAck(token);
    try {
      const sent = await win.webContents.executeJavaScript(
        `window.__CS_HARNESS__ ? window.__CS_HARNESS__.flushAndAck(${JSON.stringify(token)}) : null`,
        true,
      ) as boolean | null;
      if (sent !== true) return { ...result, renderer: { degraded: 'renderer-hook-unavailable' } };
      const received = await pending.promise;
      const stats = await win.webContents.executeJavaScript('window.__CS_HARNESS__.logStats()', true) as unknown;
      return { ...result, renderer: { ack: received.counts, stats } };
    } catch (error) {
      return { ...result, renderer: { degraded: error instanceof Error ? error.message : String(error) } };
    } finally {
      pending.cancel();
    }
  }

  private streamEvents(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const lastEventId = req.headers['last-event-id'];
    const cursor = typeof lastEventId === 'string' ? lastEventId : undefined;
    const snapshot = this.ring.since(cursor);
    res.write(`event: ready\ndata: ${JSON.stringify({ bootId: this.ports.bootId, oldestSeq: snapshot.oldestSeq, latestSeq: snapshot.latestSeq, gap: snapshot.gap, reset: snapshot.reset, dropped: snapshot.dropped })}\n\n`);
    if (!snapshot.gap) {
      for (const event of snapshot.events) this.writeSse(res, event);
    }
    const detach = this.ring.subscribe((event) => this.writeSse(res, event));
    this.sseClients.add(res);
    req.on('close', () => {
      detach();
      this.sseClients.delete(res);
    });
  }

  private writeSse(res: ServerResponse, event: HarnessRingEvent): void {
    res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!authorized(req, this.token, this.port)) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }
    const method = req.method ?? 'GET';
    try {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`);
      if (method === 'GET' && url.pathname === '/health') {
        json(res, 200, await this.health());
        return;
      }
      if (method === 'GET' && url.pathname === '/state') {
        json(res, 200, {
          bootId: this.ports.bootId,
          main: this.ports.mainPerfMonitor?.latest() ?? { managed: undefined },
          sample: this.ports.collectMainPerfSample(),
          compatAudit: this.ports.compatAuditSnapshot(),
          sessions: this.ports.sessions.list().length,
          managedChildPids: this.ports.managedChildPids(),
          managedChildren: this.ports.managedChildren?.() ?? this.ports.managedChildPids().map((pid) => ({ pid })),
        });
        return;
      }
      if (method === 'POST' && url.pathname === '/session/settle') {
        json(res, 200, await this.settle(await bodyJson(req)));
        return;
      }
      if (method === 'GET' && url.pathname === '/events/ring') {
        json(res, 200, this.ring.since(url.searchParams.get('since') ?? undefined));
        return;
      }
      if (method === 'GET' && url.pathname === '/events/stream') {
        this.streamEvents(req, res);
        return;
      }
      if (method === 'POST' && url.pathname === '/trace/run') {
        const body = await bodyJson(req);
        if (typeof body.runId !== 'string') throw new Error('runId is required');
        const lease = setHarnessRunLease(body.runId);
        setLogRunContext(lease);
        this.ring.record('trace.run', lease);
        json(res, 200, lease);
        return;
      }
      if (method === 'POST' && url.pathname === '/trace/mark') {
        const body = await bodyJson(req);
        const lease = harnessRunLease();
        if (typeof body.runId === 'string' && body.runId !== lease.runId) {
          json(res, 409, { error: 'run lease mismatch', lease });
          return;
        }
        const mark = {
          runId: lease.runId,
          generation: lease.generation,
          actionId: typeof body.actionId === 'string' ? body.actionId : '',
          phase: typeof body.phase === 'string' ? body.phase : 'step',
          name: cutText(typeof body.name === 'string' ? body.name : 'step', 200),
          ms: typeof body.ms === 'number' ? body.ms : 0,
          ok: body.ok !== false,
        };
        log.info('harness.trace', 'step', mark);
        this.ring.record('trace.mark', { ...mark });
        json(res, 200, { ok: true });
        return;
      }
      if (method === 'POST' && url.pathname === '/logs/flush') {
        json(res, 200, await this.flushLogs());
        return;
      }
      if (method === 'POST' && url.pathname === '/quit') {
        json(res, 202, { accepted: true, bootId: this.ports.bootId });
        setTimeout(() => this.ports.requestQuit(), 20).unref();
        return;
      }
      json(res, 404, { error: 'not found' });
    } catch (error) {
      json(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  async close(): Promise<void> {
    setHarnessOwnershipListener(undefined);
    await this.ownershipWrite.catch(() => undefined);
    await this.persistOwnership().catch((error) => log.warn('harness', 'ownership ledger persist failed', undefined, error));
    this.detachDomain();
    this.detachAck();
    setHarnessBoundarySink(undefined);
    this.sseHeartbeat.stop();
    for (const client of this.sseClients) client.end();
    this.sseClients.clear();
    for (const pending of this.pendingAcks.values()) pending.cancel(new Error('Harness server closed before the renderer ACK'));
    this.pendingAcks.clear();
    if (!this.server.listening) return;
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

export async function startDevHarnessServer(ports: DevHarnessPorts): Promise<DevHarnessServer | undefined> {
  return DevHarnessServer.start(ports);
}
