/**
 * P1.4 事故回放驱动（真实适配器 + 真实不变量监视器 + 协议 issue 采集）。
 *
 * 复用现有适配器的公开构造/传输边界（不碰私有字段、无 `as any`），将
 * FlightRecorder 落盘的 incident bundle（`wire.jsonl` + `incident.json` / `snapshot.json`）
 * 经真实适配器回放并核对复现的违例码 / issue 码。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EngineEvent, EngineId, OpencodeCatalog } from '@shared/types';
import { AntigravityAdapter } from '../../src/main/engine/antigravity/AntigravityAdapter';
import { createAntigravityAcpProcess } from '../../src/main/engine/antigravity/AntigravityAcpProcess';
import { ClaudeAdapter } from '../../src/main/engine/claude/ClaudeAdapter';
import { CodexAdapter } from '../../src/main/engine/codex/CodexAdapter';
import { DshAdapter, type DshServerHostLike } from '../../src/main/engine/dsh/DshAdapter';
import type { DshMuxListener, DshServerInfo } from '../../src/main/engine/dsh/DshServerHost';
import {
  normalizeEventsItem,
  normalizeFollowItem,
  type DshConnection,
} from '../../src/main/engine/dsh/protocol';
import type { FacetedEngineAdapter } from '../../src/main/engine/EngineAdapter';
import { setProtocolIssueObserver, type ProtocolIssue } from '../../src/main/engine/ir';
import { KapServerHost } from '../../src/main/engine/kimi/KapServerHost';
import { KimiKapAdapter } from '../../src/main/engine/kimi/KimiKapAdapter';
import { OmpAdapter } from '../../src/main/engine/omp/OmpAdapter';
import { type OmpFrame } from '../../src/main/engine/omp/rpcTransport';
import {
  OpencodeAdapter,
  type OpencodeEventHubLike,
  type OpencodeServerHostLike,
} from '../../src/main/engine/opencode/OpencodeAdapter';
import type { OpencodeSseEvent } from '../../src/main/engine/opencode/OpencodeEventHub';
import { PiAdapter } from '../../src/main/engine/pi/PiAdapter';
import { FakePiChannel } from '../../src/main/engine/pi/fixtures/fakeChannel';
import { parsePiFrame, type PiFrame } from '../../src/main/engine/pi/piProtocol';
import { TurnInvariantMonitor, type TurnInvariantViolation } from '../../src/main/engine/turnInvariantMonitor';
import { DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER } from '../../src/main/providers/antigravity/antigravityQuota';
import { createEngineEventSource, EngineTestDriver } from '../helpers/engineCompatibility/driver';
import { FakeKapServer } from '../helpers/engineCompatibility/kimiDriver';
import { FakeOmpTransport } from '../helpers/engineCompatibility/ompDriver';

export interface IncidentMetadata {
  engine: EngineId;
  trigger?: string;
  detail?: string;
  codes: string[];
  issueKinds: string[];
  confirmedReason?: string;
  certified?: boolean;
}

export interface IncidentReplayResult {
  engine: EngineId;
  incidentDir: string;
  expectedCodes: string[];
  reproducedCodes: string[];
  matchedCodes: string[];
  missingCodes: string[];
  violations: TurnInvariantViolation[];
  issues: ProtocolIssue[];
  eventsCount: number;
  passed: boolean;
  runner: 'real-adapter';
}

const VALID_ENGINES = new Set<EngineId>([
  'claude',
  'codex',
  'opencode',
  'kimi',
  'dsh',
  'omp',
  'pi',
  'antigravity',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function normalizeEngineId(raw: unknown): EngineId {
  if (typeof raw === 'string' && VALID_ENGINES.has(raw as EngineId)) return raw as EngineId;
  throw new Error(`Unsupported or missing incident engine: ${String(raw)}`);
}

export function readIncidentMetadata(dir: string): IncidentMetadata {
  const incidentPath = join(dir, 'incident.json');
  const snapshotPath = join(dir, 'snapshot.json');
  const incident = existsSync(incidentPath)
    ? (JSON.parse(readFileSync(incidentPath, 'utf8')) as Record<string, unknown>)
    : undefined;
  const snapshot = existsSync(snapshotPath)
    ? (JSON.parse(readFileSync(snapshotPath, 'utf8')) as Record<string, unknown>)
    : undefined;
  const normalizerPrefix = typeof snapshot?.normalizer === 'string' ? snapshot.normalizer.split('.')[0] : undefined;
  const engine = normalizeEngineId(incident?.engine ?? snapshot?.engine ?? normalizerPrefix);
  const codes = new Set<string>();
  const issueKinds = new Set<string>();
  const addCode = (c: unknown): void => {
    if (typeof c === 'string' && c.trim() !== '') codes.add(c.trim());
  };
  if (Array.isArray(incident?.codes)) incident.codes.forEach(addCode);
  if (Array.isArray(snapshot?.expectedCodes)) snapshot.expectedCodes.forEach(addCode);
  if (Array.isArray(incident?.issues)) {
    for (const item of incident.issues) {
      if (!isRecord(item)) continue;
      if (typeof item.kind === 'string' && item.kind.trim() !== '') {
        issueKinds.add(item.kind.trim());
        codes.add(item.kind.trim());
      }
      if (typeof item.detail === 'string' && item.detail.trim() !== '') {
        codes.add(item.detail.trim());
      }
    }
  }
  return {
    engine,
    ...(typeof incident?.trigger === 'string' ? { trigger: incident.trigger } : {}),
    ...(typeof incident?.detail === 'string' ? { detail: incident.detail } : {}),
    codes: [...codes],
    issueKinds: [...issueKinds],
    ...(typeof snapshot?.confirmedReason === 'string' ? { confirmedReason: snapshot.confirmedReason } : {}),
    ...(typeof snapshot?.certified === 'boolean' ? { certified: snapshot.certified } : {}),
  };
}

export function readIncidentWirePayloads(dir: string): Array<{ channel: string; direction: string; payload: unknown }> {
  const wirePath = join(dir, 'wire.jsonl');
  if (!existsSync(wirePath)) throw new Error(`Missing wire.jsonl in incident dir: ${dir}`);
  const lines = readFileSync(wirePath, 'utf8').split(/\r?\n/);
  const out: Array<{ channel: string; direction: string; payload: unknown }> = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//')) continue;
    const parsed = JSON.parse(trimmed) as unknown;
    if (isRecord(parsed) && typeof parsed.direction === 'string' && 'payload' in parsed) {
      out.push({
        channel: typeof parsed.channel === 'string' ? parsed.channel : 'unknown',
        direction: parsed.direction,
        payload: parsed.payload,
      });
    } else {
      out.push({ channel: 'raw', direction: 'in', payload: parsed });
    }
  }
  return out;
}

function codeAliasSet(raw: string): string[] {
  const out = [raw];
  if (raw === 'duplicate-turn-ended' || raw.startsWith('duplicate-turn-ended:')) {
    out.push('turn.ended.duplicate');
  } else if (raw === 'turn.ended.duplicate') {
    out.push('duplicate-turn-ended');
  }
  return out;
}

export function matchesIncidentCode(expected: string, reproduced: readonly string[]): boolean {
  const expectedAliases = codeAliasSet(expected);
  for (const rep of reproduced) {
    for (const candidate of expectedAliases) {
      if (rep === candidate || rep.startsWith(`${candidate}:`) || candidate.startsWith(`${rep}:`)) {
        return true;
      }
    }
  }
  return false;
}

const settleMicrotasks = async (ticks = 6): Promise<void> => {
  for (let i = 0; i < ticks; i += 1) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
};

function writeClaudeIncidentCli(scriptPath: string, inboundPayloads: unknown[], cwd: string): void {
  const normalized = inboundPayloads.map((p) =>
    JSON.parse(JSON.stringify(p).split('<cwd>').join(cwd)) as unknown,
  );
  const code = `#!/usr/bin/env node
'use strict';
if (process.argv.includes('--version')) { process.stdout.write('2.1.322 (Claude Code)\\n'); process.exit(0); }
const readline = require('node:readline');
const FRAMES = ${JSON.stringify(normalized)};
const out = (f) => process.stdout.write(JSON.stringify(f) + '\\n');
let replayed = false;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_request') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }
  if (msg.type === 'user' && !replayed) {
    replayed = true;
    setTimeout(() => {
      for (const frame of FRAMES) out(frame);
    }, 5);
  }
});
`;
  writeFileSync(scriptPath, code, { mode: 0o755 });
}

function writeCodexIncidentCli(scriptPath: string, inboundPayloads: unknown[], cwd: string): void {
  const normalized = inboundPayloads.map((p) =>
    JSON.parse(JSON.stringify(p).split('<cwd>').join(cwd)) as unknown,
  );
  const code = `#!/usr/bin/env node
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.167.0\\n'); process.exit(0); }
'use strict';
const readline = require('node:readline');
const FRAMES = ${JSON.stringify(normalized)};
const out = (f) => process.stdout.write(JSON.stringify(f) + '\\n');
let replayed = false;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && msg.method === 'initialize') {
    out({ id: msg.id, result: { userAgent: 'codex-incident/1.0' } });
    return;
  }
  if (msg.id !== undefined && (msg.method === 'thread/start' || msg.method === 'thread/resume')) {
    out({ id: msg.id, result: { thread: { id: 'thr-incident' }, model: 'o3', cwd: ${JSON.stringify(cwd)} } });
    return;
  }
  if (msg.id !== undefined && msg.method === 'turn/start') {
    out({ id: msg.id, result: { turn: { id: 'codex-turn-1' } } });
    if (!replayed) {
      replayed = true;
      setTimeout(() => {
        for (const frame of FRAMES) {
          if (frame && typeof frame === 'object' && frame.id !== undefined && frame.method === undefined) continue;
          out(frame);
        }
      }, 5);
    }
    return;
  }
  if (msg.id !== undefined && msg.method) {
    out({ id: msg.id, result: {} });
  }
});
`;
  writeFileSync(scriptPath, code, { mode: 0o755 });
}

function writeAgyIncidentCli(scriptPath: string, inboundPayloads: unknown[], cwd: string): void {
  const normalized = inboundPayloads.map((p) =>
    JSON.parse(JSON.stringify(p).split('<cwd>').join(cwd)) as unknown,
  );
  const code = `#!/usr/bin/env node
'use strict';
const readline = require('node:readline');
const FRAMES = ${JSON.stringify(normalized)};
const out = (f) => process.stdout.write(JSON.stringify(f) + '\\n');
let replayed = false;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    out({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.8' }, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/load') {
    out({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-incident-sess', modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } } });
    return;
  }
  if (msg.method === 'session/prompt') {
    if (!replayed) {
      replayed = true;
      setTimeout(() => {
        for (const frame of FRAMES) {
          if (frame && typeof frame === 'object' && frame.id !== undefined && frame.method === undefined) continue;
          out({ jsonrpc: '2.0', ...frame });
        }
        out({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 5);
    }
    return;
  }
  if (msg.id !== undefined && msg.method) {
    out({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`;
  writeFileSync(scriptPath, code, { mode: 0o755 });
}

class IncidentOmpTransport extends FakeOmpTransport {
  private readonly rawPayloads: OmpFrame[];
  private pushed = false;

  constructor(
    transportOptions: ConstructorParameters<typeof FakeOmpTransport>[0],
    sessionFile: string,
    inboundPayloads: OmpFrame[],
  ) {
    super(transportOptions, { sessionFile, autoCompletePrompts: false });
    this.rawPayloads = inboundPayloads;
  }

  override async start(): Promise<void> {
    await this.request({ type: 'negotiate_protocol', protocolVersion: 2 });
    await this.request({ type: 'set_event_filter', events: null, messageUpdates: 'delta' });
  }

  override request(command: OmpFrame, opts?: { timeoutMs?: number | null }): Promise<OmpFrame> {
    const type = typeof command.type === 'string' ? command.type : '';
    if (type === 'prompt') {
      const p = super.request(command, opts);
      if (!this.pushed) {
        this.pushed = true;
        setTimeout(() => {
          for (const frame of this.rawPayloads) {
            if (frame.type === 'ready' || frame.type === 'response') continue;
            this.emit(frame);
          }
        }, 5);
      }
      return p;
    }
    if (type === 'negotiate_protocol') {
      return Promise.resolve({ type: 'response', id: String(command.id ?? 'p0'), command: type, success: true, data: { protocolVersion: 2 } });
    }
    return super.request(command, opts);
  }
}

class IncidentDshHost implements DshServerHostLike {
  readonly running = true;
  readonly gen = 1;
  readonly origin = 'http://127.0.0.1:39001';
  private listener: DshMuxListener | undefined;

  conn(): DshConnection {
    return { origin: this.origin, cookie: 'incident-cookie' };
  }
  async ensure(): Promise<DshServerInfo> {
    return { origin: this.origin, gen: this.gen };
  }
  onExit(): () => void {
    return () => {};
  }
  onCatalogSignal(): () => void {
    return () => {};
  }
  onCommandsChanged(): () => void {
    return () => {};
  }
  onPluginsChanged(): () => void {
    return () => {};
  }
  subscribeSession(_sid: string, fn: DshMuxListener): () => void {
    this.listener = fn;
    return () => {
      if (this.listener === fn) this.listener = undefined;
    };
  }
  subscribeSubagent(): () => void {
    return () => {};
  }
  async respondEvent(): Promise<{ ok: boolean; reason?: string }> {
    return { ok: true };
  }
  stop(): void {}
  async reclaimOrphanedServers(): Promise<number> { return 0; }
  emitRawFrame(sessionId: string, raw: unknown): void {
    if (!this.listener || !isRecord(raw)) return;
    if (raw.type === 'waterfall') {
      const ev = normalizeEventsItem(raw);
      if (ev) this.listener(ev);
      return;
    }
    const payload = raw.type === 'item' && 'value' in raw ? raw.value : raw;
    const ev = normalizeFollowItem(sessionId, payload);
    if (ev) this.listener(ev);
  }
}

class IncidentOpencodeHost implements OpencodeServerHostLike {
  readonly running = true;
  readonly gen = 1;
  readonly url = 'http://127.0.0.1:49001';
  async ensure(): Promise<string> {
    return this.url;
  }
  async getCatalog(): Promise<OpencodeCatalog> {
    return { models: [], defaults: {}, settled: true };
  }
  headers(): Record<string, string> {
    return {};
  }
  onExit(): () => void {
    return () => {};
  }
  stop(): void {}
}

class IncidentOpencodeHub implements OpencodeEventHubLike {
  private listener: ((event: OpencodeSseEvent) => void) | undefined;
  subscribe(_dir: string, _sid: string, fn: (event: OpencodeSseEvent) => void): () => void {
    this.listener = fn;
    return () => {
      if (this.listener === fn) this.listener = undefined;
    };
  }
  subscribeDirectory(): () => void {
    return () => {};
  }
  emit(ev: OpencodeSseEvent): void {
    this.listener?.(ev);
  }
}

export async function replayIncidentDir(
  dir: string,
  options: { timeoutMs?: number } = {},
): Promise<IncidentReplayResult> {
  const meta = readIncidentMetadata(dir);
  const wireEnvelopes = readIncidentWirePayloads(dir);
  const inbound = wireEnvelopes
    .filter((env) => env.direction === 'in')
    .map((env) => env.payload);

  const workDir = mkdtempSync(join(tmpdir(), 'cs-incident-replay-'));
  const cwd = join(workDir, 'cwd');
  const sessionsDir = join(workDir, 'sessions');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

  const issues: ProtocolIssue[] = [];
  const runtimeViolations: TurnInvariantViolation[] = [];
  const sessionId = `incident-${meta.engine}`;
  const turnInvariants = new TurnInvariantMonitor({
    consoleHighlight: false,
    onRuntimeViolation: (_sid, _eng, v) => runtimeViolations.push(v),
    onSilentInvariant: (_sid, _eng, v) => runtimeViolations.push(v),
  });
  setProtocolIssueObserver((issue) => issues.push(issue));

  const eventSource = createEngineEventSource();
  eventSource.subscribe((event: EngineEvent) => {
    turnInvariants.observe(sessionId, meta.engine, event);
  });

  const prevFetch = globalThis.fetch;
  let kapServer: FakeKapServer | undefined;
  let adapter: FacetedEngineAdapter;
  let triggerWireDelivery: (() => void) | undefined;

  try {
    switch (meta.engine) {
      case 'pi': {
        const channel = new FakePiChannel();
        adapter = new PiAdapter(
          {
            cwd,
            sessionDir: sessionsDir,
            permissionMode: 'default',
            turnTimeoutMin: 0,
            createChannel: (opts) => channel.attach(opts),
            // 与 `PI_MIN_VERSION` 同步：事故回放也要模拟**受支持**的 pi（≥1.6.0），
            // 否则版本门会在回放前就把适配器挡掉，回放变成永红。
            probeVersion: () => '1.6.0',
            resolveSpawn: (args) => ({ command: 'pi', args }),
          },
          eventSource.emit,
        );
        triggerWireDelivery = () => {
          for (const payload of inbound) {
            const parsed = parsePiFrame(JSON.stringify(payload));
            if (parsed.frame) {
              channel.emit(parsed.frame);
            } else if (isRecord(payload)) {
              channel.emit(payload as unknown as PiFrame);
            }
          }
        };
        break;
      }
      case 'omp': {
        const sessionFile = join(sessionsDir, 'omp-incident.jsonl');
        const ompInbound = inbound.filter(isRecord) as OmpFrame[];
        adapter = new OmpAdapter(
          {
            cwd,
            sessionDir: sessionsDir,
            permissionMode: 'default',
            turnTimeoutMin: 0,
            createTransport: (opts) => new IncidentOmpTransport(opts, sessionFile, ompInbound),
          },
          eventSource.emit,
        );
        break;
      }
      case 'dsh': {
        const dshSessionId = 'dsh-incident-sess';
        const host = new IncidentDshHost();
        globalThis.fetch = (async (input: string | URL | Request) => {
          const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const pathname = new URL(urlStr).pathname;
          const endpoint = pathname.replace(/^\/api\//, '');
          let value: unknown = {};
          if (endpoint === 'session/create') value = { sessionId: dshSessionId };
          else if (endpoint === 'session/projections') value = { kind: 'sequenced', asOfSeq: 1, values: {} };
          else if (endpoint === 'session/modelCatalog') value = { routableProviders: ['deepseek-official'] };
          else if (endpoint === 'agentPresets/list') value = { presets: [{ id: 'standard', order: 1, isDefault: true }] };
          else if (endpoint === 'commands/list' || endpoint === 'pluginManager/listBundles') value = [];
          return new Response(JSON.stringify({ type: 'server-response', rpcId: 'rpc-1', result: { ok: true, value } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }) as typeof globalThis.fetch;
        adapter = new DshAdapter(
          { cwd, sessionId: dshSessionId, permissionMode: 'default', turnTimeoutMin: 0, dshHome: sessionsDir },
          eventSource.emit,
        );
        triggerWireDelivery = () => {
          for (const payload of inbound) host.emitRawFrame(dshSessionId, payload);
        };
        break;
      }
      case 'opencode': {
        const ocSessionId = 'ses_incident';
        const host = new IncidentOpencodeHost();
        const hub = new IncidentOpencodeHub();
        globalThis.fetch = (async (input: string | URL | Request) => {
          const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const pathname = new URL(urlStr).pathname;
          let data: unknown = {};
          if (pathname === '/api/session') data = { id: ocSessionId, location: { directory: cwd } };
          else if (pathname === '/api/command') data = [];
          return new Response(JSON.stringify({ data }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }) as typeof globalThis.fetch;
        adapter = new OpencodeAdapter(
          { cwd, permissionMode: 'default', turnTimeoutMin: 0 },
          host,
          hub,
          eventSource.emit,
        );
        triggerWireDelivery = () => {
          for (const payload of inbound) {
            if (!isRecord(payload)) continue;
            const type = asString(payload.type);
            if (!type) continue;
            const data = isRecord(payload.data) ? payload.data : {};
            hub.emit({
              id: asString(payload.id),
              created: typeof payload.created === 'number' ? payload.created : undefined,
              type,
              data,
            });
          }
        };
        break;
      }
      case 'kimi': {
        kapServer = await FakeKapServer.start({ sessionId: 'kap-incident' });
        const host = new KapServerHost();
        host.ensure = async () => kapServer!.info;
        host.fetchServerMeta = async () => ({ serverVersion: '2.7.2' });
        adapter = new KimiKapAdapter(
          { host, cwd, permissionMode: 'default', turnTimeoutMin: 0 },
          eventSource.emit,
        );
        triggerWireDelivery = () => {
          for (const payload of inbound) {
            if (isRecord(payload)) kapServer?.sendRecordedFrame(payload);
          }
        };
        break;
      }
      case 'claude': {
        const scriptPath = join(workDir, 'fake-claude.cjs');
        writeClaudeIncidentCli(scriptPath, inbound, cwd);
        adapter = new ClaudeAdapter(
          {
            cwd,
            permissionMode: 'default',
            turnTimeoutMin: 0,
            cliEntry: scriptPath,
          },
          eventSource.emit,
        );
        break;
      }
      case 'codex': {
        const scriptPath = join(workDir, 'fake-codex.cjs');
        writeCodexIncidentCli(scriptPath, inbound, cwd);
        adapter = new CodexAdapter(
          {
            cwd,
            permissionMode: 'default',
            turnTimeoutMin: 0,
            cliEntry: scriptPath,
          },
          eventSource.emit,
        );
        break;
      }
      case 'antigravity': {
        const scriptPath = join(workDir, 'fake-agy.cjs');
        writeAgyIncidentCli(scriptPath, inbound, cwd);
        adapter = new AntigravityAdapter(
          {
            cwd,
            permissionMode: 'default',
            turnTimeoutMin: 0,
            quota: DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
            probeVersion: () => '1.5.8',
            resolveSpawn: () => ({ command: process.execPath, args: [scriptPath], label: 'fake-acp', installType: 'path' }),
            createProcess: (options) =>
              createAntigravityAcpProcess({ ...options, command: process.execPath, args: [scriptPath], shell: false }),
          },
          eventSource.emit,
        );
        break;
      }
    }

    const driver = new EngineTestDriver({
      adapter,
      engine: meta.engine,
      sessionId,
      cwd,
      eventSource,
    });

    await driver.start();
    const promptPromise = driver.prompt('replay incident').catch(() => undefined);
    await settleMicrotasks(4);
    triggerWireDelivery?.();
    const { promise: drainTimeout, resolve: resolveDrain } = Promise.withResolvers<void>();
    const drainTimer = setTimeout(resolveDrain, options.timeoutMs ?? 250);
    try {
      await Promise.race([promptPromise, drainTimeout]);
    } finally {
      clearTimeout(drainTimer);
    }
    await settleMicrotasks(6);
    // 自动应答可能挂起的权限卡后先做终局静默评估，捕获未闭合回合等不变量
    turnInvariants.evaluateSilentFinalize(sessionId, meta.engine);
    await driver.dispose({ waitForSettle: false });
    const driverReport = driver.finalize();
    await settleMicrotasks(2);

    const allViolations = [...runtimeViolations];
    const seenCodes = new Set(runtimeViolations.map((v) => v.code));
    for (const v of driverReport.violations) {
      if (!seenCodes.has(v.code)) {
        seenCodes.add(v.code);
        allViolations.push(v);
      }
    }

    const reproducedSet = new Set<string>();
    for (const v of allViolations) reproducedSet.add(v.code);
    for (const issue of issues) {
      reproducedSet.add(issue.kind);
      if (issue.detail) reproducedSet.add(issue.detail);
    }
    for (const ev of driver.events) {
      if (ev.type === 'error' && ev.code) reproducedSet.add(ev.code);
    }

    const reproducedCodes = [...reproducedSet];
    const expectedCodes = meta.codes;
    const matchedCodes = expectedCodes.filter((code) => matchesIncidentCode(code, reproducedCodes));
    const missingCodes = expectedCodes.filter((code) => !matchesIncidentCode(code, reproducedCodes));

    return {
      engine: meta.engine,
      incidentDir: dir,
      expectedCodes,
      reproducedCodes,
      matchedCodes,
      missingCodes,
      violations: allViolations,
      issues,
      eventsCount: driver.events.length,
      passed: missingCodes.length === 0 && (expectedCodes.length === 0 || reproducedCodes.length > 0),
      runner: 'real-adapter',
    };
  } finally {
    setProtocolIssueObserver(undefined);
    globalThis.fetch = prevFetch;
    await kapServer?.close().catch(() => undefined);
    rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
