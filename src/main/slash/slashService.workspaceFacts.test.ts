/**
 * slashService · 发送侧工作区事实（P2 路由层）—— 命令形状判据 / 技能全文展开 /
 * 「seed × 路由 × 原生斜杠」决策表。
 *
 * 覆盖方案 §8.2 B 的 L1-L10；另加 L11-L15 钉 `expandForFacts` 四个出口（§4.2 #19-22）：
 * 只有默认形态的 L10 守卫时，把 `expandForFacts` 整段改坏仍会假绿 —— 而这正是
 * 「有事实/seed 的斜杠轮」唯一能让技能正文进 prompt 的通道。
 *
 * 为什么需要这层：`contextSeed` 是严格一次性的，而「本会话还有哪些根」必须**每发**可见。
 * 主进程的修复是「有事实/seed 时把技能与本地模板命令改成客户端全文展开」，故本文件钉死
 * 两个不可退化的判据：
 *  1. `isNativeSlashText` 必须是**命令形状**，不能退回 `startsWith('/')`（否则
 *     `/home/...` 这类路径消息会既不带事实也不带 seed，缺陷在路径消息上复发）；
 *  2. `buildSkillExpansionText` 必须内联**正文**（含 dirname 基准），不能只给「读文件」指针
 *     （用户现场正是「模型读不到 / 找不到」）。
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { setMainLang } from '../i18n';

import {
  buildSkillExpansionText,
  isNativeSlashText,
  listAllGlobalSkills,
  parsesSlashTextNatively,
  planPromptDispatch,
  routeSlashPrompt,
  skillReadInstruction,
} from './slashService';
import type { SlashRoute } from './slashService';

// slashService 顶层 import electron 的 app（内置缓存路径）；本文件不触碰该路径，最小桩即可。
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
// 家目录钉到 fixture：引擎全局根（~/.codex / ~/.agents …）在真实家目录上可能真有同名技能，
// 会让「这条命中来自哪里」不可证。
const home = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => home.dir,
}));

/** 技能正文 marker：断言「全文真的进了 prompt」，不是只给路径指针。 */
const PROBE_SKILL_BODY_MARKER = 'PROBE_SKILL_BODY_MARKER';
/** 技能正文（frontmatter 之后）：同时验证 readCommandBody 剥 frontmatter 后逐字带出。 */
const PROBE_SKILL_BODY = `${PROBE_SKILL_BODY_MARKER}\n步骤一：先自证路径。`;

let FX = '';
let CWD = '';
let SKILL_PATH = '';
let CMD_PATH = '';
let prevCodexHome: string | undefined;

beforeAll(() => {
  FX = mkdtempSync(join(tmpdir(), 'slash-facts-'));
  state.dir = join(FX, 'userdata');
  home.dir = join(FX, 'home');
  mkdirSync(home.dir, { recursive: true });
  // codex 的全局技能根 = `$CODEX_HOME/skills`（缺省 ~/.codex）：钉进 fixture，避免宿主机
  // 环境变量把真实技能带进扫描结果。
  prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = join(home.dir, '.codex');

  CWD = join(FX, 'cwd');
  mkdirSync(join(CWD, '.git'), { recursive: true });
  // 通用技能（.agents/skills）：对 codex/opencode/dsh 均可见（claude/kimi 的
  // 可见性收窄与本次无关，不在此覆盖）。
  mkdirSync(join(CWD, '.agents', 'skills', 'probe-skill'), { recursive: true });
  SKILL_PATH = join(CWD, '.agents', 'skills', 'probe-skill', 'SKILL.md');
  writeFileSync(
    SKILL_PATH,
    `---\nname: probe-skill\ndescription: probe skill for workspace facts\n---\n${PROBE_SKILL_BODY}\n`,
    'utf8',
  );
  // opencode 本地文件型命令（项目级 .opencode/commands，触发名 = 文件名去 .md）。
  mkdirSync(join(CWD, '.opencode', 'commands'), { recursive: true });
  CMD_PATH = join(CWD, '.opencode', 'commands', 'probe-cmd.md');
  writeFileSync(CMD_PATH, '---\ndescription: probe local command\n---\nLOCAL $ARGUMENTS\n', 'utf8');
});

afterAll(() => {
  if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = prevCodexHome;
  if (FX) rmSync(FX, { recursive: true, force: true });
});

/** 取文本路由的正文（`toEqual` 不参与 TS 收窄，故集中一处断言 + 取用）。 */
function textOf(route: SlashRoute | null): string {
  expect(route?.type, '应为文本路由').toBe('text');
  return (route as { type: 'text'; text: string }).text;
}

describe('L1 isNativeSlashText · 引擎自解析名单', () => {
  it('claude/kimi/omp 的命令形状为 true；opencode/codex/dsh 恒 false', () => {
    for (const engine of ['claude', 'kimi', 'omp'] as const) {
      expect(parsesSlashTextNatively(engine), engine).toBe(true);
      expect(isNativeSlashText(engine, '/compact'), engine).toBe(true);
      expect(isNativeSlashText(engine, '/skill:foo'), engine).toBe(true);
      // 带参数、行首空白、命名空间冒号都仍是命令形状。
      expect(isNativeSlashText(engine, '/compact 保留最近 20 条'), engine).toBe(true);
      expect(isNativeSlashText(engine, '   /skill:foo'), engine).toBe(true);
      // Unicode 命令名同样是原生命令：ASCII-only 字符类会把 `/技能` 判成普通文本，
      // 事实块前置后 `/` 不再在行首，命令失效（BP-WSF-005 的第二种形态）。
      expect(isNativeSlashText(engine, '/技能'), engine).toBe(true);
      expect(isNativeSlashText(engine, '/skill:技能'), engine).toBe(true);
      expect(isNativeSlashText(engine, '/技能 参数'), engine).toBe(true);
      // 普通文本不是命令。
      expect(isNativeSlashText(engine, '你好'), engine).toBe(false);
    }
    for (const engine of ['opencode', 'codex', 'dsh'] as const) {
      expect(parsesSlashTextNatively(engine), engine).toBe(false);
      expect(isNativeSlashText(engine, '/compact'), engine).toBe(false);
    }
  });
});

describe('L2 isNativeSlashText · POSIX 路径负例（startsWith 会误判）', () => {
  it('claude/kimi/omp 上的绝对路径一律不是命令（该轮仍带事实/seed）', () => {
    const paths = [
      '/home/user/ai-agent/ws-a 看看这个同类项目',
      '/tmp/foo.md',
      '/etc/hosts',
      '/Users/someone/project',
      '/var/log/app.log 看一下',
      // 单段根目录（ASCII 命令形状仍会命中）——只判命令形状不够，必须按路径排除。
      '/tmp',
      '/home',
      '/usr',
      '/etc',
      '/tmp 里有什么',
      '/home 目录',
    ];
    for (const engine of ['claude', 'kimi', 'omp'] as const) {
      for (const text of paths) expect(isNativeSlashText(engine, text), `${engine}: ${text}`).toBe(false);
    }
    // 正向对照：同一判据对真命令为 true（排除「恒 false」的假绿）。
    expect(isNativeSlashText('claude', '/compact')).toBe(true);
    expect(isNativeSlashText('kimi', '/skill:probe')).toBe(true);
    // 非 ASCII 原生命令名必须仍为 true（不能为了排除路径把命令名收窄成 ASCII）。
    expect(isNativeSlashText('claude', '/技能')).toBe(true);
    expect(isNativeSlashText('kimi', '/skill:技能')).toBe(true);
    // 已知命令名优先：覆盖「命令名恰好与某个根目录同名」的极端形态。
    expect(isNativeSlashText('claude', '/tmp', [{ name: 'tmp' }])).toBe(true);
  });
});

describe('L5 planPromptDispatch · text 路由把 seed 折进同一载荷', () => {
  it('有 seed：`SEED\\n\\n<route.text>`，seedAttached=true（本条消费）', () => {
    const route: SlashRoute = { type: 'text', text: 'EXPANDED' };
    expect(
      planPromptDispatch({ engine: 'opencode', seed: 'SEED', route, text: '/probe hi', nativeSlash: false }),
    ).toEqual({ seedAttached: true, engineText: 'SEED\n\nEXPANDED', route: null, expanded: true });
  });

  it('无 seed：engineText = route.text（不凭空造 seed 前缀）', () => {
    const route: SlashRoute = { type: 'text', text: 'EXPANDED' };
    expect(
      planPromptDispatch({ engine: 'dsh', seed: undefined, route, text: '/probe hi', nativeSlash: false }),
    ).toEqual({ seedAttached: false, engineText: 'EXPANDED', route: null, expanded: true });
  });
});

describe('Antigravity planPromptDispatch · 当前用户消息优先', () => {
  it('当前消息置于历史之前，避免被历史截断', () => {
    expect(
      planPromptDispatch({ engine: 'antigravity', seed: 'OLD_HISTORY', route: null, text: 'CURRENT_TASK', nativeSlash: false }),
    ).toEqual({ seedAttached: true, engineText: '用户消息：CURRENT_TASK\n\nOLD_HISTORY', route: null, expanded: false });
  });

  it('原生任务/技能斜杠（/swarm、/plan、/goal、/doc-and-commit、/技能）：保持 / 在行首并后置携带 seed', () => {
    for (const [text, expected] of [
      ['/swarm 实施', '/swarm 实施\n\nOLD_HISTORY'],
      ['/swarm', '/swarm\n\nOLD_HISTORY'],
      ['  /swarm 实施  ', '/swarm 实施\n\nOLD_HISTORY'],
      ['/plan 实施\n补充要求', '/plan 实施\n补充要求\n\nOLD_HISTORY'],
      ['/goal 完成整改', '/goal 完成整改\n\nOLD_HISTORY'],
      ['/doc-and-commit', '/doc-and-commit\n\nOLD_HISTORY'],
      ['/技能 实施', '/技能 实施\n\nOLD_HISTORY'],
    ] as const) {
      const plan = planPromptDispatch({ engine: 'antigravity', seed: 'OLD_HISTORY', route: null, text, nativeSlash: true });
      expect(plan, text).toEqual({ seedAttached: true, engineText: expected, route: null, expanded: false });
      expect(plan.engineText.startsWith('/'), `行首必须保留 /：${text}`).toBe(true);
    }
  });

  it('无 seed 时原生斜杠原文透传（不凭空加换行）', () => {
    expect(
      planPromptDispatch({ engine: 'antigravity', seed: undefined, route: null, text: '/swarm 实施', nativeSlash: true }),
    ).toEqual({ seedAttached: false, engineText: '/swarm 实施', route: null, expanded: false });
  });

  it('会话控制/维护斜杠（/compact、/clear、/model 等）：严禁附着/消费 seed', () => {
    for (const text of ['/compact', '/COMPACT 保留要点', '/clear', '/model', '/help', '/status']) {
      expect(
        planPromptDispatch({ engine: 'antigravity', seed: 'OLD_HISTORY', route: null, text, nativeSlash: true }),
        text,
      ).toEqual({ seedAttached: false, engineText: text, route: null, expanded: false });
    }
  });
});

describe('Pi planPromptDispatch · /skill:<name> 后置携带 seed（ASCII 空格边界）', () => {
  it('/skill:<name> 有参/无参/换行后均保持 ASCII 空格分隔，供 Pi indexOf(" ") 拆技能名', () => {
    expect(
      planPromptDispatch({ engine: 'pi', seed: 'OLD_HISTORY', route: null, text: '/skill:eli5 解释 TCP', nativeSlash: true }),
    ).toEqual({ seedAttached: true, engineText: '/skill:eli5 解释 TCP\n\nOLD_HISTORY', route: null, expanded: false });
    expect(
      planPromptDispatch({ engine: 'pi', seed: 'OLD_HISTORY', route: null, text: '/skill:eli5', nativeSlash: true }),
    ).toEqual({ seedAttached: true, engineText: '/skill:eli5 \n\nOLD_HISTORY', route: null, expanded: false });
    expect(
      planPromptDispatch({ engine: 'pi', seed: 'OLD_HISTORY', route: null, text: '/skill:eli5\n补充', nativeSlash: true }),
    ).toEqual({ seedAttached: true, engineText: '/skill:eli5 \n补充\n\nOLD_HISTORY', route: null, expanded: false });
  });

  it('Pi 非 /skill: 命令（扩展/模板/控制）与退化 /skill: 仍保留 seed', () => {
    for (const text of ['/compact', '/my-ext hi', '/my-tpl hi', '/skill:']) {
      expect(
        planPromptDispatch({ engine: 'pi', seed: 'OLD_HISTORY', route: null, text, nativeSlash: true }),
        text,
      ).toEqual({ seedAttached: false, engineText: text, route: null, expanded: false });
    }
  });
});

describe('L6 planPromptDispatch · 非冻结原生斜杠原文透传', () => {
  it('seed 保留（seedAttached=false），engineText 逐字等于原文，无任何前缀', () => {
    for (const engine of ['claude', 'kimi', 'omp'] as const) {
      for (const text of ['/compact', '/swarm 实施']) {
        expect(
          planPromptDispatch({ engine, seed: 'SEED', route: null, text, nativeSlash: true }),
          `${engine}:${text}`,
        ).toEqual({ seedAttached: false, engineText: text, route: null, expanded: false });
      }
    }
  });
});

describe('L7 planPromptDispatch · 非冻结 command/skill 路由保持原生（seed 保留）', () => {
  it('route 原对象返回，engineText 仍是原文，seedAttached=false（不把上下文塞 args）', () => {
    const command: SlashRoute = { type: 'command', name: 'probe-cmd', args: 'hi', path: '/p/cmd.md' };
    const plan = planPromptDispatch({
      engine: 'opencode',
      seed: 'SEED',
      route: command,
      text: '/probe-cmd hi',
      nativeSlash: false,
    });
    expect(plan).toEqual({ seedAttached: false, engineText: '/probe-cmd hi', route: command, expanded: false });
    expect(plan.route, '调用方按原 route 派发').toBe(command); // 同一引用
    expect(plan.route).toMatchObject({ args: 'hi' }); // args 未被 seed/事实污染

    const skill: SlashRoute = { type: 'skill', name: 'probe', path: '/p/SKILL.md', args: 'hi' };
    expect(
      planPromptDispatch({ engine: 'codex', seed: 'SEED', route: skill, text: '/probe hi', nativeSlash: false }),
    ).toEqual({ seedAttached: false, engineText: '/probe hi', route: skill, expanded: false });
  });
});

describe('L8 buildSkillExpansionText · 全文展开（dirname 基准 + 正文）', () => {
  it('首句含 `以 <dirname> 为基准解析`，正文 marker 与任务输入都在', () => {
    const path = '/root/skills/probe/SKILL.md';
    const text = buildSkillExpansionText(path, PROBE_SKILL_BODY, 'hi');
    const [first] = text.split('\n');
    expect(first).toContain(path);
    expect(first).toContain(`以 ${dirname(path)} 为基准解析`);
    expect(text).toContain(PROBE_SKILL_BODY_MARKER);
    expect(text).toContain('步骤一：先自证路径。');
    expect(text).toContain('任务输入：hi');
  });

  it('无 args 时给默认流程说明（不出现空的「任务输入：」）', () => {
    const text = buildSkillExpansionText('/p/SKILL.md', 'BODY', '');
    expect(text).toContain('（无附加输入，按技能默认流程执行。）');
    expect(text).not.toContain('任务输入：');
  });
});

describe('L9 skillReadInstruction · 逐字复刻旧文案', () => {
  it('有 args / 无 args 两种形态与旧内联数组逐字一致', () => {
    expect(skillReadInstruction('/p/SKILL.md', 'hi')).toBe(
      '请读取技能文件 /p/SKILL.md，严格按其中的说明执行任务。\n任务输入：hi',
    );
    expect(skillReadInstruction('/p/SKILL.md', '')).toBe(
      '请读取技能文件 /p/SKILL.md，严格按其中的说明执行任务。\n（无附加输入，按技能默认流程执行。）',
    );
  });
});

describe('L10 routeSlashPrompt 默认（无 opts）既有形态逐字不变', () => {
  it('codex skill → {type:"skill"} 原生注入', async () => {
    expect(await routeSlashPrompt(CWD, 'codex', '/probe-skill hi')).toEqual({
      type: 'skill',
      name: 'probe-skill',
      path: SKILL_PATH,
      args: 'hi',
    });
  });

  it('opencode 本地命令 → {type:"command"} 带 path（服务端清单缺项兜底）', async () => {
    expect(await routeSlashPrompt(CWD, 'opencode', '/probe-cmd hi')).toEqual({
      type: 'command',
      name: 'probe-cmd',
      args: 'hi',
      path: CMD_PATH,
    });
  });

  it('opencode 技能 → {type:"command", skill:true} 带 path（既有服务端展开通道）', async () => {
    expect(await routeSlashPrompt(CWD, 'opencode', '/probe-skill hi')).toEqual({
      type: 'command',
      name: 'probe-skill',
      args: 'hi',
      path: SKILL_PATH,
      skill: true,
    });
  });

  it('dsh 技能（无原生技能注入面）→ 「读技能文件」文本，逐字等于 skillReadInstruction', async () => {
    expect(await routeSlashPrompt(CWD, 'dsh', '/probe-skill hi')).toEqual({
      type: 'text',
      text: skillReadInstruction(SKILL_PATH, 'hi'),
    });
  });

  it('显式空 opts / expandForFacts:false 与缺省逐字一致', async () => {
    expect(await routeSlashPrompt(CWD, 'opencode', '/probe-cmd hi', [], {})).toEqual({
      type: 'command',
      name: 'probe-cmd',
      args: 'hi',
      path: CMD_PATH,
    });
    expect(await routeSlashPrompt(CWD, 'dsh', '/probe-skill hi', [], { expandForFacts: false })).toEqual({
      type: 'text',
      text: skillReadInstruction(SKILL_PATH, 'hi'),
    });
  });
});

/**
 * L11-L15：`expandForFacts` 的四个出口（§4.2 #19-22）。默认形态由 L10 钉住，这里钉
 * 「有事实/seed 时」的形态 —— 两条合起来才拦得住「展开分支没接上」与「默认形态被改」。
 */
describe('L11-L15 routeSlashPrompt(expandForFacts) · 有事实/seed 时改客户端全文展开', () => {
  it('L11 opencode 本地命令：不再派发原生 command，改读模板 + $ARGUMENTS 文本', async () => {
    expect(await routeSlashPrompt(CWD, 'opencode', '/probe-cmd hi', [], { expandForFacts: true })).toEqual({
      type: 'text',
      text: 'LOCAL hi',
    });
  });

  it('L12 opencode 技能：内联技能全文（dirname 基准 + body marker），不走服务端 command', async () => {
    const route = await routeSlashPrompt(CWD, 'opencode', '/probe-skill hi', [], { expandForFacts: true });
    const text = textOf(route);
    expect(text).toBe(buildSkillExpansionText(SKILL_PATH, PROBE_SKILL_BODY, 'hi'));
    expect(text).toContain(PROBE_SKILL_BODY_MARKER);
    expect(text).toContain(`以 ${dirname(SKILL_PATH)} 为基准解析`);
  });

  it('L13 codex 技能：原生 promptSkill 这一轮不派发，改全文文本', async () => {
    const route = await routeSlashPrompt(CWD, 'codex', '/probe-skill hi', [], { expandForFacts: true });
    expect(route).toEqual({ type: 'text', text: buildSkillExpansionText(SKILL_PATH, PROBE_SKILL_BODY, 'hi') });
  });

  it('L14 dsh 技能（无原生注入面）：由「读文件」指针升级为全文（正文真的进 prompt）', async () => {
    const route = await routeSlashPrompt(CWD, 'dsh', '/probe-skill hi', [], { expandForFacts: true });
    expect(route).toEqual({ type: 'text', text: buildSkillExpansionText(SKILL_PATH, PROBE_SKILL_BODY, 'hi') });
    expect(textOf(route)).not.toContain('请读取技能文件');
  });

});

/**
 * L16-L19：**暖目录**下注册表同名项与本地技能的抢占必须按**条目**判定。
 *
 * 为什么必须钉：`expandForFacts` 的例外最初只按引擎级 `registryIncludesSkills` 判定，
 * 于是 opencode 暖会话里只要注册表有同名项（哪怕它只是**常规命令**），本地同名技能
 * 就会把它替换成技能全文 —— 该命令永远进不了 `POST /command`，U1 抢占回归从 dsh
 * 挪到了 opencode 常规命令。正确判据是**命中的注册表条目自身** `source === 'skill'`
 * （wire 提供时），常规命令/内置命令继续抢占。
 *
 * opencode v2.1.3 实测：`GET /api/command` 的 `Command.Info` 只有 name/description
 * （OpenAPI additionalProperties:false，无 source；技能在独立 `/api/skill`），故真实
 * 暖目录里的同名项就是常规命令 → 必须返回 `{type:'command'}`（L19）。
 *
 * L17 是对拍边界：**无事实/seed 时**仍保持 U1 的「注册表命令压过同名通用技能」语义
 * （dsh 的 `/feedback` 正是靠它进 `commands/execute`）；不能把抢占整个删掉。
 */
describe('L16-L19 routeSlashPrompt(expandForFacts) · 注册表同名项按条目 source 判定', () => {
  /** 注册表把技能聚合成命令项（wire 带 source:'skill'，没有 path）。 */
  const SKILL_REGISTRY = [
    { name: 'probe-skill', description: 'opencode aggregates skills as server commands', source: 'skill' },
  ];
  /** 常规命令项（v2.1.3 真实形态：只有 name/description，没有 source）。 */
  const REGULAR_REGISTRY = [{ name: 'probe-skill', description: 'a regular opencode command' }];

  it('L16 有事实/seed + 条目 source=skill：同名注册表项不抢占，仍返回技能全文文本', async () => {
    const route = await routeSlashPrompt(CWD, 'opencode', '/probe-skill hi', SKILL_REGISTRY, { expandForFacts: true });
    expect(route).toEqual({ type: 'text', text: buildSkillExpansionText(SKILL_PATH, PROBE_SKILL_BODY, 'hi') });
    expect(textOf(route)).toContain(PROBE_SKILL_BODY_MARKER);
    expect(textOf(route)).toContain(`以 ${dirname(SKILL_PATH)} 为基准解析`);
  });

  it('L17 无事实/seed（expandForFacts=false）：U1 注册表抢占逐字不变（dsh/opencode 同判据）', async () => {
    for (const engine of ['opencode', 'dsh'] as const) {
      expect(await routeSlashPrompt(CWD, engine, '/probe-skill hi', SKILL_REGISTRY), engine).toEqual({
        type: 'command',
        name: 'probe-skill',
        args: 'hi',
      });
    }
  });

  it('L18 有事实/seed + 真实注册表命令（dsh，wire 无 source）：仍抢占，不被同名通用技能降级成文本', async () => {
    // 反例：若「有事实就让本地技能优先」按**引擎**判定（而不是按条目），dsh 多根会话
    // （每发都有事实）的 `/feedback` 等真实注册表命令会永远进不了 commands/execute，
    // 被降级成本地通用技能全文。真实 wire 的条目没有 source → 必须走 U1 抢占。
    const route = await routeSlashPrompt(CWD, 'dsh', '/probe-skill hi', REGULAR_REGISTRY, { expandForFacts: true });
    expect(route).toEqual({ type: 'command', name: 'probe-skill', args: 'hi' });
  });

  it('L18b 条目自带 source=skill（前向兼容帧）对任何引擎一视同仁：本地技能全文优先', async () => {
    // 条目级判据的语义是「该条目就是本地技能本身」，与引擎无关；dsh 也不该例外。
    const route = await routeSlashPrompt(CWD, 'dsh', '/probe-skill hi', SKILL_REGISTRY, { expandForFacts: true });
    expect(route).toEqual({ type: 'text', text: buildSkillExpansionText(SKILL_PATH, PROBE_SKILL_BODY, 'hi') });
  });

  it('L19 有事实/seed + **常规命令**（source 缺省）：同名本地技能不得抢占，仍走原生 command（U1）', async () => {
    // 这是本轮红队 blocking 的回归锚点：条目级判据缺失时，下面两条都会退化成技能全文，
    // 常规命令永远进不了 POST /command（opencode 版 U1 抢占回归）。
    for (const registry of [
      REGULAR_REGISTRY,
      [{ name: 'probe-skill', description: 'regular command', source: 'command' }],
    ]) {
      expect(await routeSlashPrompt(CWD, 'opencode', '/probe-skill hi', registry, { expandForFacts: true })).toEqual({
        type: 'command',
        name: 'probe-skill',
        args: 'hi',
      });
    }
  });
});

describe('markManaged 路径身份', () => {
  it('symlink realpath 落在 managedRoot 内 → managed=true（realpath + 词法身份同源）', async (ctx) => {
    const managedRoot = join(FX, 'managed-skills');
    const real = join(managedRoot, 'managedProbe');
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, 'SKILL.md'), '---\nname: managedProbe\ndescription: managed projection\n---\nbody\n', 'utf8');
    const target = join(home.dir, '.claude', 'skills', 'managedProbe');
    mkdirSync(dirname(target), { recursive: true });
    try {
      symlinkSync(real, target, 'dir');
    } catch {
      ctx.skip('当前环境不允许创建 symlink');
    }
    const items = await listAllGlobalSkills(managedRoot);
    expect(items.find((i) => i.name === 'managedProbe')?.managed).toBe(true);
  });
});


describe('slashService skill instructions (English localization)', () => {
  it('renders buildSkillExpansionText and skillReadInstruction in English when mainLang is en', () => {
    setMainLang('en');
    try {
      const expanded = buildSkillExpansionText('/tmp/my-skill/SKILL.md', 'Do work', 'arg-1');
      expect(expanded).toContain('Follow the instructions in skill file /tmp/my-skill/SKILL.md strictly');
      expect(expanded).toContain('resolve relative paths relative to /tmp/my-skill');
      expect(expanded).toContain('Task input: arg-1');

      const expandedNoArgs = buildSkillExpansionText('/tmp/my-skill/SKILL.md', 'Do work', '');
      expect(expandedNoArgs).toContain('(No additional input; follow the skill default workflow.)');

      const readOnly = skillReadInstruction('/tmp/my-skill/SKILL.md', '');
      expect(readOnly).toContain('Read the skill file /tmp/my-skill/SKILL.md and follow its instructions strictly.');
      expect(readOnly).toContain('(No additional input; follow the skill default workflow.)');
    } finally {
      setMainLang('zh');
    }
  });
});
