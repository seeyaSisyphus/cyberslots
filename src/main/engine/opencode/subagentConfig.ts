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
