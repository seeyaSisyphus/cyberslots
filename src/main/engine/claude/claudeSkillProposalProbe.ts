/**
 * claudeSkillProposalProbe — 设置页「技能提案（ProposeSkills）」开关的能力探针。
 *
 * 只回答一个问题：**当前 CLI 入口/版本是否支持 `propose_skills`**。
 * 做法：spawn 一次极短的 stream-json 会话，喂一条 "ok"，捕获首个 `system/init`
 * 帧后立刻杀掉进程，检查 `init.tools` 是否含 `propose_skills`。
 *
 * 隔离（用户只是点「检测支持」时，不能把用户设置页变成一次真实工作会话）：
 *  - `--no-session-persistence`：不写 ~/.claude/projects；
 *  - `--strict-mcp-config`：不加载用户/项目 MCP；
 *  - `--setting-sources user` + `--settings <temp>`：保留用户认证/设置，但用临时
 *    settings 强制 env 并 `disableAllHooks: true`；
 *  - 临时 cwd：不加载项目 `.claude`。
 *
 * 强制 env（不受用户 settings.json 的空值/关闭值影响）：`--settings` 优先级高于
 * 用户 settings env；进程 env 也同步写 1/local。缓存按入口+模型 5 分钟；force 跳过。
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ClaudeSkillProposalsProbeResult } from '@shared/ipc';
import { stripModelVariantSuffix } from '@shared/modelName';

import { awaitEngineTreeExit, killEngineTree } from '../killTree';
import { parseClaudeUnknownLine } from './dialect/wireParse';
import {
  claudeSpawnEnv,
  isSkillProposalEnvOn,
  pickRemoteEnvironmentType,
  pickSkillProposalEnv,
  readClaudeSettingsEnv,
  resolveClaudeCli,
  resolveClaudeCustomModelId,
  REMOTE_ENV_TYPE_ENV,
  SKILL_PROPOSALS_ENV,
} from './resolveClaude';

const CACHE_TTL_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 15_000;

const cache = new Map<string, { at: number; result: ClaudeSkillProposalsProbeResult }>();
const inFlight = new Map<string, Promise<ClaudeSkillProposalsProbeResult>>();

/** 用户环境的显式状态（与 spawn 透传共用同一套 pick/truthy 谓词）。
 *  settings 与 process 分开看：只有 settings.json 显式空 remote 才 `remote-empty`
 *  （settings 优先级最高、应用无法覆盖）；process 空值可由应用开关补 local。 */
export function readSkillProposalEnvState(
  settingsEnv: Record<string, string | undefined>,
  processEnv: Record<string, string | undefined>,
): ClaudeSkillProposalsProbeResult['envState'] {
  const settingsSwitch: unknown = pickSkillProposalEnv(settingsEnv);
  const processSwitch: unknown = pickSkillProposalEnv(processEnv);
  const settingsRemote: unknown = pickRemoteEnvironmentType(settingsEnv);
  const processRemote: unknown = pickRemoteEnvironmentType(processEnv);
  const settingsRemoteEmpty = typeof settingsRemote === 'string' && !settingsRemote.trim();
  const effectiveSwitch = settingsSwitch ?? processSwitch;
  const effectiveRemote = settingsRemote ?? processRemote;
  if (effectiveSwitch !== undefined && !isSkillProposalEnvOn(effectiveSwitch)) return 'off';
  if (settingsRemoteEmpty) return 'remote-empty';
  if (effectiveSwitch === undefined) return 'unset';
  if (typeof effectiveRemote !== 'string' || !effectiveRemote.trim()) return 'incomplete';
  return 'on';
}

/** 从一帧 stream-json 中判定支持性：非 init 帧返回 null；init 帧 tools 缺失/不可解析也返回 null。 */
export function skillProposalSupportedFromInit(frame: unknown): boolean | null {
  if (!frame || typeof frame !== 'object') return null;
  const f = frame as Record<string, unknown>;
  if (f.type !== 'system' || f.subtype !== 'init') return null;
  if (!Array.isArray(f.tools)) return null;
  const names = f.tools
    .map((tool) =>
      typeof tool === 'string'
        ? tool
        : tool && typeof tool === 'object'
          ? (tool as { name?: unknown }).name
          : undefined,
    )
    .filter((name): name is string => typeof name === 'string' && !!name.trim());
  if (names.length === 0) return null;
  return names.some((name) => name.toLowerCase().replace(/_/g, '') === 'proposeskills');
}

/** 探针参数（纯函数，便于单测锁定隔离 flags）。 */
export function buildSkillProposalProbeArgs(modelId?: string, settingsFile?: string): string[] {
  const raw = modelId?.trim();
  const base = raw ? stripModelVariantSuffix(raw) : '';
  const model = !base || base === 'default'
    ? ''
    : base === 'custom'
      ? (resolveClaudeCustomModelId() ?? '')
      : base;
  return [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--strict-mcp-config',
    '--setting-sources',
    'user',
    ...(settingsFile ? ['--settings', settingsFile] : []),
    ...(model ? ['--model', model] : []),
  ];
}

/** 探针 env（纯函数）：强制 1/local，并剥掉继承标记；其余 env 原样保留。 */
export function buildSkillProposalProbeEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    [SKILL_PROPOSALS_ENV]: '1',
    [REMOTE_ENV_TYPE_ENV]: 'local',
  };
  for (const key of Object.keys(env)) {
    const lower = key.toLowerCase();
    if (lower === 'claudecode' || lower === 'claude_code_child_session') delete env[key];
  }
  return env;
}

async function runProbe(
  explicitEntry?: string,
  modelId?: string,
): Promise<ClaudeSkillProposalsProbeResult> {
  const envState = readSkillProposalEnvState(readClaudeSettingsEnv(), process.env);
  let tmpDir = '';
  try {
    tmpDir = mkdtempSync(join(tmpdir(), 'cs-claude-skill-probe-'));
    const settingsFile = join(tmpDir, 'settings.json');
    writeFileSync(
      settingsFile,
      JSON.stringify({
        env: { [SKILL_PROPOSALS_ENV]: '1', [REMOTE_ENV_TYPE_ENV]: 'local' },
        disableAllHooks: true,
      }),
      'utf8',
    );
    const args = buildSkillProposalProbeArgs(modelId, settingsFile);
    const spec = resolveClaudeCli(args, explicitEntry);
    const env = buildSkillProposalProbeEnv(claudeSpawnEnv(spec));
    const cleanup = (): void => {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    };

    return await new Promise<ClaudeSkillProposalsProbeResult>((resolve) => {
      const child = spawn(spec.command, spec.args, {
        cwd: tmpDir,
        shell: spec.shell ?? false,
        windowsHide: true,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
      let buf = '';
      let stderr = '';
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (result: Omit<ClaudeSkillProposalsProbeResult, 'envState'>): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        try {
          child.stdin?.end();
        } catch {
          /* ignore */
        }
        killEngineTree(child, { group: process.platform !== 'win32' });
        void awaitEngineTreeExit(child, 4_000).finally(() => {
          cleanup();
          resolve({ ...result, envState });
        });
      };

      timer = setTimeout(() => finish({ supported: null, error: 'probe timeout' }), PROBE_TIMEOUT_MS);
      timer.unref?.();

      child.stdin?.on('error', () => {
        /* CLI 快速退出时 EPIPE；由 close/error 统一收尾 */
      });
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            const frame = parseClaudeUnknownLine(line);
            const supported = skillProposalSupportedFromInit(frame);
            if (supported !== null) finish({ supported });
          } catch {
            /* banner / non-json */
          }
        }
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        stderr += chunk;
        if (stderr.length > 4_000) stderr = stderr.slice(-4_000);
      });
      child.on('error', (err) => finish({ supported: null, error: err.message }));
      child.on('close', (code) => {
        if (settled) return;
        const detail = stderr.trim() ? `: ${stderr.trim().slice(0, 200)}` : '';
        finish({ supported: null, error: `probe exited (${code ?? 'null'})${detail}` });
      });

      try {
        child.stdin?.write(
          JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'ok' }] } }) + '\n',
        );
      } catch {
        /* ignore */
      }
    });
  } catch (err) {
    if (tmpDir) {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    return { supported: null, envState, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 带缓存的探针入口；force = 设置页「重新检测」。 */
export async function probeClaudeSkillProposals(
  explicitEntry?: string,
  force = false,
  modelId?: string,
): Promise<ClaudeSkillProposalsProbeResult> {
  const key = `${explicitEntry?.trim() ?? ''}\u0000${modelId?.trim() ?? ''}`;
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < CACHE_TTL_MS) {
    // envState 不能缓存：用户可能刚改过 settings.json / 进程 env。
    return { ...hit.result, envState: readSkillProposalEnvState(readClaudeSettingsEnv(), process.env) };
  }
  if (!force) {
    const pending = inFlight.get(key);
    if (pending) return pending;
  }
  const run = runProbe(explicitEntry, modelId)
    .then((result) => {
      cache.set(key, { at: Date.now(), result });
      return result;
    })
    .finally(() => {
      if (inFlight.get(key) === run) inFlight.delete(key);
    });
  inFlight.set(key, run);
  return run;
}
