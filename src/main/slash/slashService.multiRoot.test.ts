/**
 * slashService 多根工作区（额外工作区根）扫描测试 —— 常跑门禁版。
 *
 * 为什么单独建这个文件：`scripts/probe-slash.mjs` 覆盖了同样的场景，但它是
 * **手工探针、不被任何 gate 调用**（package.json 无对应 script，dist.mjs /
 * scope-guard / CI 均零命中）—— 门禁意义上等于没测。此处把两条**红线级**的
 * 行为搬进 vitest，让回归在 `npm test` / `pack:dir` 上就暴露：
 *
 *  1. 不变量：多根登记表的引擎 ⊆ 原生斜线引擎。违反会造「菜单能选、发送即
 *     失败」的分裂（routeSlashPrompt 不接额外根，只按 cwd 解析）。
 *  2. 白名单收口：只有登记表内的引擎扫额外根；其余引擎的可见集合与改动前
 *     完全一致（否则额外根条目对它们就是幽灵入口）。
 *
 * 扫描行为用真实临时目录 fixture（不 mock fs），与 probe-slash 同口径。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { listSlashItems, multiRootWhitelistViolations } from './slashService';

// slashService 顶层 import electron 的 app（托管根/内置缓存路径）。测试不触碰
// 这两条路径，给个最小桩即可。
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

let FX = '';
let CWD = '';
let EXTRA = '';

function write(rel: string, content: string): void {
  const p = join(FX, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, content, 'utf8');
}
const skill = (name: string, desc: string): string =>
  `---\nname: ${name}\ndescription: ${desc}\n---\nbody\n`;

beforeAll(() => {
  FX = mkdtempSync(join(tmpdir(), 'slash-multiroot-'));
  state.dir = join(FX, 'userdata');
  // cwd 链：一个 git 根，带自己的 .claude/skills。
  CWD = join(FX, 'main');
  mkdirSync(join(CWD, '.git'), { recursive: true });
  write('main/.claude/skills/cwdSkill/SKILL.md', skill('cwdSkill', 'skill in cwd chain'));
  // 额外根：另一个 git 根，含 .claude/{skills,commands}、以及**必须被忽略**的
  // .agents/skills 与 .kimi-code/skills。
  EXTRA = join(FX, 'extra');
  mkdirSync(join(EXTRA, '.git'), { recursive: true });
  write('extra/.claude/skills/extraSkill/SKILL.md', skill('extraSkill', 'skill in extra root'));
  write('extra/.claude/commands/extracmd.md', '---\ndescription: cmd in extra root\n---\nb\n');
  write('extra/.agents/skills/extraGhost/SKILL.md', skill('extraGhost', 'generic in extra root'));
  write('extra/.kimi-code/skills/extraKimi/SKILL.md', skill('extraKimi', 'kimi skill in extra root'));
});

afterAll(() => {
  if (FX) rmSync(FX, { recursive: true, force: true });
});

describe('slashService 多根工作区', () => {
  it('不变量：多根登记表的引擎 ⊆ 原生斜线引擎（否则菜单能选、发送即失败）', () => {
    expect(multiRootWhitelistViolations()).toEqual([]);
  });

  it('非登记引擎不扫额外根：任何子目录的额外根技能都保持 builtin，不被误回贴', async () => {
    // 这条是**行为级**的登记表守卫（比断言常量集合更有力）：对每个非 claude 引擎，
    // 把 fixture 额外根里**各引擎专属子目录**的技能名都推进去。若有人把某引擎
    // （如 kimi）登记进 MULTI_ROOT_SKILL_SUBDIRS，它就会扫到自己的子目录并把
    // extraKimi/extraSkill 回贴成 skill —— 本断言随即变红。
    // （子集不变量只拦「非原生引擎」，拦不住「原生但无多根通道」的误登记。）
    const cases: Array<[string, string]> = [
      ['codex', 'extraSkill'],
      ['kimi', 'extraKimi'],
      ['opencode', 'extraSkill'],
      ['omp', 'extraSkill'],
      ['dsh', 'extraSkill'],
      ['antigravity', 'extraSkill'],
    ];
    for (const [engine, name] of cases) {
      const items = await listSlashItems(CWD, engine as never, [{ name }], undefined, [EXTRA]);
      const hit = items.find((i) => i.name === name);
      // omp 纯推送引擎：扫描项全隐藏但推送项保留；其余引擎同理。
      expect(hit, `${engine} 应保留 ${name} 推送项`).toBeTruthy();
      expect(hit!.kind, `${engine} 不应把额外根技能回贴成 skill`).toBe('builtin');
    }
  });

  it('claude 扫额外根：技能/命令回贴为 skill|command + project（不再是 builtin）', async () => {
    const items = await listSlashItems(CWD, 'claude', [{ name: 'extraSkill' }, { name: 'extracmd' }], undefined, [EXTRA]);
    const sk = items.find((i) => i.name === 'extraSkill');
    const cm = items.find((i) => i.name === 'extracmd');
    expect(sk).toMatchObject({ kind: 'skill', scope: 'project' });
    expect(cm).toMatchObject({ kind: 'command', scope: 'project' });
  });

  it('额外根的 .agents/skills 与 .kimi-code/skills 对 claude 不可见（幽灵防护）', async () => {
    const items = await listSlashItems(CWD, 'claude', [], undefined, [EXTRA]);
    const names = items.map((i) => i.name);
    expect(names).not.toContain('extraGhost');
    expect(names).not.toContain('extraKimi');
    // 正向对照：该出现的确实出现了，排除「fixture 根本没生效」的假绿。
    expect(names).toContain('extraSkill');
  });

  it('额外根不 push .agents/skills —— 用「未过滤索引」观测，不被 visible() 遮蔽', async () => {
    // 上面那条可见性断言**不足以**钉住「额外根扫描不 push .agents」：即便实现真的
    // push 了，`visible()` 对 claude 隐藏 generic 也会让 extraGhost 不出现 —— 断言
    // 仍绿（变异实验 M2 证实）。这里改用**实现级**观测：`appendEnrichedPushed` 的
    // 来源回贴索引取自**未经过滤**的 all。若额外根 push 了 `.agents/skills`，
    // extraGhost 就会被回贴成 kind='skill'；不 push 则保持 builtin。
    const claude = await listSlashItems(CWD, 'claude', [{ name: 'extraGhost' }], undefined, [EXTRA]);
    expect(claude.find((i) => i.name === 'extraGhost')?.kind, '额外根 .agents 不得进回贴索引').toBe('builtin');
    // 正向对照：同一批 pushed 里，额外根 `.claude/skills` 的技能**确实**被回贴成 skill
    // —— 证明上面的 builtin 不是因为「整个额外根都没扫」。
    const both = await listSlashItems(CWD, 'claude', [{ name: 'extraSkill' }], undefined, [EXTRA]);
    expect(both.find((i) => i.name === 'extraSkill')?.kind).toBe('skill');
  });

  it('额外根里的 .agents/skills 也不得泄漏给可见 generic 的引擎（codex）', async () => {
    // codex 可见 generic（`visible()` 对 codex 放行 generic）。若实现给额外根 push 了
    // `.agents/skills`，该条目的 engine 会是 'codex' 而直接进 codex 菜单、并被回贴成
    // skill。此处断言：即便把 extraGhost 作为 pushed 传入，它也**保持 builtin**
    // （= 未进额外根扫描索引）。注意 codex 不扫额外根，故该条目本身仍会以 pushed
    // 形式出现 —— 不能断言「不存在」，只能断言「未被回贴」。
    const codex = await listSlashItems(CWD, 'codex', [{ name: 'extraGhost' }], undefined, [EXTRA]);
    expect(codex.find((i) => i.name === 'extraGhost')?.kind, '额外根 .agents 不得被回贴成技能').toBe('builtin');
    // 正向对照：同一额外根 `.claude/skills` 的技能对 claude 会被回贴 —— 证明上面
    // 的 builtin 不是「整个额外根都没扫」的假象。
    const claude = await listSlashItems(CWD, 'claude', [{ name: 'extraSkill' }], undefined, [EXTRA]);
    expect(claude.find((i) => i.name === 'extraSkill')?.kind).toBe('skill');
  });

  it('cwd 自身被当作额外根传入时不产生重复条目（samePathLoose 守卫的可见效果）', async () => {
    // 说明：`samePathLoose` 守卫的真实价值是**省掉一次冗余 IO**（避免把 cwd 当额外根
    // 再扫一遍），而这一点在输出层**不可观测** —— listSlashItems 的 seen 去重按
    // `kind:name` 压掉了重复项。故此处只能钉住「可见输出无重复」这一较弱但稳定的
    // 契约；守卫本身的效果（IO 次数）不在此断言范围内。
    const withSelf = await listSlashItems(CWD, 'claude', [], undefined, [CWD]);
    expect(withSelf.filter((i) => i.name === 'cwdSkill').length, 'cwd 与额外根同路径时只出现一次').toBe(1);
    // 与「不传额外根」结果逐项一致 —— 传 cwd 自身不应改变任何可见输出。
    const baseline = await listSlashItems(CWD, 'claude', []);
    expect(withSelf.map((i) => `${i.kind}:${i.name}`).sort()).toEqual(
      baseline.map((i) => `${i.kind}:${i.name}`).sort(),
    );
  });

  it.skipIf(process.platform === 'win32')('POSIX：cwd 与额外根仅大小写不同 → 是两个目录，照常扫描', async () => {
    write('MAIN/.claude/skills/caseSkill/SKILL.md', skill('caseSkill', 'skill in case-distinct root'));
    const items = await listSlashItems(CWD, 'claude', [], undefined, [join(FX, 'MAIN')]);
    expect(items.map((i) => i.name)).toContain('caseSkill');
  });

  it('不传额外根时行为不变（回归基线）', async () => {
    const items = await listSlashItems(CWD, 'claude', []);
    const names = items.map((i) => i.name);
    expect(names).toContain('cwdSkill');
    expect(names).not.toContain('extraSkill');
  });
});
