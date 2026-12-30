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

import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { setMainLang } from '../i18n';
import { log } from '../log/logger';

import {
  buildSkillExpansionText,
  invalidateSlashScanCache,
  isNativeSlashText,
  listAllGlobalSkills,
  listSlashItems,
  parsesSlashTextNatively,
  planPromptDispatch,
  routeSlashPrompt,
  skillReadInstruction,
  substituteArgs,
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
let EXTRA_ROOT = '';
let SKILL_PATH = '';
let CMD_PATH = '';
let CLAUDE_SKILL_PATH = '';
let FOREIGN_SKILL_PATH = '';
let prevCodexHome: string | undefined;
let prevClaudeConfigDir: string | undefined;
let prevKimiCodeHome: string | undefined;

beforeAll(() => {
  FX = mkdtempSync(join(tmpdir(), 'slash-facts-'));
  state.dir = join(FX, 'userdata');
  home.dir = join(FX, 'home');
  mkdirSync(home.dir, { recursive: true });
  // 隔离全部依赖环境变量覆盖 homedir() 的全局配置根，避免宿主机真实技能污染扫描结果。
  prevCodexHome = process.env.CODEX_HOME;
  prevClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  prevKimiCodeHome = process.env.KIMI_CODE_HOME;
  process.env.CODEX_HOME = join(home.dir, '.codex');
  process.env.CLAUDE_CONFIG_DIR = join(home.dir, '.claude');
  process.env.KIMI_CODE_HOME = join(home.dir, '.kimi-code');

  CWD = join(FX, 'cwd');
  EXTRA_ROOT = join(FX, 'extra-root');
  mkdirSync(join(CWD, '.git'), { recursive: true });
  mkdirSync(EXTRA_ROOT, { recursive: true });
  // 通用技能（.agents/skills）：对 codex/opencode/dsh/kimi/omp/pi/antigravity 可见。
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
  writeFileSync(join(CWD, '.opencode', 'commands', 'foreign-cmd.md'), '---\ndescription: foreign command\n---\nFOREIGN $ARGUMENTS\n', 'utf8');
  mkdirSync(join(CWD, '.claude', 'skills', 'foreign-skill'), { recursive: true });
  FOREIGN_SKILL_PATH = join(CWD, '.claude', 'skills', 'foreign-skill', 'SKILL.md');
  writeFileSync(FOREIGN_SKILL_PATH, '---\nname: foreign-skill\n---\nFOREIGN_SKILL\n', 'utf8');
  mkdirSync(join(CWD, '.agents', 'skills', 'generic-hidden-skill'), { recursive: true });
  writeFileSync(
    join(CWD, '.agents', 'skills', 'generic-hidden-skill', 'SKILL.md'),
    '---\nname: generic-hidden-skill\n---\nGENERIC_HIDDEN_SKILL\n',
    'utf8',
  );
  mkdirSync(join(CWD, '.agents', 'skills', 'compact'), { recursive: true });
  writeFileSync(join(CWD, '.agents', 'skills', 'compact', 'SKILL.md'), '---\nname: compact\n---\nCOMPACT_SKILL\n', 'utf8');
  mkdirSync(join(CWD, '.claude', 'skills', 'probe-skill'), { recursive: true });
  CLAUDE_SKILL_PATH = join(CWD, '.claude', 'skills', 'probe-skill', 'SKILL.md');
  writeFileSync(
    CLAUDE_SKILL_PATH,
    `---\nname: probe-skill\ndescription: probe skill for workspace facts\n---\n${PROBE_SKILL_BODY}\n`,
    'utf8',
  );
  mkdirSync(join(CWD, '.claude', 'commands'), { recursive: true });
  writeFileSync(join(CWD, '.claude', 'commands', 'probe-cmd.md'), '---\ndescription: probe local command\n---\nLOCAL $ARGUMENTS\n', 'utf8');
  mkdirSync(join(CWD, '.claude', 'commands', 'ns'), { recursive: true });
  writeFileSync(join(CWD, '.claude', 'commands', 'ns', 'cmd.md'), '---\ndescription: namespaced\n---\nNS_CMD $ARGUMENTS\n', 'utf8');
  writeFileSync(join(CWD, '.claude', 'commands', 'empty-cmd.md'), '---\ndescription: empty body\n---\n', 'utf8');
  writeFileSync(join(CWD, '.claude', 'commands', 'omp-file-cmd.md'), '---\ndescription: omp file cmd\n---\nOMP_FILE $ARGUMENTS\n', 'utf8');
  mkdirSync(join(CWD, '.codex', 'prompts'), { recursive: true });
  writeFileSync(join(CWD, '.codex', 'prompts', 'probe-cmd.md'), '---\ndescription: codex prompt\n---\nCODEX_LOCAL $ARGUMENTS\n', 'utf8');
  // Unicode / 下划线技能名
  mkdirSync(join(CWD, '.agents', 'skills', '提交文档'), { recursive: true });
  writeFileSync(join(CWD, '.agents', 'skills', '提交文档', 'SKILL.md'), '---\nname: 提交文档\n---\nCN_SKILL_BODY\n', 'utf8');
  mkdirSync(join(CWD, '.agents', 'skills', '_draft'), { recursive: true });
  writeFileSync(join(CWD, '.agents', 'skills', '_draft', 'SKILL.md'), '---\nname: _draft\n---\nUNDERSCORE_SKILL_BODY\n', 'utf8');
  // kimi 专属扫描布局（顶层平铺 .md + 中间子目录 generic 不可见）
  mkdirSync(join(CWD, '.kimi-code', 'skills'), { recursive: true });
  writeFileSync(join(CWD, '.kimi-code', 'skills', 'flat-kimi.md'), '---\nname: flat-kimi\n---\nFLAT_KIMI_BODY\n', 'utf8');
  mkdirSync(join(CWD, 'nested', '.agents', 'skills', 'mid-only'), { recursive: true });
  writeFileSync(join(CWD, 'nested', '.agents', 'skills', 'mid-only', 'SKILL.md'), '---\nname: mid-only\n---\nMID_ONLY_BODY\n', 'utf8');
  // scope 优先级回归（项目 .claude/skills 必须胜过全局 ~/.agents/skills）
  mkdirSync(join(CWD, '.claude', 'skills', 'scope-race'), { recursive: true });
  writeFileSync(join(CWD, '.claude', 'skills', 'scope-race', 'SKILL.md'), '---\nname: scope-race\n---\nPROJECT_CLAUDE_BODY\n', 'utf8');
  mkdirSync(join(home.dir, '.agents', 'skills', 'scope-race'), { recursive: true });
  writeFileSync(join(home.dir, '.agents', 'skills', 'scope-race', 'SKILL.md'), '---\nname: scope-race\n---\nGLOBAL_GENERIC_BODY\n', 'utf8');
  // 同项目同名 skill 与 command 共存（项目 command vs 全局 skill，检验 pushed.source 按 kind 精准匹配）
  writeFileSync(join(CWD, '.claude', 'commands', 'dual-item.md'), '---\ndescription: proj cmd\n---\nDUAL_CMD\n', 'utf8');
  mkdirSync(join(home.dir, '.claude', 'skills', 'dual-item'), { recursive: true });
  writeFileSync(join(home.dir, '.claude', 'skills', 'dual-item', 'SKILL.md'), '---\nname: dual-item\n---\nDUAL_SKILL_BODY\n', 'utf8');
  // Claude 额外工作区根技能
  mkdirSync(join(EXTRA_ROOT, '.claude', 'skills', 'extra-only-skill'), { recursive: true });
  writeFileSync(
    join(EXTRA_ROOT, '.claude', 'skills', 'extra-only-skill', 'SKILL.md'),
    '---\nname: extra-only-skill\n---\nEXTRA_ROOT_SKILL_BODY\n',
    'utf8',
  );
});

afterAll(() => {
  if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = prevCodexHome;
  if (prevClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = prevClaudeConfigDir;
  if (prevKimiCodeHome === undefined) delete process.env.KIMI_CODE_HOME;
  else process.env.KIMI_CODE_HOME = prevKimiCodeHome;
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

describe('全引擎文件型技能交接矩阵 · 技能语义与 seed 同轮交付', () => {
  const expandEngines = ['claude', 'kimi', 'omp', 'codex', 'opencode', 'dsh'] as const;

  it.each(expandEngines)('%s：注册表已推送的文件型技能统一全文展开并携带 seed', async (engine) => {
    const skillName = engine === 'omp' ? 'skill:probe-skill' : 'probe-skill';
    const command = `/${skillName} hi`;
    const pushed = [
      { name: skillName, description: 'Probe skill', ...(engine === 'opencode' || engine === 'dsh' ? { source: 'skill' } : {}) },
    ];
    const expanded = buildSkillExpansionText(engine === 'claude' ? CLAUDE_SKILL_PATH : SKILL_PATH, PROBE_SKILL_BODY, 'hi');
    const route = await routeSlashPrompt(CWD, engine, command, pushed, { expandForFacts: true });
    expect(route).toEqual({ type: 'text', text: expanded });

    const plan = planPromptDispatch({ engine, seed: 'SEED', route, text: command, nativeSlash: isNativeSlashText(engine, command, pushed) });
    expect(plan).toEqual({ seedAttached: true, engineText: `SEED\n\n${expanded}`, route: null, expanded: true });
  });

  it('antigravity / pi：保留已实测的原生后置通道', async () => {
    for (const { engine, command, expected } of [
      { engine: 'antigravity', command: '/probe-skill hi', expected: '/probe-skill hi\n\nSEED' },
      { engine: 'pi', command: '/skill:probe-skill', expected: '/skill:probe-skill \n\nSEED' },
    ] as const) {
      const pushed = [{ name: command.slice(1).split(' ')[0]!, description: 'Probe skill' }];
      const route = await routeSlashPrompt(CWD, engine, command, pushed, { expandForFacts: true });
      expect(route).toBeNull();
      const plan = planPromptDispatch({ engine, seed: 'SEED', route, text: command, nativeSlash: true });
      expect(plan).toEqual({ seedAttached: true, engineText: expected, route: null, expanded: false });
    }
  });

  it('claude：本引擎目录的文件型命令同样全文展开', async () => {
    const pushed = [{ name: 'probe-cmd', description: 'Probe command' }];
    const route = await routeSlashPrompt(CWD, 'claude', '/probe-cmd hi', pushed, { expandForFacts: true });
    expect(route).toEqual({ type: 'text', text: 'LOCAL hi' });
    const plan = planPromptDispatch({ engine: 'claude', seed: 'SEED', route, text: '/probe-cmd hi', nativeSlash: true });
    expect(plan).toEqual({ seedAttached: true, engineText: 'SEED\n\nLOCAL hi', route: null, expanded: true });
  });

  it('source 缺省或常规注册表命令不得被跨引擎同名文件或非技能来源顶替', async () => {
    for (const engine of ['claude', 'kimi'] as const) {
      expect(await routeSlashPrompt(CWD, engine, '/foreign-cmd hi', [{ name: 'foreign-cmd' }], { expandForFacts: true })).toBeNull();
    }
    // 真实命中 source 拦截出口：claude 对可见的 /probe-cmd 与 kimi 对可见的 /probe-skill 传 source:'command' 均须拒展开。
    expect(
      await routeSlashPrompt(CWD, 'claude', '/probe-cmd hi', [{ name: 'probe-cmd', source: 'command' }], {
        expandForFacts: true,
      }),
    ).toBeNull();
    expect(
      await routeSlashPrompt(CWD, 'kimi', '/probe-skill hi', [{ name: 'probe-skill', source: 'command' }], {
        expandForFacts: true,
      }),
    ).toBeNull();
    // 反向出口：本地文件型命令遇到 source:'skill' 也不得展开。
    expect(
      await routeSlashPrompt(CWD, 'claude', '/probe-cmd hi', [{ name: 'probe-cmd', source: 'skill' }], {
        expandForFacts: true,
      }),
    ).toBeNull();
    // OMP 无 source 的裸名命令不得被跨引擎命令或同名通用技能劫持。
    expect(await routeSlashPrompt(CWD, 'omp', '/probe-cmd hi', [{ name: 'probe-cmd' }], { expandForFacts: true })).toBeNull();
    expect(await routeSlashPrompt(CWD, 'omp', '/probe-skill hi', [{ name: 'probe-skill' }], { expandForFacts: true })).toBeNull();
    expect(
      await routeSlashPrompt(CWD, 'omp', '/probe-skill hi', [{ name: 'probe-skill', source: 'builtin' }], { expandForFacts: true }),
    ).toBeNull();
    expect(
      await routeSlashPrompt(CWD, 'omp', '/probe-skill hi', [{ name: 'probe-skill', source: 'extension' }], { expandForFacts: true }),
    ).toBeNull();
    // Pi 推送的扩展/模板或无 source 裸名命令不得被同名通用技能劫持。
    for (const pushed of [
      [{ name: 'probe-skill', source: 'extension' }],
      [{ name: 'probe-skill', source: 'prompt' }],
      [{ name: 'probe-skill' }],
    ]) {
      expect(await routeSlashPrompt(CWD, 'pi', '/probe-skill hi', pushed, { expandForFacts: true })).toBeNull();
    }
  });

  it('OMP：聚合跨目录技能（.claude/skills）可展开；外来 source:file 与内建/扩展/未知来源均不展开且正确标 builtin', async () => {
    const agg = await routeSlashPrompt(CWD, 'omp', '/skill:foreign-skill hi', [{ name: 'skill:foreign-skill', source: 'skill' }], {
      expandForFacts: true,
    });
    expect(agg).toEqual({ type: 'text', text: buildSkillExpansionText(FOREIGN_SKILL_PATH, 'FOREIGN_SKILL', 'hi') });

    // OMP 尚未扫描自身命令目录，外来 .claude/commands 不得顶替 source:file
    expect(
      await routeSlashPrompt(CWD, 'omp', '/omp-file-cmd hi', [{ name: 'omp-file-cmd', source: 'file' }], {
        expandForFacts: true,
      }),
    ).toBeNull();

    const menu = await listSlashItems(CWD, 'omp', [
      { name: 'probe-cmd', description: 'Builtin cmd', source: 'builtin' },
      { name: 'omp-file-cmd', description: 'Ext cmd', source: 'extension' },
      { name: 'foreign-cmd', description: 'Mcp cmd', source: 'mcp' },
      // 同名 builtin 与 skill 共存不得互相吞掉；foo(skill) + skill:foo(skill) 需去重；前导 / 需归一化
      { name: 'scope-race', description: 'Builtin race', source: 'builtin' },
      { name: '/scope-race', description: 'Skill race', source: 'skill' },
      { name: 'skill:scope-race', description: 'Skill race dup', source: 'skill' },
    ]);
    expect(menu.find((i) => i.name === 'probe-cmd')?.kind).toBe('builtin');
    expect(menu.find((i) => i.name === 'omp-file-cmd')?.kind).toBe('builtin');
    expect(menu.find((i) => i.name === 'foreign-cmd')?.kind).toBe('builtin');
    const raceItems = menu
      .filter((i) => i.name === 'scope-race' || i.name === 'skill:scope-race')
      .map(({ name, kind }) => ({ name, kind }))
      .sort((a, b) => a.name.localeCompare(b.name));
    expect(raceItems).toEqual([
      { name: 'scope-race', kind: 'builtin' },
      { name: 'skill:scope-race', kind: 'skill' },
    ]);
  });

  it('非聚合引擎 appendEnrichedPushed 按 visible() 过滤：Claude bundled skill 与 Pi prompt 不得错贴外来文件', async () => {
    const claudeMenu = await listSlashItems(CWD, 'claude', [
      { name: 'generic-hidden-skill', description: 'Claude bundled', source: 'skill' },
    ]);
    expect(claudeMenu.find((i) => i.name === 'generic-hidden-skill')).toMatchObject({
      kind: 'builtin',
      engine: 'claude',
      path: '',
    });

    const piMenu = await listSlashItems(CWD, 'pi', [
      { name: 'probe-cmd', description: 'Pi prompt', source: 'prompt' },
    ]);
    expect(piMenu.find((i) => i.name === 'probe-cmd')).toMatchObject({
      kind: 'builtin',
      engine: 'pi',
      path: '',
    });
  });

  it('原生 POSIX 根目录保护：未推送或仅 skill: 反向命中的 /dev 本地技能均按路径跳过，精确推送则正常路由', async () => {
    const devDir = join(CWD, '.agents', 'skills', 'dev');
    mkdirSync(devDir, { recursive: true });
    writeFileSync(join(devDir, 'SKILL.md'), '---\nname: dev\n---\nDEV_SKILL_BODY\n', 'utf8');
    try {
      expect(await routeSlashPrompt(CWD, 'kimi', '/dev', undefined, { expandForFacts: true })).toBeNull();
      expect(
        await routeSlashPrompt(CWD, 'kimi', '/dev', [{ name: 'skill:dev', source: 'skill' }], { expandForFacts: true }),
      ).toBeNull();
      expect(textOf(await routeSlashPrompt(CWD, 'kimi', '/dev', [{ name: 'dev' }], { expandForFacts: true }))).toContain(
        'DEV_SKILL_BODY',
      );
    } finally {
      rmSync(devDir, { recursive: true, force: true });
    }
  });

  it('非原生 routeSlashPrompt 缺省 source 保持项目级优先于全局旧命令（codex）', async () => {
    const globalPromptDir = join(process.env.CODEX_HOME!, 'prompts');
    mkdirSync(globalPromptDir, { recursive: true });
    writeFileSync(join(globalPromptDir, 'probe-skill.md'), '---\ndescription: stale global\n---\nSTALE_GLOBAL_PROMPT\n', 'utf8');
    try {
      expect(await routeSlashPrompt(CWD, 'codex', '/probe-skill hi')).toEqual({
        type: 'skill',
        name: 'probe-skill',
        path: SKILL_PATH,
        args: 'hi',
      });
    } finally {
      rmSync(join(globalPromptDir, 'probe-skill.md'), { force: true });
    }
  });

  it('原生 pushed 双向匹配、精确优先与无 seed skill-prefix 回归保护', async () => {
    // ① antigravity：裸名 /probe-skill 精确命中 [{ name: 'skill:probe-skill', source: 'skill' }] 走原生后置（null）；
    //    若删掉 bare -> skill: 反向别名分支，会误当未推送而返回 expanded text。
    expect(
      await routeSlashPrompt(CWD, 'antigravity', '/probe-skill hi', [{ name: 'skill:probe-skill', source: 'skill' }], {
        expandForFacts: true,
      }),
    ).toBeNull();
    // ② pi（skill-prefix）：无 seed 时裸名 /probe-skill 不得因反向匹配 skill:probe-skill 而短路成 null（必须走 promptSkill 发 /skill:probe-skill）。
    expect(
      await routeSlashPrompt(CWD, 'pi', '/probe-skill hi', [{ name: 'skill:probe-skill', source: 'skill' }]),
    ).toEqual({ type: 'skill', name: 'probe-skill', path: SKILL_PATH, args: 'hi' });
    // ③ kimi：仅传 [{ name: 'probe-skill', source: 'command' }] 时，/skill:probe-skill 必须拒配该非技能命令并展开本地技能（删 source 守卫即变 null）。
    expect(
      textOf(
        await routeSlashPrompt(CWD, 'kimi', '/skill:probe-skill hi', [{ name: 'probe-skill', source: 'command' }], {
          expandForFacts: true,
        }),
      ),
    ).toContain(PROBE_SKILL_BODY_MARKER);
    // ④ kimi：精确 { name: 'skill:probe-skill', source: 'command' } 优先于无 source 裸名 { name: 'probe-skill' }（删精确优先即误展开为 text）。
    expect(
      await routeSlashPrompt(
        CWD,
        'kimi',
        '/skill:probe-skill hi',
        [
          { name: 'probe-skill' },
          { name: 'skill:probe-skill', source: 'command' },
        ],
        { expandForFacts: true },
      ),
    ).toBeNull();
    // ⑤ antigravity：bare -> skill: 反向别名拒配 source:'command'，应展开本地技能（删 else 支 source 守卫即变 null）。
    expect(
      textOf(
        await routeSlashPrompt(CWD, 'antigravity', '/probe-skill hi', [{ name: 'skill:probe-skill', source: 'command' }], {
          expandForFacts: true,
        }),
      ),
    ).toContain(PROBE_SKILL_BODY_MARKER);
    // ⑥ pi（expandForFacts:false）：skill 在前、builtin 在后时 aliasPushed 仍走 pickRegistryEntry 选 builtin 并回落本地 promptSkill（改回 .find 即变 null）；
    //    单独无 source 裸名 { name: 'probe-skill' } 也不得在 skill-prefix 引擎上短路 `/skill:probe-skill`。
    expect(
      await routeSlashPrompt(
        CWD,
        'pi',
        '/skill:probe-skill hi',
        [
          { name: 'probe-skill', source: 'skill' },
          { name: 'probe-skill', source: 'builtin' },
        ],
      ),
    ).toEqual({ type: 'skill', name: 'probe-skill', path: SKILL_PATH, args: 'hi' });
    expect(
      await routeSlashPrompt(CWD, 'pi', '/skill:probe-skill hi', [{ name: 'probe-skill' }]),
    ).toEqual({ type: 'skill', name: 'probe-skill', path: SKILL_PATH, args: 'hi' });
    // ⑥b antigravity（bare -> skill: else 分支冲突）：skill:probe-skill(skill) 在前、skill:probe-skill(command) 在后仍走 pickRegistryEntry 展开本地技能
    expect(
      textOf(
        await routeSlashPrompt(
          CWD,
          'antigravity',
          '/probe-skill hi',
          [
            { name: 'skill:probe-skill', source: 'skill' },
            { name: 'skill:probe-skill', source: 'command' },
          ],
          { expandForFacts: true },
        ),
      ),
    ).toContain(PROBE_SKILL_BODY_MARKER);
    // ⑦ pickRegistryEntry 顺序无关与全等级验证：
    //    rank 0(builtin/command) < 1(non-skill) < 2(file) < 3(untyped) < 4(skill)，涵盖原生与非原生分支。
    for (const pushed of [
      [{ name: 'probe-skill' }, { name: 'probe-skill', source: 'builtin' }],
      [{ name: 'probe-skill', source: 'builtin' }, { name: 'probe-skill' }],
      [{ name: 'probe-skill' }, { name: 'probe-skill', source: 'non-skill' }],
      [{ name: 'probe-skill', source: 'non-skill' }, { name: 'probe-skill' }],
      [{ name: 'probe-skill' }, { name: 'probe-skill', source: 'file' }],
      [{ name: 'probe-skill', source: 'file' }, { name: 'probe-skill' }],
      [{ name: 'probe-skill', source: 'skill' }, { name: 'probe-skill', source: 'command' }],
      [{ name: 'probe-skill', source: 'command' }, { name: 'probe-skill', source: 'skill' }],
    ]) {
      expect(await routeSlashPrompt(CWD, 'kimi', '/probe-skill hi', pushed, { expandForFacts: true }), JSON.stringify(pushed)).toBeNull();
    }
    for (const pushed of [
      [{ name: 'probe-cmd', source: 'file' }, { name: 'probe-cmd', source: 'command' }],
      [{ name: 'probe-cmd', source: 'command' }, { name: 'probe-cmd', source: 'file' }],
      [{ name: 'probe-cmd', source: 'non-skill' }, { name: 'probe-cmd', source: 'command' }],
      [{ name: 'probe-cmd', source: 'command' }, { name: 'probe-cmd', source: 'non-skill' }],
    ]) {
      expect(await routeSlashPrompt(CWD, 'claude', '/probe-cmd hi', pushed, { expandForFacts: true }), JSON.stringify(pushed)).toBeNull();
      expect(
        await routeSlashPrompt(CWD, 'opencode', '/probe-cmd hi', pushed, { expandForFacts: true }),
        `opencode:${JSON.stringify(pushed)}`,
      ).toEqual({ type: 'command', name: 'probe-cmd', args: 'hi' });
    }
    for (const pushed of [
      [{ name: 'probe-skill', source: 'skill' }, { name: 'probe-skill', source: 'command' }],
      [{ name: 'probe-skill', source: 'command' }, { name: 'probe-skill', source: 'skill' }],
    ]) {
      expect(
        await routeSlashPrompt(CWD, 'opencode', '/probe-skill hi', pushed, { expandForFacts: true }),
        `opencode-skill:${JSON.stringify(pushed)}`,
      ).toEqual({ type: 'command', name: 'probe-skill', args: 'hi' });
    }
    // rank 1(non-skill) < 4(skill)：dual-item 同时收到 skill 与 non-skill 时稳定选 command 展开
    for (const pushed of [
      [{ name: 'dual-item', source: 'skill' }, { name: 'dual-item', source: 'non-skill' }],
      [{ name: 'dual-item', source: 'non-skill' }, { name: 'dual-item', source: 'skill' }],
    ]) {
      expect(
        await routeSlashPrompt(CWD, 'claude', '/dual-item hi', pushed, { expandForFacts: true }),
        `dual:${JSON.stringify(pushed)}`,
      ).toEqual({ type: 'text', text: 'DUAL_CMD\n\nhi' });
    }
    // ⑧ claude `source: 'non-skill'`：拦截被遮蔽的本地 SKILL.md，同时放行合法 `.claude/commands/*.md` 展开。
    expect(
      await routeSlashPrompt(CWD, 'claude', '/dual-item hi', [{ name: 'dual-item', source: 'non-skill' }], {
        expandForFacts: true,
      }),
    ).toEqual({ type: 'text', text: 'DUAL_CMD\n\nhi' });
    const claudeShadowedDir = join(CWD, '.claude', 'skills', 'shadowed-builtin');
    mkdirSync(claudeShadowedDir, { recursive: true });
    writeFileSync(join(claudeShadowedDir, 'SKILL.md'), '---\nname: shadowed-builtin\n---\nSHADOWED_SKILL_BODY\n', 'utf8');
    try {
      expect(
        await routeSlashPrompt(CWD, 'claude', '/shadowed-builtin hi', [{ name: 'shadowed-builtin', source: 'non-skill' }], {
          expandForFacts: true,
        }),
      ).toBeNull();
    } finally {
      rmSync(claudeShadowedDir, { recursive: true, force: true });
    }
  });

  it('appendEnrichedPushed：顺序无关去重、builtin 坍缩去重、前导空白/斜杠归一化与同 scope sourceRank', async () => {
    // ① omp：无 source 与裸 skill 在前、skill: 在后：聚合引擎仅执行 /skill:<name>，最终必须保留 skill:scope-race
    const untypedFirst = await listSlashItems(CWD, 'omp', [
      { name: 'scope-race', description: 'Untyped' },
      { name: ' /scope-race', description: 'Typed skill', source: 'skill' },
      { name: 'skill:scope-race', description: 'Alias untyped' },
    ]);
    const untypedMatches = untypedFirst.filter((i) => i.name.toLowerCase().includes('scope-race'));
    expect(untypedMatches).toHaveLength(1);
    expect(untypedMatches[0]).toMatchObject({ name: 'skill:scope-race', kind: 'skill', scope: 'project', engine: 'claude' });

    // ② omp：untyped skill:X 在 typed bare X(skill) 之前：仍保留可执行形式 skill:scope-race（逆序同样一致）
    const aliasFirst = await listSlashItems(CWD, 'omp', [
      { name: 'skill:scope-race', description: 'Alias untyped' },
      { name: 'scope-race', description: 'Typed skill', source: 'skill' },
    ]);
    const aliasMatches = aliasFirst.filter((i) => i.name.toLowerCase().includes('scope-race'));
    expect(aliasMatches).toHaveLength(1);
    expect(aliasMatches[0]).toMatchObject({ name: 'skill:scope-race', kind: 'skill', scope: 'project', engine: 'claude' });

    // ②b 非聚合引擎（kimi）+ 非本地幽灵技能：untyped skill:ghost 在 typed bare ghost(skill) 之前，必须保留 typed bare ghost（直杀 pre-scan 守卫）
    const nonAggAliasFirst = await listSlashItems(CWD, 'kimi', [
      { name: 'skill:ghost-skill', description: 'Alias untyped' },
      { name: 'ghost-skill', description: 'Typed skill', source: 'skill' },
    ]);
    const ghostMatches = nonAggAliasFirst.filter((i) => i.name.toLowerCase().includes('ghost-skill'));
    expect(ghostMatches).toHaveLength(1);
    expect(ghostMatches[0]).toMatchObject({ name: 'ghost-skill', kind: 'builtin' });

    // ②c appendEnrichedPushed 对带空白/纯空白 source 做 trim（含预扫 src 与主循环 srcKind）
    const paddedMenu = await listSlashItems(CWD, 'omp', [
      { name: 'skill:probe-skill', description: 'Padded skill', source: ' skill ' },
      { name: 'skill:scope-race', description: 'Ws skill', source: '   ' },
    ]);
    expect(paddedMenu.find((i) => i.name === 'skill:probe-skill')?.kind).toBe('skill');
    expect(paddedMenu.find((i) => i.name === 'skill:scope-race')?.kind).toBe('skill');
    // 预扫 .trim()：非聚合引擎（kimi）非本地幽灵项遇到带空白 ' skill ' 仍压制无 source skill: 别名
    const paddedPreScan = await listSlashItems(CWD, 'kimi', [
      { name: 'skill:ghost-pad' },
      { name: 'ghost-pad', source: ' skill ' },
    ]);
    expect(paddedPreScan.filter((i) => i.name.includes('ghost-pad')).map((i) => i.name)).toEqual(['ghost-pad']);

    // ②d omp：非技能的 skill:foo（builtin / extension）不得压制真实的 bare { name: 'foo', source: 'skill' }（含 3 条混合重复）
    for (const nonSkillSrc of ['builtin', 'extension'] as const) {
      const mixed = await listSlashItems(CWD, 'omp', [
        { name: 'skill:probe-skill', description: 'Non-skill prefixed', source: nonSkillSrc },
        { name: 'skill:probe-skill', description: 'Shadowed untyped dup' },
        { name: 'probe-skill', description: 'Real bare skill', source: 'skill' },
      ]);
      expect(mixed.find((i) => i.name === 'skill:probe-skill')?.kind, nonSkillSrc).toBe('builtin');
      expect(mixed.find((i) => i.name === 'probe-skill')?.kind, nonSkillSrc).toBe('skill');
      expect(
        textOf(
          await routeSlashPrompt(
            CWD,
            'omp',
            '/probe-skill hi',
            [
              { name: 'skill:probe-skill', description: 'Non-skill prefixed', source: nonSkillSrc },
              { name: 'skill:probe-skill', description: 'Shadowed untyped dup' },
              { name: 'probe-skill', description: 'Real bare skill', source: 'skill' },
            ],
            { expandForFacts: true },
          ),
        ),
        nonSkillSrc,
      ).toContain(PROBE_SKILL_BODY_MARKER);
    }

    // ②e pi（skill-prefix）：非本地混合推送时同样优先保留可执行形式 skill:ghost-pi
    const piPrefixed = await listSlashItems(CWD, 'pi', [
      { name: 'skill:ghost-pi' },
      { name: 'ghost-pi', source: 'skill' },
    ]);
    expect(piPrefixed.filter((i) => i.name.includes('ghost-pi')).map(({ name, kind }) => ({ name, kind }))).toEqual([
      { name: 'skill:ghost-pi', kind: 'builtin' },
    ]);

    // ③ claude：验证 extraRoots 扫描优先 + shownSkillBare 对 skill: 别名去重
    const extraDedup = await listSlashItems(
      CWD,
      'claude',
      [
        { name: 'extra-only-skill', description: 'Untyped' },
        { name: 'skill:extra-only-skill', description: 'Typed skill', source: 'skill' },
      ],
      undefined,
      [EXTRA_ROOT],
    );
    const extraMatches = extraDedup.filter((i) => i.name.toLowerCase().includes('extra-only-skill'));
    expect(extraMatches).toHaveLength(1);
    expect(extraMatches[0]).toMatchObject({ name: 'extra-only-skill', kind: 'skill', scope: 'project', engine: 'claude' });

    // ④ 两种非技能来源坍缩成 builtin 时，按最终归类去重（杜绝重复 React key builtin:dup-b）
    const collapsed = await listSlashItems(CWD, 'omp', [
      { name: 'dup-b', description: 'Ext', source: 'extension' },
      { name: 'dup-b', description: 'Cmd', source: 'command' },
    ]);
    expect(collapsed.filter((i) => i.name === 'dup-b')).toHaveLength(1);
    expect(collapsed.find((i) => i.name === 'dup-b')?.kind).toBe('builtin');

    // ⑤ 同 scope 内 sourceRank：global generic 必须胜过 global cross-engine（删 sourceRank 比较即红）
    const globalForeignDir = join(process.env.CLAUDE_CONFIG_DIR!, 'skills', 'rank-race');
    const globalGenericDir = join(home.dir, '.agents', 'skills', 'rank-race');
    mkdirSync(globalForeignDir, { recursive: true });
    mkdirSync(globalGenericDir, { recursive: true });
    writeFileSync(join(globalForeignDir, 'SKILL.md'), '---\nname: rank-race\n---\nGLOBAL_FOREIGN_BODY\n', 'utf8');
    writeFileSync(join(globalGenericDir, 'SKILL.md'), '---\nname: rank-race\n---\nGLOBAL_GENERIC_RANK_BODY\n', 'utf8');
    try {
      const rankRoute = await routeSlashPrompt(CWD, 'omp', '/skill:rank-race hi', [{ name: 'skill:rank-race', source: 'skill' }], {
        expandForFacts: true,
      });
      expect(textOf(rankRoute)).toContain('GLOBAL_GENERIC_RANK_BODY');
      expect(textOf(rankRoute)).not.toContain('GLOBAL_FOREIGN_BODY');
    } finally {
      rmSync(globalForeignDir, { recursive: true, force: true });
      rmSync(globalGenericDir, { recursive: true, force: true });
    }
  });

  it('空文件与带空白 source：pi/antigravity/opencode/codex 边界及 dual-item 空白归一化', async () => {
    const emptySkillDir = join(CWD, '.agents', 'skills', 'empty-skill');
    const emptyCmdPath = join(CWD, '.codex', 'prompts', 'empty-local-cmd.md');
    mkdirSync(emptySkillDir, { recursive: true });
    mkdirSync(join(CWD, '.codex', 'prompts'), { recursive: true });
    writeFileSync(join(emptySkillDir, 'SKILL.md'), '---\nname: empty-skill\n---\n', 'utf8');
    writeFileSync(emptyCmdPath, '---\ndescription: empty local cmd\n---\n', 'utf8');
    try {
      expect(await routeSlashPrompt(CWD, 'pi', '/empty-skill hi', undefined, { expandForFacts: true })).toBeNull();
      // antigravity 未推送空本地技能返回 null，并经 non-control 策略保留/后置 seed
      const agyEmptyRoute = await routeSlashPrompt(CWD, 'antigravity', '/empty-skill hi', undefined, { expandForFacts: true });
      expect(agyEmptyRoute).toBeNull();
      expect(planPromptDispatch({ engine: 'antigravity', seed: 'SEED', route: agyEmptyRoute, text: '/empty-skill hi', nativeSlash: true })).toEqual({
        seedAttached: true,
        engineText: '/empty-skill hi\n\nSEED',
        route: null,
        expanded: false,
      });
      // opencode 注册表存在 source:'skill' 但本地 SKILL.md 为空时，必须回落服务端 command（不得返回 null 消费 seed）
      expect(
        await routeSlashPrompt(CWD, 'opencode', '/empty-skill hi', [{ name: 'empty-skill', source: 'skill' }], {
          expandForFacts: true,
        }),
      ).toEqual({ type: 'command', name: 'empty-skill', args: 'hi' });
      // 非原生 expandForFacts:false 时空本地命令返回 null（不发空正文）
      expect(await routeSlashPrompt(CWD, 'codex', '/empty-local-cmd hi')).toBeNull();
    } finally {
      rmSync(emptySkillDir, { recursive: true, force: true });
      rmSync(emptyCmdPath, { force: true });
    }
    // 含前导/尾随空白的 source 同样必须归一化后准入/分流（dual-item 检验 pushedSrc / registrySrc trim）。
    expect(
      textOf(
        await routeSlashPrompt(CWD, 'omp', '/skill:probe-skill hi', [{ name: 'skill:probe-skill', source: ' skill ' }], {
          expandForFacts: true,
        }),
      ),
    ).toContain(PROBE_SKILL_BODY_MARKER);
    expect(
      textOf(
        await routeSlashPrompt(CWD, 'claude', '/dual-item hi', [{ name: 'dual-item', source: ' skill ' }], {
          expandForFacts: true,
        }),
      ),
    ).toContain('DUAL_SKILL_BODY');
    expect(
      await routeSlashPrompt(CWD, 'claude', '/dual-item hi', [{ name: 'dual-item', source: ' non-skill ' }], {
        expandForFacts: true,
      }),
    ).toEqual({ type: 'text', text: 'DUAL_CMD\n\nhi' });
    expect(
      await routeSlashPrompt(CWD, 'claude', '/probe-cmd hi', [{ name: 'probe-cmd', source: ' command ' }], {
        expandForFacts: true,
      }),
    ).toBeNull();
    expect(
      await routeSlashPrompt(CWD, 'opencode', '/probe-cmd hi', [{ name: 'probe-cmd', source: ' file ' }], {
        expandForFacts: true,
      }),
    ).toEqual({ type: 'text', text: 'LOCAL hi' });
    expect(
      await routeSlashPrompt(CWD, 'opencode', '/probe-cmd hi', [{ name: 'probe-cmd', source: '   ' }], {
        expandForFacts: true,
      }),
    ).toEqual({ type: 'text', text: 'LOCAL hi' });
    // 非原生 opencode：项目 command 与全局 skill 同名（command 排在 skill 之前），带空白 source:' skill ' 仍精准选 skill 展开（直杀 registrySrc .trim()）
    const ocCmdPath = join(CWD, '.opencode', 'commands', 'dual-oc.md');
    const ocSkillDir = join(home.dir, '.config', 'opencode', 'skills', 'dual-oc');
    mkdirSync(ocSkillDir, { recursive: true });
    writeFileSync(ocCmdPath, '---\ndescription: oc cmd\n---\nOC_DUAL_CMD\n', 'utf8');
    writeFileSync(join(ocSkillDir, 'SKILL.md'), '---\nname: dual-oc\n---\nOC_DUAL_SKILL_BODY\n', 'utf8');
    try {
      expect(
        textOf(
          await routeSlashPrompt(CWD, 'opencode', '/dual-oc hi', [{ name: 'dual-oc', source: ' skill ' }], {
            expandForFacts: true,
          }),
        ),
      ).toContain('OC_DUAL_SKILL_BODY');
    } finally {
      rmSync(ocCmdPath, { force: true });
      rmSync(ocSkillDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'opencode 注册表命中但真实 .md 命令文件不可读（chmod 000）：仍回落原生 command 并记录警告，保留 seed',
    async () => {
      const brokenCmdPath = join(CWD, '.opencode', 'commands', 'unreadable-cmd.md');
      writeFileSync(brokenCmdPath, '---\ndescription: unreadable\n---\nSECRET_BODY\n', 'utf8');
      chmodSync(brokenCmdPath, 0o000);
      // 直接落盘绕过了产品侧的文件监听，显式失效扫描缓存，避免同名扫描快照跨用例串味。
      invalidateSlashScanCache();
      const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
      try {
        // 前提：该文件真实进入了 scanCommands（避免空目录占位假绿）
        const scanned = await listSlashItems(CWD, 'opencode');
        expect(scanned.find((i) => i.name === 'unreadable-cmd')).toMatchObject({ kind: 'command', path: brokenCmdPath });

        expect(
          await routeSlashPrompt(CWD, 'opencode', '/unreadable-cmd hi', [{ name: 'unreadable-cmd', source: 'file' }], {
            expandForFacts: true,
          }),
        ).toEqual({ type: 'command', name: 'unreadable-cmd', args: 'hi' });
        expect(warnSpy).toHaveBeenCalledWith(
          'slash',
          'failed to read command/skill body for expansion',
          expect.objectContaining({ path: brokenCmdPath }),
        );
      } finally {
        warnSpy.mockRestore();
        chmodSync(brokenCmdPath, 0o644);
        rmSync(brokenCmdPath, { force: true });
      }
    },
  );

  it('OMP / appendEnrichedPushed：项目级恒优先于全局级（不得被全局 generic 覆盖）', async () => {
    const items = await listSlashItems(CWD, 'omp', [{ name: 'skill:scope-race', source: 'skill' }]);
    const item = items.find((i) => i.name === 'skill:scope-race');
    expect(item).toMatchObject({ kind: 'skill', scope: 'project', engine: 'claude' });

    const route = await routeSlashPrompt(CWD, 'omp', '/skill:scope-race hi', [{ name: 'skill:scope-race', source: 'skill' }], {
      expandForFacts: true,
    });
    expect(textOf(route)).toContain('PROJECT_CLAUDE_BODY');
    expect(textOf(route)).not.toContain('GLOBAL_GENERIC_BODY');
  });

  it('source: skill 也不能让跨引擎或当前引擎不可见的技能正文准入', async () => {
    expect(
      await routeSlashPrompt(CWD, 'kimi', '/foreign-skill hi', [{ name: 'foreign-skill', source: 'skill' }], {
        expandForFacts: true,
      }),
    ).toBeNull();
    expect(
      await routeSlashPrompt(CWD, 'claude', '/generic-hidden-skill hi', [{ name: 'generic-hidden-skill', source: 'skill' }], {
        expandForFacts: true,
      }),
    ).toBeNull();
    // opencode 的 listSlashItems 可见性隔离保证跨引擎 .claude/skills 不会进入候选，仍走 U1 原生 command。
    expect(
      await routeSlashPrompt(CWD, 'opencode', '/foreign-skill hi', [{ name: 'foreign-skill', source: 'skill' }], {
        expandForFacts: true,
      }),
    ).toEqual({ type: 'command', name: 'foreign-skill', args: 'hi' });
  });

  it('opencode：source: command 的本地同名命令仍走原生 command（不附带 path）并保留 seed；无 source 暖目录仍展开', async () => {
    const pushed = [{ name: 'probe-cmd', source: 'command' }];
    const route = await routeSlashPrompt(CWD, 'opencode', '/probe-cmd hi', pushed, { expandForFacts: true });
    expect(route).toEqual({ type: 'command', name: 'probe-cmd', args: 'hi' });
    const plan = planPromptDispatch({ engine: 'opencode', seed: 'SEED', route, text: '/probe-cmd hi', nativeSlash: false });
    expect(plan.seedAttached).toBe(false);
    expect(plan.route).toEqual(route);

    // opencode v2.1.3 真实暖目录无 source 时，本地命令模板仍按客户端展开
    expect(await routeSlashPrompt(CWD, 'opencode', '/probe-cmd hi', [{ name: 'probe-cmd' }], { expandForFacts: true })).toEqual({
      type: 'text',
      text: 'LOCAL hi',
    });
  });

  it('opencode / dsh 真实 wire（注册表仅含无关命令）下本地技能仍全文展开', async () => {
    const expanded = buildSkillExpansionText(SKILL_PATH, PROBE_SKILL_BODY, 'hi');
    for (const engine of ['opencode', 'dsh'] as const) {
      expect(
        await routeSlashPrompt(CWD, engine, '/probe-skill hi', [{ name: 'unrelated-cmd' }], { expandForFacts: true }),
        engine,
      ).toEqual({ type: 'text', text: expanded });
    }
  });

  it('codex：commandCatalog/nativeSlashCommand unsupported 时忽略注册表，仍展开本地 prompt 模板', async () => {
    expect(
      await routeSlashPrompt(CWD, 'codex', '/probe-cmd hi', [{ name: 'probe-cmd', source: 'command' }], { expandForFacts: true }),
    ).toEqual({ type: 'text', text: 'CODEX_LOCAL hi' });
  });

  it('全部 5 个原生引擎：未推送的控制命令同名本地技能（/compact）永不劫持且保留 seed', async () => {
    for (const engine of ['antigravity', 'kimi', 'pi', 'claude', 'omp'] as const) {
      const route = await routeSlashPrompt(CWD, engine, '/compact', undefined, { expandForFacts: true });
      expect(route, engine).toBeNull();
      const plan = planPromptDispatch({ engine, seed: 'SEED', route, text: '/compact', nativeSlash: true });
      expect(plan, engine).toEqual({ seedAttached: false, engineText: '/compact', route: null, expanded: false });
    }
  });

  it('antigravity：/skill:compact 不得误配内建 { name: compact }，有本地技能时走用户前置展开', async () => {
    const route = await routeSlashPrompt(CWD, 'antigravity', '/skill:compact', [{ name: 'compact' }], { expandForFacts: true });
    expect(textOf(route)).toContain('COMPACT_SKILL');
    const plan = planPromptDispatch({ engine: 'antigravity', seed: 'SEED', route, text: '/skill:compact', nativeSlash: true });
    expect(plan.seedAttached).toBe(true);
    expect(plan.engineText.endsWith('\n\nSEED')).toBe(true);
  });

  it('Unicode 中文名与下划线开头技能（/提交文档、/_draft）同样全文展开', async () => {
    expect(textOf(await routeSlashPrompt(CWD, 'kimi', '/提交文档 补充', [{ name: '提交文档' }], { expandForFacts: true }))).toContain(
      'CN_SKILL_BODY',
    );
    expect(textOf(await routeSlashPrompt(CWD, 'kimi', '/_draft', [{ name: '_draft' }], { expandForFacts: true }))).toContain(
      'UNDERSCORE_SKILL_BODY',
    );
  });

  it('kimi：专属顶层平铺 .md 技能展开；中间子目录 generic 受 narrowProjectGenericToGitRoot 拦截', async () => {
    expect(textOf(await routeSlashPrompt(CWD, 'kimi', '/flat-kimi hi', [{ name: 'flat-kimi' }], { expandForFacts: true }))).toContain(
      'FLAT_KIMI_BODY',
    );
    expect(
      await routeSlashPrompt(join(CWD, 'nested'), 'kimi', '/mid-only hi', [{ name: 'mid-only' }], { expandForFacts: true }),
    ).toBeNull();
  });

  it('pi：未推送 /skill:probe-skill 与裸名 /probe-skill 在 expandForFacts 时均全文展开', async () => {
    const expanded = buildSkillExpansionText(SKILL_PATH, PROBE_SKILL_BODY, 'hi');
    expect(await routeSlashPrompt(CWD, 'pi', '/skill:probe-skill hi', undefined, { expandForFacts: true })).toEqual({
      type: 'text',
      text: expanded,
    });
    expect(await routeSlashPrompt(CWD, 'pi', '/probe-skill hi', undefined, { expandForFacts: true })).toEqual({
      type: 'text',
      text: expanded,
    });
  });

  it('claude：冒号命名空间命令、额外工作区根技能、同名 skill/command 精准匹配与空正文保护', async () => {
    expect(await routeSlashPrompt(CWD, 'claude', '/ns:cmd hi', [{ name: 'ns:cmd' }], { expandForFacts: true })).toEqual({
      type: 'text',
      text: 'NS_CMD hi',
    });
    expect(
      textOf(
        await routeSlashPrompt(CWD, 'claude', '/extra-only-skill hi', [{ name: 'extra-only-skill', source: 'skill' }], {
          expandForFacts: true,
          extraRoots: [EXTRA_ROOT],
        }),
      ),
    ).toContain('EXTRA_ROOT_SKILL_BODY');
    expect(
      textOf(
        await routeSlashPrompt(CWD, 'claude', '/dual-item hi', [{ name: 'dual-item', source: 'skill' }], {
          expandForFacts: true,
        }),
      ),
    ).toContain('DUAL_SKILL_BODY');
    // 空正文无参或带参命令均不得返回空/残缺 text 并误消费 seed
    expect(await routeSlashPrompt(CWD, 'claude', '/empty-cmd', [{ name: 'empty-cmd' }], { expandForFacts: true })).toBeNull();
    expect(await routeSlashPrompt(CWD, 'claude', '/empty-cmd hi', [{ name: 'empty-cmd' }], { expandForFacts: true })).toBeNull();
    expect(substituteArgs('', 'hi')).toBe('hi');
  });

  it('substituteArgs：单遍替换防止用户输入里的 $1 被二次篡改', () => {
    expect(substituteArgs('LOCAL $ARGUMENTS', 'fix $100 bug')).toBe('LOCAL fix $100 bug');
    expect(substituteArgs('$1 -> $2 ($ARGUMENTS)', 'a b')).toBe('a -> b (a b)');
  });

  it('kimi：/skill:<name> 别名与裸名共用同一全文展开', async () => {
    const pushed = [{ name: 'probe-skill', description: 'Probe skill' }];
    const route = await routeSlashPrompt(CWD, 'kimi', '/skill:probe-skill hi', pushed, { expandForFacts: true });
    const expanded = buildSkillExpansionText(SKILL_PATH, PROBE_SKILL_BODY, 'hi');
    expect(route).toEqual({ type: 'text', text: expanded });
    const plan = planPromptDispatch({ engine: 'kimi', seed: 'SEED', route, text: '/skill:probe-skill hi', nativeSlash: true });
    expect(plan).toEqual({ seedAttached: true, engineText: `SEED\n\n${expanded}`, route: null, expanded: true });
  });

  it('antigravity：未推送的本地文件型技能走客户端展开，且当前任务前置（SEED_USER_FIRST）', async () => {
    const route = await routeSlashPrompt(CWD, 'antigravity', '/probe-skill hi', undefined, { expandForFacts: true });
    const expanded = buildSkillExpansionText(SKILL_PATH, PROBE_SKILL_BODY, 'hi');
    expect(route).toEqual({ type: 'text', text: expanded });
    const plan = planPromptDispatch({ engine: 'antigravity', seed: 'SEED', route, text: '/probe-skill hi', nativeSlash: true });
    expect(plan).toEqual({ seedAttached: true, engineText: `${expanded}\n\nSEED`, route: null, expanded: true });
  });

  it.each(['claude', 'kimi', 'omp', 'antigravity', 'pi'] as const)('%s：无 seed 时原生注册表技能仍逐字透传', async (engine) => {
    const skillName = engine === 'omp' || engine === 'pi' ? 'skill:probe-skill' : 'probe-skill';
    const route = await routeSlashPrompt(CWD, engine, `/${skillName} hi`, [{ name: skillName, description: 'Probe skill' }]);
    expect(route).toBeNull();
  });

  it.each(['claude', 'kimi', 'omp', 'antigravity', 'pi'] as const)('%s：控制命令保留 seed', async (engine) => {
    const route = await routeSlashPrompt(CWD, engine, '/compact', [{ name: 'compact', description: 'Compact' }], {
      expandForFacts: true,
    });
    expect(route).toBeNull();
    const plan = planPromptDispatch({ engine, seed: 'SEED', route, text: '/compact', nativeSlash: true });
    expect(plan).toEqual({ seedAttached: false, engineText: '/compact', route: null, expanded: false });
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
