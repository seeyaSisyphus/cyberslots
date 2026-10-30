/**
 * opencode v2 子代理配置构建器（canonical `agents` 形状）单测。
 *
 * 锁五件事：
 *   1. 写 `agents`（不是 v1 `agent`）、`system`（不是 `prompt`）；
 *   2. `tools` 白名单投影成 `permissions`（deny * 打底 + 动作 allow），
 *      且工具名大小写/别名归一（Read→read、Write→edit、Bash→shell、Task→subagent）；
 *   3. 读白名单必须保留 `.env` 询问守卫（否则 `allow read *` 会覆盖引擎默认 ask）；
 *   4. MCP/插件动作（未知名字）保留大小写，并补 `execute allow` 让 CodeMode 可达；
 *   5. 非法 model 省略但保留角色（否则引擎 decodeMap 会整条丢弃）。
 */

import { describe, expect, it } from 'vitest';

import type { SubagentRole } from '@shared/types';
import { buildOpencodeSubagentConfig, decideOpencodeExperimental, mergeOpencodeContent, opencodeToolAction, opencodeToolPermissions } from './subagentConfig';

const role = (patch: Partial<SubagentRole>): SubagentRole => ({
  slug: 'reviewer',
  displayName: 'Reviewer',
  description: '审查代码',
  prompt: '只读审查',
  model: 'p/m',
  ...patch,
});

const parse = (cfg: { content: string } | undefined): Record<string, unknown> =>
  JSON.parse(cfg!.content) as Record<string, unknown>;

const ENV_GUARDS = [
  { action: 'read', resource: '*.env', effect: 'ask' },
  { action: 'read', resource: '*.env.*', effect: 'ask' },
  { action: 'read', resource: '*.env.example', effect: 'allow' },
];

describe('opencode subagentConfig（canonical agents）', () => {
  it('空表 → 零注入', () => {
    expect(buildOpencodeSubagentConfig([])).toBeUndefined();
  });

  it('★ 自定义角色写 agents/system/permissions（不再写 agent/prompt/tools）', () => {
    const cfg = buildOpencodeSubagentConfig([role({ tools: ['Read', 'Grep', 'Glob'] })]);
    const agents = parse(cfg).agents as Record<string, Record<string, unknown>>;
    const item = agents['cs-reviewer']!;
    expect(item.model).toBe('p/m');
    expect(item.description).toBe('审查代码');
    expect(item.mode).toBe('subagent');
    expect(item.system).toBe('只读审查');
    expect(item).not.toHaveProperty('prompt');
    expect(item).not.toHaveProperty('tools');
    expect(item.permissions).toEqual([
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'read', resource: '*', effect: 'allow' },
      { action: 'grep', resource: '*', effect: 'allow' },
      { action: 'glob', resource: '*', effect: 'allow' },
      ...ENV_GUARDS,
    ]);
  });

  it('★ 工具名归一：Write→edit、Bash→shell、Task→subagent；未知名字保留大小写', () => {
    expect(opencodeToolAction('Read')).toBe('read');
    expect(opencodeToolAction('WRITE')).toBe('edit');
    expect(opencodeToolAction('Bash')).toBe('shell');
    expect(opencodeToolAction('Task')).toBe('subagent');
    // v2.1.0+ 待办工具：动作名与工具名同名，**不**归 edit。
    expect(opencodeToolAction('todowrite')).toBe('todowrite');
    expect(opencodeToolAction('TodoWrite')).toBe('todowrite');
    // MCP 动作名 `<server>_<tool>` 保留大小写（Linux/macOS wildcard 大小写敏感）。
    expect(opencodeToolAction('GitHub_search')).toBe('GitHub_search');
    expect(opencodeToolPermissions(['Read', 'Read'])).toEqual([
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'read', resource: '*', effect: 'allow' },
      ...ENV_GUARDS,
    ]);
    expect(opencodeToolPermissions([])).toBeUndefined();
  });

  it('★ 读白名单的 .env 守卫必须排在 allow read 之后（后匹配覆盖）', () => {
    const rules = opencodeToolPermissions(['Read'])!;
    const allowRead = rules.findIndex((r) => r.action === 'read' && r.resource === '*');
    const envAsk = rules.findIndex((r) => r.action === 'read' && r.resource === '*.env');
    expect(allowRead).toBeGreaterThanOrEqual(0);
    expect(envAsk).toBeGreaterThan(allowRead);
  });

  it('★ MCP/插件未知动作 → 补 execute allow（CodeMode 可达），内置工具白名单不放开', () => {
    const mcp = opencodeToolPermissions(['Read', 'GitHub_search'])!;
    expect(mcp).toContainEqual({ action: 'GitHub_search', resource: '*', effect: 'allow' });
    expect(mcp).toContainEqual({ action: 'execute', resource: '*', effect: 'allow' });
    // 只列内置工具：execute 保持 deny（只读角色不能跑 CodeMode）。
    const builtin = opencodeToolPermissions(['Read', 'Grep'])!;
    expect(builtin).not.toContainEqual(expect.objectContaining({ action: 'execute' }));
    // 单单词未知名（疑似拼写错误）不放开 execute，避免一个笔误开启任意 JS。
    const typo = opencodeToolPermissions(['Read', 'reed'])!;
    expect(typo).not.toContainEqual(expect.objectContaining({ action: 'execute' }));
  });

  it('★ 内置角色只覆盖 model，不覆盖 description/mode/system/tools', () => {
    const cfg = buildOpencodeSubagentConfig([
      { slug: 'general', displayName: 'general', description: 'x', prompt: 'y', model: 'p/m', tools: ['Read'] },
    ]);
    const agents = parse(cfg).agents as Record<string, Record<string, unknown>>;
    expect(agents.general).toEqual({ model: 'p/m' });
  });

  it('model=inherit 不落配置（跟随引擎默认）', () => {
    const cfg = buildOpencodeSubagentConfig([role({ model: 'inherit', tools: [] })]);
    const agents = parse(cfg).agents as Record<string, Record<string, unknown>>;
    expect(agents['cs-reviewer']).not.toHaveProperty('model');
    expect(agents['cs-reviewer']).not.toHaveProperty('permissions');
  });

  it('★ 非法 model 省略但保留整条角色（防 decodeMap 整条丢弃）', () => {
    const cfg = buildOpencodeSubagentConfig([role({ model: 'no-slash' })]);
    const agents = parse(cfg).agents as Record<string, Record<string, unknown>>;
    expect(agents['cs-reviewer']).toBeDefined();
    expect(agents['cs-reviewer']).not.toHaveProperty('model');
    expect(agents['cs-reviewer']!.system).toBe('只读审查');
  });

  it('空 prompt / 无 tools 时省略对应字段', () => {
    const cfg = buildOpencodeSubagentConfig([role({ prompt: '', tools: undefined })]);
    const agents = parse(cfg).agents as Record<string, Record<string, unknown>>;
    expect(agents['cs-reviewer']).not.toHaveProperty('system');
    expect(agents['cs-reviewer']).not.toHaveProperty('permissions');
  });
});

/**
 * B 案（§2.2.2/§2.2.3）：`/api/config` 判定 + 父 env content 合并。
 *
 * 语义边界：false/true 只判定不注入；unset 才把 effective 的**其它 experimental
 * 键**保留下来并叠 `todo:true`；父环境不是合法 JSON 对象时调用方必须保留父值。
 */
describe('opencode todo 配置判定（B 案）', () => {
  it('★ false / true / unset 三态，effective 其它键原样保留', () => {
    expect(
      decideOpencodeExperimental([
        {
          type: 'document',
          path: '/proj/opencode.json',
          info: { experimental: { todo: false, background_compaction: true } },
        },
      ]),
    ).toEqual({ todo: 'off', experimental: { todo: false, background_compaction: true } });

    expect(
      decideOpencodeExperimental([{ type: 'document', info: { experimental: { todo: true } } }]).todo,
    ).toBe('on');

    const unset = decideOpencodeExperimental([
      { type: 'document', info: { experimental: { background_compaction: true } } },
    ]);
    expect(unset).toEqual({ todo: 'unset', experimental: { background_compaction: true } });

    // 没有 document 定义 experimental → unset 且无 effective（只叠 todo）。
    expect(
      decideOpencodeExperimental([
        { type: 'directory', path: '/proj' },
        { type: 'document', path: '/proj/opencode.json', info: {} },
      ]),
    ).toEqual({ todo: 'unset' });
  });

  it('★ last-wins：只认最后一条定义了 experimental 的 document', () => {
    expect(
      decideOpencodeExperimental([
        { type: 'document', info: { experimental: { todo: false } } },
        { type: 'document', info: { experimental: { background_compaction: false } } },
      ]),
    ).toEqual({ todo: 'unset', experimental: { background_compaction: false } });
  });

  it('★ 非数组 / 空数组 / 无可识别 Entry / experimental 非对象 → invalid（不得误开）', () => {
    expect(decideOpencodeExperimental(undefined)).toEqual({ todo: 'unset', invalid: true });
    expect(decideOpencodeExperimental({ data: [] })).toEqual({ todo: 'unset', invalid: true });
    expect(decideOpencodeExperimental([])).toEqual({ todo: 'unset', invalid: true });
    expect(decideOpencodeExperimental(['junk', 42])).toEqual({ todo: 'unset', invalid: true });
    expect(decideOpencodeExperimental([{ type: 'document', info: { experimental: 'nope' } }])).toEqual({
      todo: 'unset',
      invalid: true,
    });
  });

  it('★ 已投射的 {type,path?,experimental?} 形状同样可判定（安全边界读取器）', () => {
    expect(
      decideOpencodeExperimental([{ type: 'document', path: '/proj', experimental: { todo: true } }]).todo,
    ).toBe('on');
    expect(decideOpencodeExperimental([{ type: 'document', path: '/proj' }])).toEqual({ todo: 'unset' });
  });
});

describe('opencode content 合并（父 env + 角色 + experimental）', () => {
  const base = buildOpencodeSubagentConfig([
    role({ model: 'p/m', prompt: '只读审查', tools: ['Read'] }),
  ])!;
  interface MergedContent {
    model?: string;
    agents: Record<string, { model?: string }>;
    experimental?: Record<string, unknown>;
  }
  const parseMerged = (content: string | undefined): MergedContent =>
    JSON.parse(content!) as MergedContent;

  it('★ 无父 / 无 base / 无 experimental → undefined（env 不写键）', () => {
    expect(mergeOpencodeContent(undefined, undefined, undefined)).toEqual({});
    expect(mergeOpencodeContent('', '   ', undefined)).toEqual({});
  });

  it('★ 父 env 顶层键保留；agents 逐角色合并；experimental 按 parent→base→注入 叠加', () => {
    const parent = JSON.stringify({
      model: 'parent/model',
      experimental: { background_compaction: true, media_blob: true },
      agents: { keep: { model: 'keep/m' } },
    });
    const merged = mergeOpencodeContent(parent, base.content, { todo: true });
    expect(merged.error).toBeUndefined();
    const out = parseMerged(merged.content);
    expect(out.model).toBe('parent/model');
    expect(out.agents.keep).toEqual({ model: 'keep/m' });
    expect(out.agents['cs-reviewer']).toBeTruthy();
    expect(out.experimental).toEqual({
      background_compaction: true,
      media_blob: true,
      todo: true,
    });
  });

  it('★ 显式 false/true 不传 experimental：父/用户值原样保留', () => {
    const parent = JSON.stringify({ experimental: { todo: false, media_blob: true } });
    const out = parseMerged(mergeOpencodeContent(parent, base.content, undefined).content);
    expect(out.experimental).toEqual({ todo: false, media_blob: true });
    expect(out.agents['cs-reviewer']?.model).toBe('p/m');
  });

  it('★ 父 env 不是 JSON 对象 → error:parent-invalid（调用方保留父值、不注入）', () => {
    expect(mergeOpencodeContent('not-json{', base.content, { todo: true })).toEqual({
      error: 'parent-invalid',
    });
    expect(mergeOpencodeContent('null', undefined, undefined)).toEqual({ error: 'parent-invalid' });
    expect(mergeOpencodeContent('[1,2]', undefined, undefined)).toEqual({ error: 'parent-invalid' });
  });

  it('★ 本端同名角色覆盖父角色，父环境其它角色保留', () => {
    const parent = JSON.stringify({
      agents: { 'cs-reviewer': { model: 'old/m' }, keep: { model: 'keep/m' } },
    });
    const out = parseMerged(mergeOpencodeContent(parent, base.content, undefined).content);
    expect(out.agents['cs-reviewer']?.model).toBe('p/m');
    expect(out.agents.keep).toEqual({ model: 'keep/m' });
  });

  it('★ 空角色 + todo 启用（experimental-only）仍产出 content，但不含 agents', () => {
    const merged = mergeOpencodeContent(undefined, undefined, { todo: true });
    expect(JSON.parse(merged.content!)).toEqual({ experimental: { todo: true } });
    expect(merged.content).not.toContain('agents');
  });
});
