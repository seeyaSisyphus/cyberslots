/**
 * 子代理参数化装配纯辅助函数（无 electron 依赖）。
 */

import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { subagentCapability } from '@shared/subagentCapabilities';
import { BUILTIN_SUBAGENT_ROLES, mergedSubagentRoles } from '@shared/subagentPresets';
import type { AppSettings, ResolvedSubagentDef, SessionMeta } from '@shared/types';
import { registryAcpServers, tomlScalar } from '../../extension/mcpProjection';
import { log } from '../../log/logger';
import { buildOpencodeSubagentConfig } from '../opencode/subagentConfig';
import { cwdBoundResumeBlocked } from '../sessionCwdBinding';

export { registryAcpServers };

export function defaultCwdResumeBlocked(meta: SessionMeta, resumeId?: string): boolean {
  return cwdBoundResumeBlocked(meta, resumeId);
}

/** 全局角色表 ⊕ 会话覆盖 ⊖ 最终下发 defs（model='inherit' 折叠为 undefined）。 */
export function resolveSubagentDefsForMeta(
  meta: Pick<SessionMeta, 'engine' | 'subagentOverrides'>,
  settings: AppSettings,
): ResolvedSubagentDef[] {
  const engine = meta.engine;
  const roles = mergedSubagentRoles(engine, settings.subagentRoles?.[engine]);
  const overrides = subagentCapability(engine)?.scope === 'global' ? {} : (meta.subagentOverrides?.[engine] ?? {});
  const builtins = BUILTIN_SUBAGENT_ROLES[engine] ?? [];
  return roles.flatMap((role) => {
    const model = overrides[role.slug] ?? role.model;
    const effective = model && model !== 'inherit' ? model : undefined;
    if (builtins.some((b) => b.slug === role.slug) && !effective && !role.prompt) return [];
    return [
      {
        slug: role.slug,
        description: role.description,
        prompt: role.prompt,
        ...(role.tools?.length ? { tools: role.tools } : {}),
        ...(effective ? { model: effective } : {}),
      },
    ];
  });
}

/** KAP 次级模型（子代理全局覆盖）配置载荷。 */
export function buildKimiSecondaryModelConfig(
  settings: AppSettings,
): { key: string; payload: Record<string, unknown> } | undefined {
  const cfg = settings.kimiSubagentModel;
  if (!cfg || !cfg.model || cfg.model === 'inherit') return undefined;
  const key = JSON.stringify(cfg);
  const payload: Record<string, unknown> = { default_model: cfg.model, force: cfg.force === true };
  return { key, payload };
}

/** opencode 全局角色表 OPENCODE_CONFIG_CONTENT。 */
export function buildOpencodeGlobalSubagentConfig(
  settings: AppSettings,
): { content: string; key: string } | undefined {
  return buildOpencodeSubagentConfig(settings.subagentRoles?.opencode ?? []);
}

export function codexSubagentOverrideArgsForDir(defs: ResolvedSubagentDef[], userDataDir: string): string[] {
  const args: string[] = [];
  if (!defs.length) return args;
  const dir = join(userDataDir, 'codex-agents');
  mkdirSync(dir, { recursive: true });
  for (const def of defs) {
    const isBuiltin = (BUILTIN_SUBAGENT_ROLES.codex ?? []).some((b) => b.slug === def.slug);
    const slug = isBuiltin ? def.slug : 'cs-' + def.slug;
    const lines = [
      'name = ' + tomlScalar(slug),
      'description = ' + tomlScalar(def.description || def.slug),
    ];
    if (def.model && def.model !== 'inherit') lines.push('model = ' + tomlScalar(def.model));
    if (def.prompt) lines.push('developer_instructions = ' + tomlScalar(def.prompt));
    const key = createHash('sha1').update(lines.join('\n')).digest('hex').slice(0, 12);
    const file = join(dir, slug + '-' + key + '.toml');
    writeFileSync(file, lines.join('\n'), 'utf8');
    args.push('-c', 'agents.' + slug + '.config_file=' + tomlScalar(file));
  }
  return args;
}

function ompSubagentConfigFileFor(defs: ResolvedSubagentDef[], userDataDir: string): string | undefined {
  const overrides: Record<string, string> = {};
  for (const def of defs) {
    if (def.model && def.model !== 'inherit') overrides[def.slug] = def.model;
  }
  if (!Object.keys(overrides).length) return undefined;
  const content = JSON.stringify({ task: { agentModelOverrides: overrides } }, null, 2);
  const key = createHash('sha1').update(content).digest('hex').slice(0, 12);
  const dir = join(userDataDir, 'omp-agents');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, key + '.json');
  writeFileSync(file, content, 'utf8');
  return file;
}

export function ompConfigFilesFor(userDataDir: string, defs: ResolvedSubagentDef[], goalOverlayYaml: string): string[] {
  const dir = join(userDataDir, 'omp');
  mkdirSync(dir, { recursive: true });
  const goalFile = join(dir, 'goal-continuation.yml');
  const tmp = `${goalFile}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, goalOverlayYaml, 'utf8');
    renameSync(tmp, goalFile);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* best-effort cleanup */
    }
    log.warn('session', 'omp goal overlay materialize failed', { file: goalFile }, err);
    return [];
  }
  const files = [goalFile];
  const subagent = ompSubagentConfigFileFor(defs, userDataDir);
  if (subagent) files.push(subagent);
  return files;
}
