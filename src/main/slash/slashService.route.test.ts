/**
 * slashService 发送侧路由 · 引擎命令注册表（U1）—— 回归「引擎命令被当普通文本发给模型」
 * 这条静默失效。
 *
 * 背景：dsh 会话里用户在斜杠菜单选中的引擎命令（`kind='builtin'`，来自
 * `commands/list` 推送）在发送侧必须派发 `commands/execute`。旧实现只查本地文件型
 * 条目（dsh 没有任何 prompts/commands 扫描根）→ 查不到就 `return null` → 命令原文
 * 被当用户消息发给模型（用户以为命令执行了，实际什么都没发生）。
 *
 * 判定走能力面单一真源（契约 311）：`nativeSlashCommand: native` 的引擎才有注册表
 * 兜底通道 —— 本文件同时给出「不支持者不得路由」的反例。
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { listSlashItems, planPromptDispatch, routeSlashPrompt } from './slashService';

// slashService 顶层 import electron 的 app（托管根/内置缓存路径）。测试不触碰
// 这两条路径，给个最小桩即可（与 slashService.multiRoot.test.ts 同款）。
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
// homedir 也必须钉住：引擎全局命令根（~/.config/opencode/{command,commands}）在真实家目录
// 上可能真有同名命令文件，会让「本地同名命令」用例的因果不可证。改指 fixture 临时目录。
const home = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:os')>()), homedir: () => home.dir }));

let FX = '';

/** 注册表命令名取不可能与真实本地文件撞名的样本。 */
const FEEDBACK = { name: 'u1feedback', description: 'Send feedback' };

beforeAll(() => {
  FX = mkdtempSync(join(tmpdir(), 'slash-route-'));
  state.dir = join(FX, 'userdata');
  home.dir = join(FX, 'home');
  mkdirSync(join(FX, 'cwd', '.git'), { recursive: true });
  mkdirSync(home.dir, { recursive: true });
});

afterAll(() => {
  if (FX) rmSync(FX, { recursive: true, force: true });
});
afterEach(() => vi.unstubAllGlobals());

describe('routeSlashPrompt · dsh 走命令注册表（不再当文本发）', () => {
  it('★ 注册表命中的命令 → {type:"command"}（派发 commands/execute）', async () => {
    const route = await routeSlashPrompt(join(FX, 'cwd'), 'dsh', '/u1feedback 菜单是空的', [FEEDBACK]);
    expect(route).toEqual({ type: 'command', name: 'u1feedback', args: '菜单是空的' });
  });

  it('★ 正对照：dsh 的本地扫描确实一无所获（证明命中来自注册表，不是文件扫描）', async () => {
    // 这条是上一条的因果证据：若将来给 dsh 加了扫描根，此断言先红，提醒复核上面那条
    // 究竟命中哪条通道。
    expect(await listSlashItems(join(FX, 'cwd'), 'dsh')).toEqual([]);
  });

  it('用户大小写不同也命中（按小写比对），派发用注册表权威拼写', async () => {
    const route = await routeSlashPrompt(join(FX, 'cwd'), 'dsh', '/U1Feedback hi', [FEEDBACK]);
    expect(route).toEqual({ type: 'command', name: 'u1feedback', args: 'hi' });
  });

  it('注册表里没有这个名字 → null（保持「原样透传」既有语义，不误吞用户文本）', async () => {
    const route = await routeSlashPrompt(join(FX, 'cwd'), 'dsh', '/u1feedback hi', []);
    expect(route).toBeNull();
  });

  it('本端尚未拿到注册表（engineCommands undefined）→ null（可退化为文本，不得猜命令）', async () => {
    expect(await routeSlashPrompt(join(FX, 'cwd'), 'dsh', '/u1feedback hi')).toBeNull();
  });

  it('★ 能力门（非硬编码引擎名）：声明 unsupported 的 codex 即便命中注册表也不路由', async () => {
    // codex 的 nativeSlashCommand 声明是 unsupported（它走 promptSkill 通道）——
    // 若有人把这条判据写成「engine === 'dsh'」之外的白名单，本断言会先红。
    const route = await routeSlashPrompt(join(FX, 'cwd'), 'codex', '/u1feedback hi', [FEEDBACK]);
    expect(route).toBeNull();
  });

  it('同一条判据覆盖同为 native 的 opencode（注册表兜底不是 dsh 专属）', async () => {
    const route = await routeSlashPrompt(join(FX, 'cwd'), 'opencode', '/u1feedback hi', [FEEDBACK]);
    expect(route).toEqual({ type: 'command', name: 'u1feedback', args: 'hi' });
  });

  it('引擎自解析斜杠的通道（claude/kimi/omp）仍原样透传，不受注册表影响', async () => {
    // omp 由引擎自解析斜杠命令（available_commands_update 即自解析证据）——
    // 若有人只按「老三家」写死透传名单，本循环对 omp 先红。
    for (const engine of ['claude', 'kimi', 'omp'] as const) {
      expect(await routeSlashPrompt(join(FX, 'cwd'), engine, '/u1feedback hi', [FEEDBACK]), engine).toBeNull();
    }
  });

  it('非斜杠文本 / 非命令行文本不进入命令路由', async () => {
    expect(await routeSlashPrompt(join(FX, 'cwd'), 'dsh', '你好', [FEEDBACK])).toBeNull();
    expect(await routeSlashPrompt(join(FX, 'cwd'), 'dsh', '/u1 feedback', [FEEDBACK])).toBeNull();
  });
});

/**
 * 同名抢占次序（U1 收口）：引擎注册表**优先于同名通用技能**。
 * `visible()` 对 dsh 放行 `engine==='generic'`，所以 `~/.agents/skills/feedback/SKILL.md`
 * （或项目级 `.agents/skills`）存在时，旧次序的 `items.find` 先命中该通用技能 →
 * `/feedback` 被路由成「读技能文件」文本，永远进不了 `commands/execute`。
 */
describe('routeSlashPrompt · 注册表 vs 同名通用技能（抢占次序）', () => {
  let SKILLCWD = '';
  let CODEXCWD = '';

  beforeAll(() => {
    // ① dsh：只有通用技能与本注册表项同名（dsh 无 prompts/commands 扫描根）。
    SKILLCWD = join(FX, 'cwd-skill');
    mkdirSync(join(SKILLCWD, '.git'), { recursive: true });
    mkdirSync(join(SKILLCWD, '.agents', 'skills', 'u1feedback'), { recursive: true });
    writeFileSync(
      join(SKILLCWD, '.agents', 'skills', 'u1feedback', 'SKILL.md'),
      '---\nname: u1feedback\ndescription: generic skill with the same name\n---\nbody\n',
      'utf8',
    );
    // ② codex：本地**文件型命令**与「注册表」项同名（codex 的 commandCatalog 是 unsupported）。
    CODEXCWD = join(FX, 'cwd-codex');
    mkdirSync(join(CODEXCWD, '.git'), { recursive: true });
    mkdirSync(join(CODEXCWD, '.codex', 'prompts'), { recursive: true });
    writeFileSync(join(CODEXCWD, '.codex', 'prompts', 'u1feedback.md'), '---\ndescription: local codex prompt\n---\nLOCAL $ARGUMENTS\n', 'utf8');
  });

  it('★ dsh：同名通用技能存在时仍派发注册表命令（旧次序会路由成技能文本）', async () => {
    // 因果证据：这条通用技能确实对 dsh 可见（否则下面那条命中的是「无本地项」路径）。
    expect((await listSlashItems(SKILLCWD, 'dsh')).map((i) => i.name)).toContain('u1feedback');
    const route = await routeSlashPrompt(SKILLCWD, 'dsh', '/u1feedback hi', [FEEDBACK]);
    expect(route).toEqual({ type: 'command', name: 'u1feedback', args: 'hi' });
  });

  it('★ codex：commandCatalog 为 unsupported，本地文件型命令的既有路由结果不变', async () => {
    expect((await listSlashItems(CODEXCWD, 'codex')).map((i) => i.name)).toContain('u1feedback');
    // 仍是「读本地模板 + $ARGUMENTS 代入」的文本路由——不被注册表抢占。
    expect(await routeSlashPrompt(CODEXCWD, 'codex', '/u1feedback hi', [FEEDBACK])).toEqual({
      type: 'text',
      text: 'LOCAL hi',
    });
  });

  it('★ opencode：同名通用技能存在时仍派发注册表命令（旧次序会变成 {path, skill:true}）', async () => {
    // `visible()` 同样对 opencode 放行 generic 技能（它只挡 claude / 收窄 kimi / 隐藏 omp），
    // 且 opencode 的 commandCatalog 与 nativeSlashCommand 都是 native → 注册表抢占同样生效。
    // 若有人把抢占判据写成 dsh 专属，本用例先红。**cc/kimi/omp/codex 的既有结果不受本用例影响**
    // （上方 dsh / codex 两条与「引擎自解析」那条共同覆盖）。
    const OC_SKILLCWD = join(FX, 'cwd-oc-skill');
    mkdirSync(join(OC_SKILLCWD, '.git'), { recursive: true });
    mkdirSync(join(OC_SKILLCWD, '.agents', 'skills', 'u1feedback'), { recursive: true });
    writeFileSync(
      join(OC_SKILLCWD, '.agents', 'skills', 'u1feedback', 'SKILL.md'),
      '---\nname: u1feedback\ndescription: generic skill with the same name\n---\nbody\n',
      'utf8',
    );
    // 因果证据：这条通用技能确实对 opencode 可见（否则命中的是「无本地项」路径，
    // 本用例就退化成与 dsh 那条同形、证明不了抢占）。
    expect((await listSlashItems(OC_SKILLCWD, 'opencode')).map((i) => i.name)).toContain('u1feedback');
    // 旧次序（注册表不抢占）会先命中本地技能 → {type:'command', name, args, path, skill:true}。
    expect(await routeSlashPrompt(OC_SKILLCWD, 'opencode', '/u1feedback hi', [FEEDBACK])).toEqual({
      type: 'command',
      name: 'u1feedback',
      args: 'hi',
    });
  });
});

/**
 * 抢占次序的**另一支**（契约 203 对拍锚点）：opencode 的本地**文件型命令**
 * （`kind==='command'`）与同名注册表项并存时必须**不被抢占** —— 它的路由带 `path`，
 * 是「服务端清单缺项时客户端读源文件展开」的兜底；注册表项本就来自同一个服务端清单，
 * 命中即无需降级。若有人把上面那条抢占判据写成「注册表命中一律优先」（砍掉
 * `item.kind !== 'command'` 前提），本用例先红，且 opencode 的路径兜底通道整体失效。
 *
 * 同名对拍：claude/kimi/omp（引擎自解析）、codex（本地命令 → 读模板文本）的既有路由
 * 结果逐条钉死，防这次守卫改动顺手改了别家。
 */
describe('routeSlashPrompt · 本地文件型命令优先于同名注册表项（opencode path 兜底）', () => {
  /** 同名样本同时落成 opencode 本地命令文件与注册表项（清单里点它必然同名）。 */
  const NAME = 'u1oclocal';
  /** claude 的引擎内置斜杠缓存（来自 init）—— 两条 must-hit 断言都要它非空才有意义。 */
  let cachePath = '';

  beforeAll(() => {
    // ① opencode：项目级 `.opencode/commands/<name>.md`（scanCommands 触发名剥 .md）。
    const cwd = join(FX, 'cwd-oc-local');
    mkdirSync(join(cwd, '.git'), { recursive: true });
    mkdirSync(join(cwd, '.opencode', 'commands'), { recursive: true });
    writeFileSync(join(cwd, '.opencode', 'commands', `${NAME}.md`), '---\ndescription: local opencode command\n---\nLOCAL $ARGUMENTS\n', 'utf8');
    // ② 同名注册表项：opencode 是 native，故只有「本地文件型命令优先」这一条拦得住它。
    // ③ codex：本地文件型命令 + 同名注册表项（commandCatalog unsupported）→ 文本路由不变。
    const codexCwd = join(FX, 'cwd-codex-same');
    mkdirSync(join(codexCwd, '.git'), { recursive: true });
    mkdirSync(join(codexCwd, '.codex', 'prompts'), { recursive: true });
    writeFileSync(join(codexCwd, '.codex', 'prompts', `${NAME}.md`), '---\ndescription: local codex prompt\n---\nLOCAL $ARGUMENTS\n', 'utf8');
    // ④ claude / kimi 的**全局命令根**也放同名文件（扫描得到 → 仍是 null，证明「自解析引擎原样透传」）。
    mkdirSync(join(home.dir, '.claude', 'commands'), { recursive: true });
    writeFileSync(join(home.dir, '.claude', 'commands', `${NAME}.md`), '---\ndescription: local claude command\n---\nLOCAL $ARGUMENTS\n', 'utf8');
    mkdirSync(join(home.dir, '.config', 'opencode', 'commands'), { recursive: true });
    writeFileSync(join(home.dir, '.config', 'opencode', 'commands', `${NAME}.md`), '---\ndescription: home opencode command\n---\nLOCAL $ARGUMENTS\n', 'utf8');
    // ⑤ claude 的内置斜杠缓存（顶层 import app 的 userData 路径）—— 让「claude 的原生
    //    命令确实可见」也有 must-hit：否则 `return null` 可能只因扫描为空而恒真（瞎绿）。
    cachePath = join(state.dir, 'claude-slash-cache.json');
    mkdirSync(state.dir, { recursive: true });
    writeFileSync(cachePath, JSON.stringify([{ name: NAME, description: 'claude builtin', kind: 'command' }]), 'utf8');
  });

  beforeEach(() => {
    // 缓存是进程级模块态，逐条重建（与 beforeAll 写盘同一内容）。
    writeFileSync(cachePath, JSON.stringify([{ name: NAME, description: 'claude builtin', kind: 'command' }]), 'utf8');
  });

  const entry = (): { name: string; description: string }[] => [{ name: NAME, description: 'registry entry with the same name' }];

  it('★ 对拍 must-hit：本地命令项确实被扫到（命令文件名 = 触发名，注册表项同名同拼写）', async () => {
    const items = await listSlashItems(join(FX, 'cwd-oc-local'), 'opencode');
    expect(items.map((i) => `${i.kind}:${i.name}`)).toContain(`command:${NAME}`);
    // 注册表项与本地项**完全同名**，抢占判据只差 `item.kind` 这一个前提。
    expect(entry()[0]!.name.toLowerCase()).toBe(NAME.toLowerCase());
    // claude 内置缓存也必须真的可读（下方 claude 那条断言的意义所在）。
    expect((await listSlashItems(join(FX, 'cwd-oc-local'), 'claude')).map((i) => i.name)).toContain(NAME);
  });

  it('★ opencode：同名注册表项不得抢占本地文件型命令 → 仍返回带 path 的路由', async () => {
    const route = await routeSlashPrompt(join(FX, 'cwd-oc-local'), 'opencode', `/${NAME} hi`, entry());
    // path 是本用例的判据主体：旧实现（本地命令分支不查注册表）与本改动的正确出口都带它，
    // 被抢占的出口是 `{type:'command', name, args}`（无 path）→ toMatchObject 只钉带 path。
    expect(route).toMatchObject({ type: 'command', name: NAME, args: 'hi' });
    expect((route as { path?: string }).path).toBe(join(FX, 'cwd-oc-local', '.opencode', 'commands', `${NAME}.md`));
  });

  it('★ codex：同名注册表项不改变本地命令的既有文本路由（读模板 + $ARGUMENTS）', async () => {
    expect(await routeSlashPrompt(join(FX, 'cwd-codex-same'), 'codex', `/${NAME} hi`, entry())).toEqual({
      type: 'text',
      text: 'LOCAL hi',
    });
  });

  it('★ claude/kimi/omp：自解析引擎的命令仍原样透传（本地文件存在也不路由）', async () => {
    for (const engine of ['claude', 'kimi', 'omp'] as const) {
      expect(await routeSlashPrompt(join(FX, 'cwd-oc-local'), engine, `/${NAME} hi`, entry()), engine).toBeNull();
    }
  });
});

/**
 * 能力面路由的逐引擎行为钉死（`:516/:521` 换面判定后的长期守卫）。
 *
 * 判据全部走 `capabilityOf(engine, 'nativeSlashCommand' | 'nativeSkillPrompt')`
 * 单一真源（契约 311）；本组把每个引擎的**实际出口**逐条钉死，防未来某引擎
 * 声明面变化时静默改路由。
 */
describe('routeSlashPrompt · 能力面逐引擎行为钉死', () => {
  /** 本组自建的同名样本（不依赖其它 describe 的 fixture，避免执行顺序耦合）。 */
  const OC_LOCAL = 'u1ocface';
  let prevCodexHome: string | undefined;

  beforeAll(() => {
    // ① opencode 本地文件型命令（项目级 `.opencode/commands/<name>.md`）。
    const ocCwd = join(FX, 'cwd-oc-face');
    mkdirSync(join(ocCwd, '.git'), { recursive: true });
    mkdirSync(join(ocCwd, '.opencode', 'commands'), { recursive: true });
    writeFileSync(
      join(ocCwd, '.opencode', 'commands', `${OC_LOCAL}.md`),
      '---\ndescription: local opencode command\n---\nLOCAL $ARGUMENTS\n',
      'utf8',
    );
    // ② codex 的全局技能根 = `$CODEX_HOME/skills`（缺省 ~/.codex）；钉到 fixture 家目录，
    // 防真实家目录里的同名技能让用例因果不可证。
    prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = join(home.dir, '.codex');
    mkdirSync(join(home.dir, '.codex', 'skills', 'u1codeskill'), { recursive: true });
    writeFileSync(
      join(home.dir, '.codex', 'skills', 'u1codeskill', 'SKILL.md'),
      '---\nname: u1codeskill\ndescription: codex native skill\n---\nbody\n',
      'utf8',
    );
  });

  afterAll(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  });

  it('★ opencode：本地文件型命令无注册表项时仍走 nativeSlashCommand 面派发（带 path）', async () => {
    // 注册表为空 → 排除「注册表抢占」这条通道；命中只能来自本地命令分支的
    // `nativeSlashCommand: native` 判定（声明 unsupported 的 codex 在下方走文本路由）。
    const route = await routeSlashPrompt(join(FX, 'cwd-oc-face'), 'opencode', `/${OC_LOCAL} hi`, []);
    expect(route).toMatchObject({ type: 'command', name: OC_LOCAL, args: 'hi' });
    expect((route as { path?: string }).path).toBe(join(FX, 'cwd-oc-face', '.opencode', 'commands', `${OC_LOCAL}.md`));
  });

  it('★ codex：技能经 nativeSkillPrompt 面走原生注入（{type:"skill"}，不是读文件文本）', async () => {
    const cwd = join(FX, 'cwd-codex-skill');
    mkdirSync(join(cwd, '.git'), { recursive: true });
    // must-hit：技能确实被扫到（否则 return null 可能只因扫描为空而恒真）。
    expect((await listSlashItems(cwd, 'codex')).map((i) => `${i.kind}:${i.name}`)).toContain('skill:u1codeskill');
    expect(await routeSlashPrompt(cwd, 'codex', '/u1codeskill hi')).toEqual({
      type: 'skill',
      name: 'u1codeskill',
      path: join(home.dir, '.codex', 'skills', 'u1codeskill', 'SKILL.md'),
      args: 'hi',
    });
  });

  it('★ dsh：注册表命中路径不变（无本地扫描根时只认 commands/list）', async () => {
    expect(await listSlashItems(join(FX, 'cwd'), 'dsh')).toEqual([]);
    expect(await routeSlashPrompt(join(FX, 'cwd'), 'dsh', '/u1feedback hi', [FEEDBACK])).toEqual({
      type: 'command',
      name: 'u1feedback',
      args: 'hi',
    });
  });

  it('★ 源码断言：两处判据必须走 capabilityOf 面（退回硬编码引擎名即红）', () => {
    const src = readFileSync(join(process.cwd(), 'src/main/slash/slashService.ts'), 'utf8');
    expect(src, 'nativeSlashCommand 面调用缺失').toContain("capabilityOf(engine, 'nativeSlashCommand')");
    expect(src, 'nativeSkillPrompt 面调用缺失').toContain("capabilityOf(engine, 'nativeSkillPrompt')");
    // 可失败性自检：把面调用换成硬编码形态后，同一判据必须不再命中。
    const regressed = src
      .replaceAll("capabilityOf(engine, 'nativeSlashCommand')", "engine === 'dsh'")
      .replaceAll("capabilityOf(engine, 'nativeSkillPrompt')", "engine === 'codex'");
    expect(regressed, '可失败性自检失效').not.toContain("capabilityOf(engine, 'nativeSlashCommand')");
    expect(regressed, '可失败性自检失效').not.toContain("capabilityOf(engine, 'nativeSkillPrompt')");
  });
});


/**
 * Pi（native slash）· 应用扫描项必须走客户端原生通道（R3 P1-2）。
 *
 * Pi 自己只加载 `~/.pi/agent/skills` / 项目 `.pi`；应用扫描到的 generic 技能不在它的
 * 目录里 → 裸 `/skill:name` 会被当普通文本。路由层必须把这类**应用项**交给
 * `promptSkill`（目录命中走原生、缺席读文件），引擎自己的命令才透传。
 */
describe('routeSlashPrompt · Pi 应用扫描项 vs 引擎自有命令', () => {
  let PI_CWD = '';
  beforeAll(() => {
    PI_CWD = join(FX, 'cwd-pi');
    mkdirSync(join(PI_CWD, '.agents', 'skills', 'pi-skill'), { recursive: true });
    writeFileSync(
      join(PI_CWD, '.agents', 'skills', 'pi-skill', 'SKILL.md'),
      '---\nname: pi-skill\ndescription: app skill\n---\nbody\n',
      'utf8',
    );
  });

  it('★ 应用 generic 技能 → {type:"skill"}（promptSkill 通道，不是裸 /skill: 文本）', async () => {
    const route = await routeSlashPrompt(PI_CWD, 'pi', '/pi-skill hello');
    expect(route).toMatchObject({ type: 'skill', name: 'pi-skill', args: 'hello' });
    expect(route && 'path' in route ? route.path : '').toContain('pi-skill');
  });

  it('引擎自己的命令（在 commands.update 目录里）→ null 原样透传（引擎展开）', async () => {
    expect(await routeSlashPrompt(PI_CWD, 'pi', '/pi-skill hello', [{ name: 'pi-skill' }])).toBeNull();
  });

  it('应用扫描无此名 → null（不误吞引擎私有命令/用户文本）', async () => {
    expect(await routeSlashPrompt(PI_CWD, 'pi', '/engine-only hello')).toBeNull();
  });

  it('★ 对照：claude/kimi/omp 的同类 generic 技能仍透传（无客户端原生技能通道）', async () => {
    for (const engine of ['claude', 'kimi', 'omp'] as const) {
      expect(await routeSlashPrompt(PI_CWD, engine, '/pi-skill hello'), engine).toBeNull();
    }
  });

  it('★ planPromptDispatch：native 引擎命中 route 时优先消费 route（不透传丢掉）', () => {
    const route = { type: 'skill' as const, name: 'pi-skill', path: '/x/SKILL.md', args: 'hi' };
    const plan = planPromptDispatch({ engine: 'pi', seed: undefined, route, text: '/pi-skill hi', nativeSlash: true });
    expect(plan.route).toEqual(route);
    expect(plan.engineText).toBe('/pi-skill hi');
    // 无 route（引擎自有命令）→ 原生透传。
    const passthrough = planPromptDispatch({ engine: 'pi', seed: undefined, route: null, text: '/engine-only hi', nativeSlash: true });
    expect(passthrough.route).toBeNull();
    expect(passthrough.engineText).toBe('/engine-only hi');
  });
});

/**
 * native 斜杠 + 待投递 seed（`expandForFacts`）的语义钉板（R4 P2-2）。
 *
 * 契约 471 两句的分工：
 *  1. 「有事实或待投递 seed 时技能与本地模板命令必须客户端**全文**展开」——
 *     seed 是下一条消息的上下文，原生 args 承载不了；不展开则该轮既无技能正文、
 *     也没有 seed 可投递（`/app-skill` 对 claude/kimi 是引擎不认识的裸文本）。
 *  2. 「原生斜杠（claude/kimi/omp）不得加任何前缀」—— 指**事实块**不得前置到
 *     引擎自有命令之前（该轮无事实登记为已知 gap），不是禁止技能展开。
 *
 * 因此本组钉死：**引擎推送目录里的命令**即便有 seed 仍透传（引擎展开）；**应用扫描项**
 * （引擎自己没加载、推送目录里也没有）有 seed 时改为客户端全文展开，seed 随同一条
 * 载荷投递。无 seed 时应用项仍透传 —— 能力面 unsupported（claude/kimi 无 promptSkill
 * / command 通道），既有行为不变。
 */
describe('routeSlashPrompt · native 斜杠 + 待投递 seed（契约 471 的技能全文展开）', () => {
  let CC_CWD = '';
  const CC_SKILL = 'cc-seed-skill';
  const CC_CMD = 'cc-seed-cmd';
  const KIMI_SKILL = 'kimi-seed-skill';

  beforeAll(() => {
    CC_CWD = join(FX, 'cwd-native-seed');
    mkdirSync(join(CC_CWD, '.git'), { recursive: true });
    // claude 项目级应用项（引擎未推送 → 推送目录查不到）
    mkdirSync(join(CC_CWD, '.claude', 'skills', CC_SKILL), { recursive: true });
    writeFileSync(
      join(CC_CWD, '.claude', 'skills', CC_SKILL, 'SKILL.md'),
      '---\nname: cc-seed-skill\ndescription: app skill\n---\nCC_SKILL_BODY_MARKER\n',
      'utf8',
    );
    mkdirSync(join(CC_CWD, '.claude', 'commands'), { recursive: true });
    writeFileSync(
      join(CC_CWD, '.claude', 'commands', `${CC_CMD}.md`),
      '---\ndescription: app command\n---\nCC_CMD_BODY_MARKER $ARGUMENTS\n',
      'utf8',
    );
    // kimi 的 generic 技能（git 根单级可见）
    mkdirSync(join(CC_CWD, '.agents', 'skills', KIMI_SKILL), { recursive: true });
    writeFileSync(
      join(CC_CWD, '.agents', 'skills', KIMI_SKILL, 'SKILL.md'),
      '---\nname: kimi-seed-skill\ndescription: app skill\n---\nKIMI_SKILL_BODY_MARKER\n',
      'utf8',
    );
  });

  it('★ 前置：无 seed 时应用项仍透传（能力面 unsupported，既有行为不变）', async () => {
    expect(await routeSlashPrompt(CC_CWD, 'claude', `/${CC_SKILL} hi`)).toBeNull();
    expect(await routeSlashPrompt(CC_CWD, 'claude', `/${CC_CMD} hi`)).toBeNull();
    expect(await routeSlashPrompt(CC_CWD, 'kimi', `/${KIMI_SKILL} hi`)).toBeNull();
  });

  it('★ 有 seed 时 claude 应用技能 → 客户端全文展开（不是裸 /命令 透传）', async () => {
    const route = await routeSlashPrompt(CC_CWD, 'claude', `/${CC_SKILL} hi`, undefined, { expandForFacts: true });
    expect(route).toMatchObject({ type: 'text' });
    const text = (route as { text: string }).text;
    expect(text).toContain('CC_SKILL_BODY_MARKER');
    // frontmatter 不进正文（readCommandBody 既有语义）。
    expect(text).not.toContain('description: app skill');
  });

  it('★ 有 seed 时 claude 应用模板命令 → 客户端展开 + $ARGUMENTS 代入', async () => {
    expect(await routeSlashPrompt(CC_CWD, 'claude', `/${CC_CMD} hi`, undefined, { expandForFacts: true })).toEqual({
      type: 'text',
      text: 'CC_CMD_BODY_MARKER hi',
    });
  });

  it('★ 有 seed 时 kimi 的 generic 技能同样全文展开（判据走能力面/扫描，不按引擎名硬编码）', async () => {
    const route = await routeSlashPrompt(CC_CWD, 'kimi', `/${KIMI_SKILL} hi`, undefined, { expandForFacts: true });
    expect(route).toMatchObject({ type: 'text' });
    expect((route as { text: string }).text).toContain('KIMI_SKILL_BODY_MARKER');
  });

  it('★ 引擎推送目录里的命令即便有 seed 仍透传（引擎自己展开，客户端不抢）', async () => {
    for (const engine of ['claude', 'kimi'] as const) {
      expect(
        await routeSlashPrompt(CC_CWD, engine, `/${CC_SKILL} hi`, [{ name: CC_SKILL }], { expandForFacts: true }),
        engine,
      ).toBeNull();
    }
  });

  it('★ planPromptDispatch：text 路由 + nativeSlash + seed → seed 随展开文本同条投递', () => {
    const plan = planPromptDispatch({
      engine: 'claude',
      seed: 'SEED-X',
      route: { type: 'text', text: 'CC_SKILL_BODY_MARKER' },
      text: `/${CC_SKILL} hi`,
      nativeSlash: true,
    });
    expect(plan.seedAttached).toBe(true);
    expect(plan.engineText).toBe('SEED-X\n\nCC_SKILL_BODY_MARKER');
    expect(plan.expanded).toBe(true);
    // 对照：无 route 的原生命令仍保留 seed 到下一条（不得把 seed 塞进 /命令 行前）。
    const passthrough = planPromptDispatch({
      engine: 'claude',
      seed: 'SEED-X',
      route: null,
      text: '/engine-only hi',
      nativeSlash: true,
    });
    expect(passthrough.seedAttached).toBe(false);
    expect(passthrough.engineText).toBe('/engine-only hi');
  });
});
