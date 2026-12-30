import { PERF_BUDGETS } from './perfBudgets';

export type ChannelTransport = 'ipc' | 'rpc';
export type ChannelProfile = 'default' | 'long-async' | 'bulk-transfer';

export interface ChannelPerfPolicy {
  readonly warnMs: number;
  readonly responseWarnBytes: number;
  readonly profile: ChannelProfile;
  readonly reason: string;
}

export interface ChannelPerfOverride {
  readonly channel: string;
  readonly transport: ChannelTransport;
  readonly match?: 'exact' | 'prefix';
  readonly profile: Exclude<ChannelProfile, 'default'>;
  readonly warnMs?: number;
  readonly reason: string;
}

export const CHANNEL_RESPONSE_WARN_BYTES = 512 * 1024;
export const CHANNEL_PAYLOAD_MAX_DEPTH = 3;
export const CHANNEL_PAYLOAD_MAX_NODES = 64;

export const CHANNEL_PERF_OVERRIDES: readonly ChannelPerfOverride[] = Object.freeze([
  { channel: 'session:create', transport: 'ipc', profile: 'long-async', reason: 'session creation may start an engine and persist initial state' },
  { channel: 'session:prompt', transport: 'ipc', profile: 'long-async', reason: 'prompt dispatch may wait on cold engine start, trust/seed prep, or synchronous turn callers' },
  { channel: 'session:warm-up', transport: 'ipc', profile: 'long-async', reason: 'warm-up may wait on engine adapter spawn queue and handshake' },
  { channel: 'session:changes-list', transport: 'ipc', profile: 'long-async', reason: 'changes list aggregates shadow git diff and real git status probes (2s Phase 2 target budget matching git:session-status)' },
  { channel: 'title:generate', transport: 'ipc', profile: 'long-async', warnMs: 15_000, reason: 'title generation calls an external OpenAI-compatible HTTP endpoint with a 15s timeout' },
  // 显式逐通道登记全部 17 条 worktree:* 与 4 条 git:* IPC 通道（严禁通配前缀放行新慢通道）。
  { channel: 'worktree:inspect', transport: 'ipc', profile: 'long-async', reason: 'worktree inspect probes real git repos' },
  { channel: 'worktree:delete-precheck', transport: 'ipc', profile: 'long-async', reason: 'worktree delete precheck runs git status and branch checks' },
  { channel: 'worktree:current-branch', transport: 'ipc', profile: 'long-async', reason: 'worktree current branch queries git symbolic-ref' },
  { channel: 'worktree:merge-precheck', transport: 'ipc', profile: 'long-async', reason: 'worktree merge precheck runs git merge-tree dry run' },
  { channel: 'worktree:merge-apply', transport: 'ipc', profile: 'long-async', reason: 'worktree merge apply runs git merge subprocesses' },
  { channel: 'worktree:merge-abort', transport: 'ipc', profile: 'long-async', reason: 'worktree merge abort resets repository merge state' },
  { channel: 'worktree:merge-finalize', transport: 'ipc', profile: 'long-async', reason: 'worktree merge finalize cleans up worktree checkout' },
  { channel: 'worktree:merge-dispatch', transport: 'ipc', profile: 'long-async', reason: 'worktree merge dispatch coordinates git merge and prompt' },
  { channel: 'worktree:pending-summary', transport: 'ipc', profile: 'long-async', reason: 'worktree pending summary inspects active worktree repos' },
  { channel: 'worktree:quick-commit', transport: 'ipc', profile: 'long-async', reason: 'worktree quick commit executes git commit hooks' },
  { channel: 'worktree:migrate', transport: 'ipc', profile: 'long-async', reason: 'worktree migrate creates and populates isolated checkout' },
  { channel: 'worktree:isolate-precheck', transport: 'ipc', profile: 'long-async', reason: 'worktree isolate precheck probes repo cleanliness and branches' },
  { channel: 'worktree:branch-to-worktree', transport: 'ipc', profile: 'long-async', reason: 'worktree branch-to-worktree creates isolated checkout' },
  { channel: 'worktree:implement-plan-in-worktree', transport: 'ipc', profile: 'long-async', reason: 'worktree implement-plan creates isolated checkout and dispatches' },
  { channel: 'worktree:manage-list', transport: 'ipc', profile: 'long-async', reason: 'worktree manage list scans linked checkouts across repos' },
  { channel: 'worktree:manage-remove-checkout', transport: 'ipc', profile: 'long-async', reason: 'worktree remove checkout invokes git worktree remove' },
  { channel: 'worktree:manage-delete-branch', transport: 'ipc', profile: 'long-async', reason: 'worktree delete branch invokes git branch -d/-D' },
  // 目标值：完成 Phase 2 缓存与探测压缩后将 git:session-status 下调至 2_000ms。
  { channel: 'git:session-status', transport: 'ipc', profile: 'long-async', warnMs: 15_000, reason: 'git session status probes local branches and dirty counts' },
  { channel: 'git:commit-plan', transport: 'ipc', profile: 'bulk-transfer', warnMs: 10_000, reason: 'commit plan scans full dirty lists and path signatures for large repos' },
  { channel: 'git:commit', transport: 'ipc', profile: 'long-async', warnMs: 600_000, reason: 'git commit may execute repository hooks up to 10min' },
  { channel: 'git:push', transport: 'ipc', profile: 'long-async', warnMs: 120_000, reason: 'git push runs remote network transfers up to 120s timeout' },
  { channel: 'session-link:submit', transport: 'ipc', profile: 'long-async', reason: 'cross-session dispatch may initialize and prompt target session' },
  { channel: 'sessionLink.submit', transport: 'rpc', profile: 'long-async', reason: 'cross-session dispatch may initialize and prompt target session' },
  { channel: 'session-link:outline', transport: 'ipc', profile: 'long-async', reason: 'cross-session outline may async-load target transcript and compaction summary' },
  { channel: 'sessionLink.outline', transport: 'rpc', profile: 'long-async', reason: 'cross-session outline may async-load target transcript and compaction summary' },
  {
    channel: 'engine-cli:update',
    transport: 'ipc',
    profile: 'long-async',
    warnMs: 180_000,
    reason: 'serialized external npm package installation and verification takes minutes rather than the 2s interactive budget',
  },
  {
    channel: 'engine-cli:rollback',
    transport: 'ipc',
    profile: 'long-async',
    warnMs: 180_000,
    reason: 'serialized external npm package rollback and verification takes minutes rather than the 2s interactive budget',
  },
  { channel: 'session:export', transport: 'ipc', profile: 'bulk-transfer', warnMs: PERF_BUDGETS['ipc.long'].warnMs, reason: 'exports may serialize and write a large transcript' },
  { channel: 'session:export-logs', transport: 'ipc', profile: 'bulk-transfer', warnMs: PERF_BUDGETS['ipc.long'].warnMs, reason: 'log exports may serialize and write a large transcript' },
  { channel: 'remote:export-lan-cert', transport: 'ipc', profile: 'bulk-transfer', warnMs: PERF_BUDGETS['ipc.long'].warnMs, reason: 'certificate export may serialize a large payload' },
  { channel: 'session:messages-get', transport: 'ipc', profile: 'bulk-transfer', reason: 'explicit full-history hydration is a bulk transfer' },
  { channel: 'session:messages-tail', transport: 'ipc', profile: 'bulk-transfer', reason: 'explicit live-card recent-turn tail read is a bulk transfer' },
  { channel: 'session:message-transcript', transport: 'ipc', profile: 'bulk-transfer', reason: 'explicit transcript expansion is a bulk transfer' },
  { channel: 'session:message-tool-blobs', transport: 'ipc', profile: 'bulk-transfer', reason: 'explicit tool diff/text sidecar expansion is a bulk transfer' },
  { channel: 'session:message-body-get', transport: 'ipc', profile: 'bulk-transfer', reason: 'explicit single-message body sidecar expansion is a bulk transfer' },
  { channel: 'session:workflow-transcript', transport: 'ipc', profile: 'bulk-transfer', reason: 'explicit workflow transcript expansion is a bulk transfer' },
  { channel: 'fs:read', transport: 'ipc', profile: 'bulk-transfer', reason: 'explicit file reads may return a large file' },
  { channel: 'session:turn-file-diff', transport: 'ipc', profile: 'bulk-transfer', reason: 'per-turn read-only snapshot diff returns before/after file contents' },
  { channel: 'attachment:data-url', transport: 'ipc', profile: 'bulk-transfer', reason: 'inline image previews return base64 data URLs' },
  { channel: 'session.getMessages', transport: 'rpc', profile: 'bulk-transfer', reason: 'explicit remote history reads are bulk transfers' },
  { channel: 'session.getMessagesTail', transport: 'rpc', profile: 'bulk-transfer', reason: 'explicit remote history windows are bulk transfers' },
  { channel: 'session.workflowTranscript', transport: 'rpc', profile: 'bulk-transfer', reason: 'explicit remote workflow transcripts are bulk transfers' },
  { channel: 'session.messageBody', transport: 'rpc', profile: 'bulk-transfer', reason: 'explicit remote message bodies are bulk transfers' },
  { channel: 'race:handoff-to-host', transport: 'ipc', profile: 'long-async', reason: 'race handoff may cancel active host turn, wait quiescence, exit plan mode, and dispatch prompt' },
  { channel: 'race.handoffToHost', transport: 'rpc', profile: 'long-async', reason: 'race handoff may cancel active host turn, wait quiescence, exit plan mode, and dispatch prompt' },
  { channel: 'race:artifact', transport: 'ipc', profile: 'bulk-transfer', reason: 'explicit race artifact body read may exceed 512KB' },
  { channel: 'race.artifact', transport: 'rpc', profile: 'bulk-transfer', reason: 'explicit remote race artifact body read may exceed 512KB' },
  { channel: 'race.messageBody', transport: 'rpc', profile: 'bulk-transfer', reason: 'explicit remote race message bodies are bulk transfers' },
  { channel: 'session.exportData', transport: 'rpc', profile: 'bulk-transfer', reason: 'explicit remote exports are bulk transfers' },
  { channel: 'fs.read', transport: 'rpc', profile: 'bulk-transfer', reason: 'explicit remote file reads are bulk transfers' },
  { channel: 'session.turnFileDiff', transport: 'rpc', profile: 'bulk-transfer', reason: 'per-turn read-only snapshot diff returns before/after file contents' },
  { channel: 'prompts:list', transport: 'ipc', profile: 'bulk-transfer', reason: 'full saved prompts library may exceed 512KB' },
  { channel: 'prompts:import', transport: 'ipc', profile: 'bulk-transfer', reason: 'prompt import returns the full merged library' },
  { channel: 'prompts:import-file', transport: 'ipc', profile: 'bulk-transfer', reason: 'prompt file import returns the full merged library' },
  { channel: 'prompts:import-starters', transport: 'ipc', profile: 'bulk-transfer', reason: 'starter import returns the full merged library' },
  { channel: 'prompts:reorder-pinned', transport: 'ipc', profile: 'bulk-transfer', reason: 'reorder returns the full library snapshot' },
  { channel: 'prompts.list', transport: 'rpc', profile: 'bulk-transfer', reason: 'full saved prompts library may exceed 512KB' },
  { channel: 'prompts.save', transport: 'rpc', profile: 'bulk-transfer', reason: 'prompt save returns the updated library snapshot' },
  { channel: 'prompts.delete', transport: 'rpc', profile: 'bulk-transfer', reason: 'prompt delete returns the updated library snapshot' },
  { channel: 'prompts.togglePin', transport: 'rpc', profile: 'bulk-transfer', reason: 'pin toggle returns the updated library snapshot' },
  { channel: 'prompts.importStarters', transport: 'rpc', profile: 'bulk-transfer', reason: 'starter import returns the updated library snapshot' },
]);

export interface IpcBudget {
  budgetMs: number;
  reason: string;
}

export function ipcBudgetFor(channel: string): IpcBudget {
  const policy = channelPerfPolicyFor('ipc', channel);
  return { budgetMs: policy.warnMs, reason: policy.reason };
}

export function channelPerfPolicyFor(transport: ChannelTransport, channel: string): ChannelPerfPolicy {
  const override = CHANNEL_PERF_OVERRIDES.find(
    (entry) =>
      entry.transport === transport &&
      (entry.match === 'prefix' ? channel.startsWith(entry.channel) : channel === entry.channel),
  );
  const defaultBudget = transport === 'ipc' ? PERF_BUDGETS['ipc.default'] : PERF_BUDGETS['rpc.default'];
  if (!override) {
    return {
      warnMs: defaultBudget.warnMs,
      responseWarnBytes: CHANNEL_RESPONSE_WARN_BYTES,
      profile: 'default',
      reason: transport === 'ipc' ? 'default interactive IPC budget' : 'relay and multi-worktree RPC latency budget',
    };
  }
  const longBudget = transport === 'ipc' ? PERF_BUDGETS['ipc.long'] : PERF_BUDGETS['rpc.long'];
  return {
    warnMs: override.warnMs ?? (override.profile === 'long-async' ? longBudget.warnMs : defaultBudget.warnMs),
    responseWarnBytes: override.profile === 'bulk-transfer' ? Number.POSITIVE_INFINITY : CHANNEL_RESPONSE_WARN_BYTES,
    profile: override.profile,
    reason: override.reason,
  };
}

export interface PayloadSizeSample {
  readonly bytes: number;
  readonly nodes: number;
  readonly truncated: boolean;
}

export function samplePayloadBytes(
  value: unknown,
  maxDepth = CHANNEL_PAYLOAD_MAX_DEPTH,
  maxNodes = CHANNEL_PAYLOAD_MAX_NODES,
  rootSkipKeys?: ReadonlySet<string>,
  rootDepth = 0,
): PayloadSizeSample {
  let bytes = 0;
  let nodes = 0;
  let truncated = false;
  const seen = new WeakSet<object>();
  const visit = (current: unknown, depth: number): void => {
    if (nodes >= maxNodes) {
      truncated = true;
      return;
    }
    nodes += 1;
    if (depth > maxDepth) {
      truncated = true;
      return;
    }
    if (current === null || current === undefined) return;
    if (typeof current === 'string') {
      bytes += current.length * 2;
      return;
    }
    if (typeof current === 'number' || typeof current === 'boolean' || typeof current === 'bigint') {
      bytes += 8;
      return;
    }
    if (typeof current !== 'object') return;
    if (current instanceof Uint8Array || current instanceof ArrayBuffer) {
      bytes += current.byteLength;
      return;
    }
    if (ArrayBuffer.isView(current)) {
      bytes += current.byteLength;
      return;
    }
    if (seen.has(current)) {
      truncated = true;
      return;
    }
    seen.add(current);
    bytes += 32;
    if (Array.isArray(current)) {
      let index = 0;
      for (; index < current.length && nodes < maxNodes; index += 1) {
        visit(current[index], depth + 1);
      }
      if (index < current.length) truncated = true;
      return;
    }
    const proto = Object.getPrototypeOf(current) as object | null;
    if (proto !== Object.prototype && proto !== null) {
      bytes += 64;
      return;
    }
    for (const key in current) {
      if (nodes >= maxNodes) {
        truncated = true;
        break;
      }
      if (!Object.prototype.hasOwnProperty.call(current, key) || (depth === rootDepth && rootSkipKeys?.has(key))) continue;
      bytes += key.length * 2;
      visit((current as Record<string, unknown>)[key], depth + 1);
    }
  };
  visit(value, rootDepth);
  return { bytes, nodes, truncated };
}

export class PerfBudgetViolationError extends Error {
  override readonly name = 'PerfBudgetViolationError';

  constructor(
    readonly channel: string,
    readonly estimatedBytes: number,
    readonly limitBytes: number,
    readonly detail = 'payload bloat',
    readonly unit: 'bytes' | 'frames' = 'bytes',
  ) {
    super(`Performance budget exceeded on ${channel}: ${detail} (${estimatedBytes} > ${limitBytes} ${unit})`);
  }
}

interface PerfStrictEnv {
  CS_PERF_STRICT?: string;
  CS_PERF_PRODUCTION?: string;
  NODE_ENV?: string;
}

export function perfStrictEnabled(env?: PerfStrictEnv, packagedOverride?: boolean): boolean {
  const processLike = (globalThis as { process?: { env?: PerfStrictEnv; versions?: { electron?: string }; defaultApp?: boolean } }).process;
  const source = env ?? processLike?.env ?? {};
  const packaged = packagedOverride ?? Boolean(processLike?.versions?.electron && !processLike.defaultApp);
  return source.CS_PERF_STRICT === '1' && source.NODE_ENV !== 'production' && source.CS_PERF_PRODUCTION !== '1' && !packaged;
}

export function checkChannelPayload(
  transport: ChannelTransport,
  channel: string,
  value: unknown,
  env?: PerfStrictEnv,
  packagedOverride?: boolean,
): { sample: PayloadSizeSample; violation?: PerfBudgetViolationError } {
  const policy = channelPerfPolicyFor(transport, channel);
  if (policy.responseWarnBytes === Number.POSITIVE_INFINITY) {
    return { sample: { bytes: 0, nodes: 0, truncated: false } };
  }
  const sample = samplePayloadBytes(value);
  if (sample.bytes <= policy.responseWarnBytes) return { sample };
  const violation = new PerfBudgetViolationError(channel, sample.bytes, policy.responseWarnBytes);
  if (perfStrictEnabled(env, packagedOverride)) throw violation;
  return { sample, violation };
}
