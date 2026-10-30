/**
 * opencode v2 全局子代理配置（`OPENCODE_CONFIG_CONTENT`）构建器。
 *
 * **v2 canonical 形状**（`packages/schema/src/config.ts` 的 `agents`）：
 *   `{ agents: { [id]: { model, description, mode, system, permissions } } }`
 * 而 v1 的 `agent` / `prompt` / `tools` 只是迁移期兼容路径
 *（`packages/core/src/config/normalize.ts` + `v1/config/migrate.ts`）。继续写
 * v1 形状有两个实际风险：
 *   1. `tools` 在 v1 schema 里是**对象** `{tool:boolean}`，而本应用的角色表是
 *      `string[]`；解码失败会让**整条角色被丢弃**（`decodeMap` 逐条丢弃 + diagnostic），
 *      表现为「设置了工具白名单的自定义角色静默不存在」；
 *   2. v1 兼容是迁移期承诺，不是长期契约。
 *
 * 因此这里直接产出 canonical 形状：
 *   · `model` 用 `provider/model[#variant]` 短字符串（`ConfigModel.Selection` 接受）；
 *   · `prompt` → `system`；
 *   · `tools` → `permissions`：`deny *` 打底 + 逐个工具动作 `allow`
 *     （权限规则后匹配覆盖前匹配；引擎会把配置 permissions 追加在默认 permissions 之后）。
 *
 * **权限边界（重要，勿误改）**：
 *   · `question`/`skill` 被 `deny *` 收掉，与上游内置 `general`/`explore` 的角色口径一致；
 *   · `external_directory` 不在这里 allow —— App 在会话级追加了
 *     `{external_directory,*,ask}` + 额外根 allow（`OpencodeAdapter.extraDirRules`），
 *     子会话继承父会话权限，表现为「询问」而不是「拒绝」；
 *   · CodeMode 的 `execute` 会被 `deny *` 整体判为 disabled（`Tool.whollyDisabled`
 *     只看最后匹配的「action=`*`, resource=`*`, effect=deny」）。白名单里出现 MCP/插件工具（未知动作名）时，
 *     必须补 `execute allow`，否则这些工具在会话里根本不可达；代价是 CodeMode
 *     内可执行任意 JS（含 fetch）——这是「白名单包含 MCP 工具」的必要取舍。
 */

import type { SubagentRole } from '@shared/types';
import { BUILTIN_SUBAGENT_ROLES } from '@shared/subagentPresets';
import { log } from '../../log/logger';

export interface OpencodeSubagentConfig {
  content: string;
  key: string;
}

export interface OpencodePermissionRule {
  action: string;
  resource: string;
  effect: 'allow' | 'deny' | 'ask';
}

/** 工具名 → v2 permission action。大小写不敏感；未知名字**原样保留**（MCP/插件
 *  动作名保留大小写：`<sanitized server>_<sanitized tool>`，Linux/macOS 的
 *  wildcard 匹配大小写敏感）。 */
const TOOL_ACTION: Record<string, string> = {
  read: 'read',
  grep: 'grep',
  glob: 'glob',
  write: 'edit',
  edit: 'edit',
  patch: 'edit',
  bash: 'shell',
  shell: 'shell',
  task: 'subagent',
  subagent: 'subagent',
  webfetch: 'webfetch',
  websearch: 'websearch',
  question: 'question',
  skill: 'skill',
  // v2.1.0+ 的待办工具（opt-in `experimental.todo`）：动作名与工具名同名。
  // 不归 edit（`mapToolKind` 同理），否则白名单会把它当编辑工具放行/误判。
  todowrite: 'todowrite',
};

const KNOWN_ACTIONS = new Set(Object.values(TOOL_ACTION));

/** `provider/model[#variant]` —— 与 `ConfigModel.Selection` 的 Short 正则同源。 */
const MODEL_REF = /^[^/#]+\/[^#]+(?:#[^#]+)?$/u;

export function opencodeToolAction(tool: string): string {
  const trimmed = tool.trim();
  return TOOL_ACTION[trimmed.toLowerCase()] ?? trimmed;
}

/**
 * 工具白名单 → permission 规则。
 *
 * `deny *` 打底是必要的：引擎默认 permissions 是 wildcard allow，只加 allow
 * 不会收窄任何工具。空/缺省 = 继承父线程全部工具（返回 undefined，零注入）。
 */
export function opencodeToolPermissions(tools?: readonly string[]): OpencodePermissionRule[] | undefined {
  const actions = [...new Set((tools ?? []).map(opencodeToolAction).filter(Boolean))];
  if (!actions.length) return undefined;
  const rules: OpencodePermissionRule[] = [
    { action: '*', resource: '*', effect: 'deny' },
    ...actions.map((action): OpencodePermissionRule => ({ action, resource: '*', effect: 'allow' })),
  ];
  // 引擎默认权限在 `allow *` 之后追加了 `.env` 的 ask 规则；我们的 `allow read *`
  // 会成为最后匹配，把「读密钥先问」覆盖掉。按内置 `explore` 的同款顺序补回守卫。
  if (actions.includes('read')) {
    rules.push(
      { action: 'read', resource: '*.env', effect: 'ask' },
      { action: 'read', resource: '*.env.*', effect: 'ask' },
      { action: 'read', resource: '*.env.example', effect: 'allow' },
    );
  }
  // MCP/插件工具走 CodeMode（execute）。`deny *` 会把 execute 整体判为 disabled，
  // 白名单里的 MCP/插件动作因此不可达；仅对**命名空间形状**的未知动作放开 execute
  //（MCP 动作为 `<server>_<tool>`，插件工具常带 `.`/`:`）。单单词的未知名字更可能是
  // 拼写错误，不放开 CodeMode（避免一个笔误开启任意 JS），只留 warning。
  const unknown = actions.filter((action) => !KNOWN_ACTIONS.has(action));
  const codemode = unknown.filter((action) => /[_./:]/.test(action));
  const typos = unknown.filter((action) => !/[_./:]/.test(action));
  if (codemode.length) {
    rules.push({ action: 'execute', resource: '*', effect: 'allow' });
    log.debug('engine.opencode', 'subagent whitelist contains MCP/plugin actions; CodeMode enabled', {
      actions: codemode,
    });
  }
  if (typos.length) {
    log.warn('engine.opencode', 'unrecognized subagent tool name (likely typo); not enabling CodeMode', {
      actions: typos,
    });
  }
  return rules;
}

// --------------------------------------------------- B 案：读回 + 合并（§2.2）

export interface OpencodeExperimentalDecision {
  todo: 'on' | 'off' | 'unset';
  experimental?: Record<string, unknown>;
  /** 响应不是 Entry[] / 解析失败 —— 调用方不得据此重启 */
  invalid?: boolean;
}

export interface OpencodeContentMerge {
  content?: string;
  /** 父环境 content 不是合法 JSON：调用方保留父值、不注入、只记日志 */
  error?: 'parent-invalid';
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Entry 里的 `experimental`；兼容上游 `info.experimental` 与已在读取层投射的 `experimental`。 */
function entryExperimental(entry: Record<string, unknown>): { present: boolean; value?: unknown } {
  if (entry.experimental !== undefined) return { present: true, value: entry.experimental };
  const info = entry.info;
  if (isPlainObject(info) && info.experimental !== undefined) {
    return { present: true, value: info.experimental };
  }
  return { present: false };
}

/**
 * `GET /api/config` 的 `Config.Entry[]` → todo 判定（§2.2.2 判定表）。
 *
 * 低→高 **last-wins**：只看最后一条 `type === 'document'` 且定义了 `experimental`
 * 的 Entry。只有 `todo` 缺键（或整块 `experimental` 缺键）才回落 unset。
 *
 * 非数组 / 空数组 / 没有一条可识别 Entry / `experimental` 不是对象 → `invalid:true`：
 * 启动竞态下调用方**不得**把「没读到」当「用户没设置」而误开 todo。
 *
 * @param entries 原始 `Config.Entry[]` 或读取层投射后的 `{type,path?,experimental?}[]`
 */
export function decideOpencodeExperimental(entries: unknown): OpencodeExperimentalDecision {
  if (!Array.isArray(entries) || entries.length === 0) return { todo: 'unset', invalid: true };
  let recognized = 0;
  let effective: Record<string, unknown> | undefined;
  for (const raw of entries) {
    if (!isPlainObject(raw) || typeof raw.type !== 'string') continue;
    recognized++;
    if (raw.type !== 'document') continue;
    const ex = entryExperimental(raw);
    if (!ex.present) continue;
    // 形状违约（例如 experimental 是字符串）：不猜、不注入，保持未决。
    if (!isPlainObject(ex.value)) return { todo: 'unset', invalid: true };
    effective = ex.value;
  }
  if (recognized === 0) return { todo: 'unset', invalid: true };
  if (!effective) return { todo: 'unset' };
  if (effective.todo === false) return { todo: 'off', experimental: effective };
  if (effective.todo === true) return { todo: 'on', experimental: effective };
  return { todo: 'unset', experimental: effective };
}

/** 空串/纯空白 = 无值；非对象 JSON 与解析失败一律 'invalid'。 */
function parseContentObject(text: string | undefined): Record<string, unknown> | 'invalid' | undefined {
  if (text === undefined) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isPlainObject(parsed) ? parsed : 'invalid';
  } catch {
    return 'invalid';
  }
}

/**
 * B 案的 `OPENCODE_CONFIG_CONTENT` 合并（§2.2.3）。
 *
 * 与初稿 A 的关键差别：**不整份覆盖**父环境 content。
 *   · 顶层 `{...parent, ...base}` —— 父键全部保留，本端同名键优先；
 *   · `agents` 逐角色合并（本端角色覆盖同名，父环境其它角色保留）；
 *   · `experimental` 只在判定为 unset 时由 `experimental` 参数叠加：
 *     `{...parent.experimental, ...base.experimental, ...experimental}`；显式
 *     false/true 时调用方不传，父/用户值原样保留；
 *   · 父环境不是合法 JSON 对象 → `error:'parent-invalid'`，调用方必须保留父值
 *     （绝不拿本端 content 覆盖未知父值）；
 *   · 无父、无 base、无 experimental → `undefined`，env 不写该键。
 */
export function mergeOpencodeContent(
  parentText: string | undefined,
  baseContent: string | undefined,
  experimental?: Record<string, unknown>,
): OpencodeContentMerge {
  const parent = parseContentObject(parentText);
  if (parent === 'invalid') return { error: 'parent-invalid' };
  const base = parseContentObject(baseContent);
  // 本端 content 由 `buildOpencodeSubagentConfig` 生成，理应合法；万一非法按
  // 「无本端」处理 —— 绝不把非法 JSON 注入 serve，父值仍原样保留。
  const baseObj = base === 'invalid' ? undefined : base;
  if (!parent && !baseObj && !experimental) return {};

  const merged: Record<string, unknown> = { ...(parent ?? {}), ...(baseObj ?? {}) };
  const parentAgents = isPlainObject(parent?.agents) ? parent.agents : undefined;
  const baseAgents = isPlainObject(baseObj?.agents) ? baseObj.agents : undefined;
  if (parentAgents && baseAgents) merged.agents = { ...parentAgents, ...baseAgents };
  if (experimental) {
    const parentExp = isPlainObject(parent?.experimental) ? parent.experimental : undefined;
    const baseExp = isPlainObject(baseObj?.experimental) ? baseObj.experimental : undefined;
    merged.experimental = { ...(parentExp ?? {}), ...(baseExp ?? {}), ...experimental };
  }
  return { content: JSON.stringify(merged) };
}

/**
 * 角色表 → `OPENCODE_CONFIG_CONTENT`。空表返回 undefined（零注入）。
 *
 * 内置角色（general/explore）只投影模型覆盖，不覆盖引擎自带 description/mode/system
 * ——与迁移前行为逐字一致；自定义角色投影完整定义。
 */
export function buildOpencodeSubagentConfig(roles: readonly SubagentRole[]): OpencodeSubagentConfig | undefined {
  if (!roles.length) return undefined;
  const agents: Record<string, Record<string, unknown>> = {};
  for (const role of roles) {
    const isBuiltin = (BUILTIN_SUBAGENT_ROLES.opencode ?? []).some((b) => b.slug === role.slug);
    const key = isBuiltin ? role.slug : `cs-${role.slug}`;
    const agent: Record<string, unknown> = {};
    if (role.model && role.model !== 'inherit') {
      const model = role.model.trim();
      // 非法短字符串会让 `decodeMap` 丢弃**整条角色**（v1 迁移只丢 model、保留角色）。
      // 这里主动省略非法 model，保留角色定义，并留痕。
      if (MODEL_REF.test(model)) {
        agent.model = model;
      } else {
        log.warn('engine.opencode', 'invalid subagent model omitted (role kept)', {
          slug: role.slug,
          model: role.model,
        });
      }
    }
    if (!isBuiltin) {
      agent.description = role.description;
      agent.mode = 'subagent';
      if (role.prompt) agent.system = role.prompt;
      const permissions = opencodeToolPermissions(role.tools);
      if (permissions) agent.permissions = permissions;
    }
    agents[key] = agent;
  }
  const content = JSON.stringify({ agents });
  return { content, key: content };
}
