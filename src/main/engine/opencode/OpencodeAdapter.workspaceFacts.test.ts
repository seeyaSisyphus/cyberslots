/**
 * OpencodeAdapter · 工作区事实（P4 适配器收口 / 契约 202 parity）—— O1-O3。
 *
 * 为什么这层必须有测试：技能「全文展开」的文案此前在 `command()` 的**客户端兜底**里
 * 内联了第二份（与发送侧折叠同一句话）。契约 202 要求公共件提取收口 —— 两处一旦分叉，
 * 原生通道与事实通道给出的技能正文就会不同，而且分叉不会以任何报错暴露。故本文件把
 * 适配器兜底的**出站 body** 与 `slashService.buildSkillExpansionText` 做逐字比对：
 *  - O1 服务端清单缺项 + `isSkill` → prompt body 逐字等于共享 builder（含 dirname 子句）；
 *  - O2 服务端清单命中 → 仍走原生 `POST /command`，body 不含展开文本 / 事实；
 *  - O3 普通 prompt → 文本与旧行为逐字一致（不注入事实、不做客户端展开）。
 *
 * 不经真实 server：stub fetch 捕获出站请求（形态同 `OpencodeAdapter.test.ts`，但刻意
 * 不复用其 helper —— 契约 204：不为单文件用例新增共享替身）。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { buildSkillExpansionText } from '../../slash/slashService';
import { OpencodeAdapter } from './OpencodeAdapter';

type Json = Record<string, unknown>;
type OutboundCall = { path: string; method: string; body: Json };

/** 私有面访问（仅测试）：会话 id / 代次 / 服务端命令清单 / 回合收尾。 */
type AdapterInternals = {
  sessionID: string;
  boundGen: number;
  serverCommands: Map<string, string>;
  finishTurn: (stopReason: string) => void;
};

const S = 'ses_1';
const PROMPT_PATH = `/api/session/${S}/prompt`;
const COMMAND_PATH = `/api/session/${S}/command`;

/** 技能正文 marker：断言「全文真的进了 body」，不是只给路径指针。 */
const PROBE_SKILL_BODY_MARKER = 'PROBE_SKILL_BODY_MARKER';
/** frontmatter 之后的正文（`readCommandBody` 剥 frontmatter + trim 后应逐字等于它）。 */
const PROBE_SKILL_BODY = `${PROBE_SKILL_BODY_MARKER}\n步骤一：先自证路径。`;
/** 事实块 header —— 适配器不是事实通道（事实只由 SessionManager 在 prompt 前前置）。 */
const FACTS_HEADER = '【会话工作区事实】';

const hostStub = {
  url: 'http://127.0.0.1:9',
  headers: () => ({}),
  gen: 1,
  ensure: () => Promise.resolve(''),
  getCatalog: () => Promise.resolve({ models: [], defaults: {} }),
} as never;
/** hub stub：订阅返回退订句柄（不真连 SSE）。 */
const hubStub = { subscribe: () => () => undefined, subscribeDirectory: () => () => undefined } as never;

let FX = '';
let SKILL_PATH = '';

beforeAll(() => {
  FX = mkdtempSync(join(tmpdir(), 'oc-facts-'));
  SKILL_PATH = join(FX, 'probe-skill', 'SKILL.md');
  mkdirSync(dirname(SKILL_PATH), { recursive: true });
  writeFileSync(
    SKILL_PATH,
    `---\nname: probe-skill\ndescription: probe skill for workspace facts\n---\n${PROBE_SKILL_BODY}\n`,
    'utf8',
  );
});

afterAll(() => {
  if (FX) rmSync(FX, { recursive: true, force: true });
});

/** 构造适配器 + 捕获出站请求（v2 的 `api()` 走 text 再判 HTML，故必须给 `text()`）。 */
function makeAdapter(): { adapter: OpencodeAdapter; as: AdapterInternals; calls: OutboundCall[] } {
  const calls: OutboundCall[] = [];
  vi.stubGlobal('fetch', (url: string, init?: { method?: string; body?: string }) => {
    const path = String(url).replace('http://127.0.0.1:9', '');
    const body: Json = init?.body ? (JSON.parse(init.body) as Json) : {};
    calls.push({ path, method: init?.method ?? 'GET', body });
    return Promise.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
      json: () => Promise.resolve(undefined),
    });
  });
  const adapter = new OpencodeAdapter({ cwd: '.' }, hostStub, hubStub, () => undefined);
  const as = adapter as unknown as AdapterInternals;
  as.sessionID = S;
  // 代次一致 → ensureLive 走廉价对账分支（不重订阅、不新建会话）。
  as.boundGen = 1;
  return { adapter, as, calls };
}

/** body 文本（`toEqual` 不参与收窄，故集中一处取用）。 */
const textOf = (call: OutboundCall): string => String((call.body as { text?: unknown }).text ?? '');

/**
 * 起一次投递，等它的出站请求出现后收尾回合。
 * `runTurn` 先挂 `turnDone` 再发 fetch —— 拿到 POST 即可安全 `finishTurn`（否则 done 永挂）。
 */
async function dispatch(
  as: AdapterInternals,
  calls: OutboundCall[],
  path: string,
  run: () => Promise<void>,
): Promise<OutboundCall> {
  const p = run();
  await vi.waitFor(() => expect(calls.some((c) => c.path === path), `等待 ${path}`).toBe(true), {
    timeout: 5000,
    interval: 10,
  });
  const call = calls.find((c) => c.path === path);
  if (!call) throw new Error(`no outbound call for ${path}`);
  as.finishTurn('end_turn');
  await p;
  return call;
}

describe('O1 服务端清单缺项 · 技能全文展开逐字等于共享 builder（契约 202）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('★ command(name, args, path, isSkill) → prompt body 逐字等于 buildSkillExpansionText（含 dirname 子句）', async () => {
    const a = makeAdapter();
    const call = await dispatch(a.as, a.calls, PROMPT_PATH, () =>
      a.adapter.command('probe-skill', 'hi', undefined, SKILL_PATH, true),
    );
    const expected = buildSkillExpansionText(SKILL_PATH, PROBE_SKILL_BODY, 'hi');
    expect(call.method).toBe('POST');
    expect(call.body).toEqual({ text: expected });
    // 逐字锚点：dirname 基准 + 技能正文 + 任务输入（漏任一段都与共享实现分叉）。
    expect(textOf(call)).toContain(`以 ${dirname(SKILL_PATH)} 为基准解析`);
    expect(textOf(call)).toContain(PROBE_SKILL_BODY_MARKER);
    expect(textOf(call)).toContain('任务输入：hi');
    // 不是「请读取技能文件」指针（B3：只给路径 = 多一跳工具调用、且依赖读权限）。
    expect(textOf(call)).not.toContain('请读取技能文件');
    // 适配器不自带事实块（那是 SessionManager 的前置职责，塞进这里就是双份）。
    expect(textOf(call)).not.toContain(FACTS_HEADER);
    // 清单缺项 = 客户端展开 → 不得再打原生命令端点。
    expect(a.calls.filter((c) => c.path === COMMAND_PATH)).toHaveLength(0);
    await a.adapter.dispose();
  });

  it('O1b 源码不再内联第二份展开文案（单一实现，防契约 202 回退）', () => {
    const src = readFileSync(new URL('./OpencodeAdapter.ts', import.meta.url), 'utf8');
    expect(src).toContain('buildSkillExpansionText');
    expect(src).not.toContain('请严格按以下技能文件');
    expect(src).not.toContain('为基准解析');
  });
});

describe('O2 服务端清单命中 · 仍走原生 POST /command', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('★ 清单认识该命令（即使带 path/isSkill）→ 原生端点，body 不含展开文本', async () => {
    const a = makeAdapter();
    a.as.serverCommands.set('probe-skill', 'probe-skill');
    const call = await dispatch(a.as, a.calls, COMMAND_PATH, () =>
      a.adapter.command('probe-skill', 'hi', undefined, SKILL_PATH, true),
    );
    // 原生命令通道：名字回贴清单原始名、text = args（服务端自己展开模板）。
    expect(call.body).toEqual({ name: 'probe-skill', text: 'hi' });
    const wire = JSON.stringify(call.body);
    expect(wire).not.toContain(PROBE_SKILL_BODY_MARKER);
    expect(wire).not.toContain('请严格按以下技能文件');
    expect(wire).not.toContain(FACTS_HEADER);
    // 命中即不降级展开 → 不走 prompt 通道。
    expect(a.calls.filter((c) => c.path === PROMPT_PATH)).toHaveLength(0);
    await a.adapter.dispose();
  });
});

describe('O3 普通 prompt · 文本逐字不变（旧行为）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('★ 普通文本 → body 逐字等于原文（无事实前缀 / 无 seed / 无展开）', async () => {
    const a = makeAdapter();
    const text = '本会话有哪些工作区根目录？';
    const call = await dispatch(a.as, a.calls, PROMPT_PATH, () => a.adapter.prompt(text));
    expect(call.body).toEqual({ text });
    await a.adapter.dispose();
  });

  it('★ 非注册表斜杠文本 → 原文透传（客户端展开只在 command() 兜底，prompt 不改写）', async () => {
    const a = makeAdapter();
    const call = await dispatch(a.as, a.calls, PROMPT_PATH, () => a.adapter.prompt('/probe-skill hi'));
    expect(call.body).toEqual({ text: '/probe-skill hi' });
    await a.adapter.dispose();
  });
});

describe('O4 服务端命令清单 · source 必须原样带到 commands.update（条目级判据的 wire 入口）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('★ /api/command 行的 source 保留；缺省不推断为 skill', async () => {
    const emitted: EngineEvent[] = [];
    vi.stubGlobal('fetch', (url: string) => {
      const path = String(url).replace('http://127.0.0.1:9', '');
      const text =
        path === '/api/command'
          ? JSON.stringify({
              data: [
                // 聚合技能（wire 若带 source）→ 必须保留，发送侧据此让本地技能优先。
                { name: 'probe-skill', description: 'aggregated skill', source: 'skill' },
                // 常规命令（v2.1.3 真实形态：没有 source）→ 不得推断成 skill。
                { name: 'commit', description: 'regular command' },
                // 显式非 skill 来源 → 原样保留。
                { name: 'review', description: 'regular with source', source: 'command' },
              ],
            })
          : '';
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(text) });
    });
    const adapter = new OpencodeAdapter({ cwd: '.' }, hostStub, hubStub, (e) => emitted.push(e));
    const as = adapter as unknown as AdapterInternals;
    as.sessionID = S;
    as.boundGen = 1;

    await (adapter as unknown as { refreshCommands: () => Promise<void> }).refreshCommands();

    const update = emitted.find((e) => e.type === 'commands.update');
    expect(update, 'refreshCommands 必须发出 commands.update').toBeDefined();
    expect(update && 'commands' in update ? update.commands : undefined).toEqual([
      { name: 'probe-skill', description: 'aggregated skill', source: 'skill' },
      { name: 'commit', description: 'regular command', source: undefined },
      { name: 'review', description: 'regular with source', source: 'command' },
    ]);
    await adapter.dispose();
  });
});
