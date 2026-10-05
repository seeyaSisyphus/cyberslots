/**
 * Slash probe — slashService 扫描/可见性/发送侧路由的无引擎回归验证。
 * 用 esbuild 打包 src/main/slash/slashService.ts（engineConfigs 打桩为
 * 环境变量），在系统临时目录下构造全引擎 fixture 后断言（fixture 含假
 * .git 目录，放仓库树内会误触 worktree 嵌套仓库警告，故不落 .dev）：
 *   - 项目级 git 根上溯（cwd 深埋子目录仍命中 git 根的 .claude/.agents）；
 *   - claude 不显示 generic(.agents) 技能（2.1.220 实测不加载）；
 *   - kimi 不显示 codex 技能（0.31.0 ACP 实测不读 ~/.codex/skills）、
 *     平铺 *.md 技能、不下钻 . 开头目录；
 *   - opencode 单数 skill/command 目录、~/.opencode 根、无名技能隐藏、
 *     子目录命令 sub/cmd 名；
 *   - omp 扫描项全隐藏、推送项回贴来源（skill:X → 技能来源）；
 *   - routeSlashPrompt：claude/kimi 原生透传；opencode command/skill 都
 *     走 command 端点；codex skill 原生 {type:'skill'}、prompts 模板展开。
 *
 * Usage: node scripts/probe-slash.mjs
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(ROOT, 'package.json'));
const esbuild = require('esbuild');

const FX = path.join(os.tmpdir(), 'cyberslots-fx-slash');
const HOME_DIR = path.join(FX, 'home');
const PROJ = path.join(FX, 'proj');
const CWD = path.join(PROJ, 'sub', 'deeper');

// ---------- fixtures ----------
function w(rel, content) {
  const p = path.join(FX, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}
fs.rmSync(FX, { recursive: true, force: true });
const skill = (name, desc) => '---\nname: ' + name + '\ndescription: ' + desc + '\n---\nbody\n';
w('home/.codex/skills/cskill/SKILL.md', skill('cskill', 'codex skill'));
w('home/.codex/skills/.system/sysskill/SKILL.md', skill('sysskill', 'codex system skill'));
w('home/.codex/prompts/myprompt.md', '---\ndescription: my prompt\n---\ndo $ARGUMENTS\n');
w('home/.kimi-code/skills/kskill/SKILL.md', skill('kskill', 'kimi skill'));
w('home/.kimi-code/skills/flat.md', skill('flatskill', 'kimi flat md skill'));
w('home/.kimi-code/skills/noname.md', 'plain body no frontmatter\n');
w('home/.kimi-code/skills/.hidden/hskill/SKILL.md', skill('hskill', 'hidden dir skill'));
w('home/.config/opencode/skill/single/SKILL.md', skill('single', 'oc singular'));
w('home/.config/opencode/skills/plural/SKILL.md', skill('plural', 'oc plural'));
w('home/.config/opencode/skills/noname/SKILL.md', '---\ndescription: no name here\n---\nx\n');
w('home/.opencode/skill/homesingle/SKILL.md', skill('homesingle', 'oc home alt'));
w('home/.config/opencode/commands/oc.md', '---\ndescription: oc cmd\n---\noc body\n');
w('home/.config/opencode/commands/sub/oc2.md', '---\ndescription: oc nested cmd\n---\noc2 body\n');
w('home/.claude/skills/clskill/SKILL.md', skill('clskill', 'claude skill'));
w('home/.claude/commands/ns/cmd.md', '---\ndescription: claude ns cmd\n---\nns body\n');
w('home/.agents/skills/gskill/SKILL.md', skill('gskill', 'generic skill'));
fs.mkdirSync(path.join(PROJ, '.git'), { recursive: true });
w('proj/.claude/skills/projcl/SKILL.md', skill('projcl', 'project claude skill'));
w('proj/.agents/skills/projgen/SKILL.md', skill('projgen', 'project generic skill'));
w('proj/.opencode/command/projcmd.md', '---\ndescription: project oc cmd\n---\npb\n');
// kimi 只认 git 根单级：rootkimi 可见；proj/sub 是中间层（cwd=proj/sub/deeper），
// midkimi / midgen 对 kimi 是幽灵（但 codex/opencode 逐级加载 → 可见）。
w('proj/.kimi-code/skills/rootkimi/SKILL.md', skill('rootkimi', 'git-root kimi skill'));
w('proj/sub/.kimi-code/skills/midkimi/SKILL.md', skill('midkimi', 'mid-level kimi skill'));
w('proj/sub/.agents/skills/midgen/SKILL.md', skill('midgen', 'mid-level generic skill'));
fs.mkdirSync(CWD, { recursive: true });

// 额外工作区根（多根会话除 cwd 外的其余根）fixture —— 覆盖两种关键形态：
//  - extra1：普通 git 仓库根，`.claude/skills` 是真目录 → 应被扫描（claude 实测
//    `--add-dir` 确实加载该目录）；`.agents/skills` 同时存在 → **必须不扫**
//    （claude 不认该根，扫了就是点击即报错的幽灵入口）。
//  - extra2：`.claude/skills` 是**普通文本文件**（非目录、非 symlink）—— 真实
//    场景里 deepseek-harness 就是这形态，claude readdir 失败即跳过，故其技能
//    不可见；`.agents/skills` 同样不得被扫。
//  - extra1 与 cwd 同名条目 xdup：钉死 first-seen（cwd 链先于额外根）优先。
const EXTRA1 = path.join(FX, 'extra1');
const EXTRA2 = path.join(FX, 'extra2');
fs.mkdirSync(path.join(EXTRA1, '.git'), { recursive: true });
w('extra1/.claude/skills/extraSkill/SKILL.md', skill('extraSkill', 'skill in extra workspace root'));
w('extra1/.claude/commands/extracmd.md', '---\ndescription: cmd in extra root\n---\nbody\n');
w('extra1/.agents/skills/extraGhost/SKILL.md', skill('extraGhost', 'generic in extra root — must stay invisible to claude'));
w('extra1/.kimi-code/skills/extraKimi/SKILL.md', skill('extraKimi', 'kimi skill in extra root — claude must not see'));
fs.mkdirSync(EXTRA2, { recursive: true });
w('extra2/.claude/skills', '../.agents/skills'); // 文本文件，非目录（真实形态）
w('extra2/.agents/skills/extra2Ghost/SKILL.md', skill('extra2Ghost', 'generic behind text-file .claude/skills'));
// extra3：与 extra1 同名 xdup —— 钉死「多根之间 first-seen（按传入顺序）优先」，
// 且刻意不放进 cwd 链（避免污染既有 claude 基线锚点）。
const EXTRA3 = path.join(FX, 'extra3');
fs.mkdirSync(path.join(EXTRA3, '.claude', 'skills', 'xdup'), { recursive: true });
w('extra3/.claude/skills/xdup/SKILL.md', skill('xdup', 'extra3 skill (should lose first-seen to extra1)'));
w('extra1/.claude/skills/xdup/SKILL.md', skill('xdup', 'extra1 skill (should win first-seen)'));
// proj2：独立 git 根 + 同名 xdup2 —— 钉死「cwd 链 first-seen 优先于额外根」
// （scanRoots 先 push cwd 链、后追加额外根；scanAll 稳定排序保序）。
const PROJ2 = path.join(FX, 'proj2');
fs.mkdirSync(path.join(PROJ2, '.git'), { recursive: true });
w('proj2/.claude/skills/xdup2/SKILL.md', skill('xdup2', 'cwd-chain skill (should win first-seen)'));
w('extra1/.claude/skills/xdup2/SKILL.md', skill('xdup2', 'extra-root skill (should lose first-seen)'));

// ---------- env（须在 import 被打包模块前设置）----------
process.env.HOME = HOME_DIR;
process.env.USERPROFILE = HOME_DIR;
process.env.CODEX_HOME = path.join(HOME_DIR, '.codex');
process.env.KIMI_CODE_HOME = path.join(HOME_DIR, '.kimi-code');

// ---------- bundle slashService（engineConfigs 打桩，脱离 electron 依赖链）----------
const stub = path.join(FX, 'stub-engineConfigs.js');
fs.writeFileSync(stub, 'export const codexHomeDir=()=>process.env.CODEX_HOME;export const kimiHomeDir=()=>process.env.KIMI_CODE_HOME;', 'utf8');
const stubElectron = path.join(FX, 'stub-electron.js');
fs.writeFileSync(stubElectron, 'export const app = { getPath: () => process.env.HOME };', 'utf8');
const out = path.join(FX, 'slashService.bundle.mjs');
await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/main/slash/slashService.ts')],
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent',
  plugins: [{ name: 'stub', setup(b) {
    b.onResolve({ filter: /config\/engineConfigs$/ }, () => ({ path: stub }));
    b.onResolve({ filter: /^electron$/ }, () => ({ path: stubElectron }));
  } }],
});
const svc = await import('file:///' + out.replace(/\\/g, '/'));

// ---------- assertions ----------
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) { if (cond) pass++; else { fail++; fails.push(label); } }
const names = (items, kind) => items.filter(i => !kind || i.kind === kind).map(i => i.name).sort();

const claude = await svc.listSlashItems(CWD, 'claude');
ok(names(claude, 'skill').join(',') === 'clskill,projcl', 'claude skills = clskill,projcl (got: ' + names(claude,'skill') + ')');
ok(names(claude, 'command').join(',') === 'ns:cmd', 'claude commands = ns:cmd (got: ' + names(claude,'command') + ')');

const codex = await svc.listSlashItems(CWD, 'codex');
ok(names(codex, 'skill').join(',') === 'cskill,gskill,midgen,projgen,sysskill', 'codex skills incl .system+generic chain (got: ' + names(codex,'skill') + ')');
ok(names(codex, 'command').join(',') === 'myprompt', 'codex commands = myprompt (got: ' + names(codex,'command') + ')');

const kimi = await svc.listSlashItems(CWD, 'kimi');
ok(names(kimi, 'skill').join(',') === 'flatskill,gskill,kskill,noname,projgen,rootkimi', 'kimi skills incl flat md + git-root generic, excl codex/hidden (got: ' + names(kimi,'skill') + ')');
ok(!names(kimi).includes('hskill'), 'kimi must NOT descend .hidden');
ok(!names(kimi).includes('cskill'), 'kimi must NOT see codex skills');
ok(!names(kimi).includes('midkimi'), 'kimi must NOT see mid-level .kimi-code skills (git-root only)');
ok(!names(kimi).includes('midgen'), 'kimi must NOT see mid-level generic skills (git-root only)');

const oc = await svc.listSlashItems(CWD, 'opencode');
ok(names(oc, 'skill').join(',') === 'gskill,homesingle,midgen,plural,projgen,single', 'opencode skills incl singular+home-alt+chain, excl unnamed (got: ' + names(oc,'skill') + ')');
ok(names(oc, 'command').join(',') === 'oc,projcmd,sub/oc2', 'opencode commands incl nested sub/oc2 + project singular (got: ' + names(oc,'command') + ')');

// omp：扫描项全隐藏，推送项回贴来源
const omp = await svc.listSlashItems(CWD, 'omp', [
  { name: 'skill:cskill', description: '' },
  { name: 'help', description: 'show help' },
  { name: 'flatskill', description: '' },
]);
ok(omp.length === 3, 'omp shows only pushed (got ' + omp.length + ')');
const ocSkill = omp.find(i => i.name === 'skill:cskill');
ok(ocSkill && ocSkill.kind === 'skill' && ocSkill.engine === 'codex' && ocSkill.scope === 'global' && ocSkill.description === 'codex skill', 'omp skill:cskill enriched from codex scan (got ' + JSON.stringify(ocSkill) + ')');
const oHelp = omp.find(i => i.name === 'help');
ok(oHelp && oHelp.kind === 'builtin' && oHelp.description === 'show help', 'omp unknown pushed = builtin');
const oFlat = omp.find(i => i.name === 'flatskill');
ok(oFlat && oFlat.kind === 'skill' && oFlat.engine === 'kimi', 'omp bare flatskill matched to kimi skill');

// kimi 推送 skill:kskill 与已展示扫描项同源去重
const kimi2 = await svc.listSlashItems(CWD, 'kimi', [{ name: 'skill:kskill', description: '' }, { name: 'skill:other', description: 'o' }]);
ok(names(kimi2, 'skill').filter(n => n === 'kskill').length === 1, 'kimi kskill single entry (got ' + names(kimi2,'skill') + ')');
ok(!names(kimi2).includes('skill:kskill'), 'kimi pushed skill:kskill deduped');
ok(names(kimi2).includes('skill:other'), 'kimi pushed skill:other kept as builtin entry');

// ---------- 额外工作区根（多根会话）----------
// 修「额外根里被引擎加载的技能被误标为『引擎』」：回贴索引必须覆盖额外根。
// 实测依据（CLI 2.1.274）：claude `--add-dir <root>` 确实加载 `<root>/.claude/*`，
// 且**严格单级不上溯**、**不认 `.agents/skills`**。
const EX = [EXTRA1, EXTRA2, EXTRA3];
const claudeX = await svc.listSlashItems(CWD, 'claude', [{ name: 'extraSkill' }, { name: 'extracmd' }], undefined, EX);
const xSkill = claudeX.find(i => i.name === 'extraSkill');
ok(xSkill && xSkill.kind === 'skill' && xSkill.scope === 'project',
  'claude extra-root skill enriched to skill/project (got ' + JSON.stringify(xSkill) + ')');
const xCmd = claudeX.find(i => i.name === 'extracmd');
ok(xCmd && xCmd.kind === 'command' && xCmd.scope === 'project',
  'claude extra-root command enriched to command/project (got ' + JSON.stringify(xCmd) + ')');
// 不扫 .agents/skills：额外根里的 generic 技能必须对 claude 不可见（幽灵防护）。
// 注意：仅靠「可见列表不含 extraGhost」**判别力不足** —— 即便实现真的 push 了
// `.agents/skills`，`visible()` 对 claude 隐藏 generic 也会让它不出现（变异实验
// 已证）。下面这条可见性断言 + 紧随其后的「未过滤索引」断言**合起来**才有约束力。
ok(!names(claudeX).includes('extraGhost'),
  'claude must NOT scan extra-root .agents/skills (ghost guard)');
// 文本文件型 .claude/skills（真实形态）→ 其 .agents/skills 同样不可见。
ok(!names(claudeX).includes('extra2Ghost'),
  'text-file .claude/skills must not leak extra2 .agents/skills');
// 额外根里的 kimi 目录对 claude 不可见（engine 不匹配）。
ok(!names(claudeX).includes('extraKimi'), 'claude must not see extra-root .kimi-code skills');
// **判别力断言**（不可用上面三条替代）：appendEnrichedPushed 的来源回贴索引取自
// **未经 visible() 过滤**的 all。若额外根 push 了 `.agents/skills`，extraGhost 会
// 被回贴成 kind='skill'；不 push 则保持 builtin。这条能抓住「扫了 .agents 但被
// visible 遮蔽」的假绿。
const ghostIdx = await svc.listSlashItems(CWD, 'claude', [{ name: 'extraGhost' }], undefined, EX);
const ghostHit = ghostIdx.find(i => i.name === 'extraGhost');
ok(ghostHit && ghostHit.kind === 'builtin',
  'extra-root .agents must NOT enter enrichment index (got ' + JSON.stringify(ghostHit) + ')');
// 正向对照：同一额外根的 .claude/skills 技能**确实**被回贴 —— 排除「整个额外根都没扫」。
const skillIdx = await svc.listSlashItems(CWD, 'claude', [{ name: 'extraSkill' }], undefined, EX);
ok(skillIdx.find(i => i.name === 'extraSkill')?.kind === 'skill',
  'extra-root .claude/skills DOES enter enrichment index (control)');
// first-seen：多根之间按传入顺序，先到者胜（extra1 先于 extra3）。
const xdup = claudeX.filter(i => i.name === 'xdup');
ok(xdup.length === 1 && xdup[0].description === 'extra1 skill (should win first-seen)',
  'first-seen across extra roots: earlier root wins (got ' + JSON.stringify(xdup) + ')');

// first-seen：cwd 链优先于额外根（scanRoots 先 cwd 后额外根，scanAll 稳定排序保序）。
const claudeP2 = await svc.listSlashItems(PROJ2, 'claude', [{ name: 'xdup2' }], undefined, [EXTRA1]);
const xdup2 = claudeP2.filter(i => i.name === 'xdup2');
ok(xdup2.length === 1 && xdup2[0].description === 'cwd-chain skill (should win first-seen)',
  'first-seen: cwd chain wins over extra root (got ' + JSON.stringify(xdup2) + ')');

// 白名单：非 claude 引擎**不扫**额外根（引擎不加载，扫了即幽灵）。故额外根的
// 推送名对它们**不回贴**、保持 builtin（不会被误标成「技能/项目」而指向一个
// 引擎其实加载不了的条目）。
const kimiX = await svc.listSlashItems(CWD, 'kimi', [{ name: 'extraSkill' }], undefined, EX);
const kimiXs = kimiX.find(i => i.name === 'extraSkill');
ok(kimiXs && kimiXs.kind === 'builtin', 'kimi extra-root pushed stays builtin, not enriched (got ' + JSON.stringify(kimiXs) + ')');
const codexX = await svc.listSlashItems(CWD, 'codex', [{ name: 'extraSkill' }], undefined, EX);
const codexXs = codexX.find(i => i.name === 'extraSkill');
ok(codexXs && codexXs.kind === 'builtin', 'codex extra-root pushed stays builtin, not enriched (got ' + JSON.stringify(codexXs) + ')');
const ocX = await svc.listSlashItems(CWD, 'opencode', [{ name: 'extraSkill' }], undefined, EX);
const ocXs = ocX.find(i => i.name === 'extraSkill');
ok(ocXs && ocXs.kind === 'builtin', 'opencode extra-root pushed stays builtin, not enriched (got ' + JSON.stringify(ocXs) + ')');
const ompX = await svc.listSlashItems(CWD, 'omp', [{ name: 'extraSkill' }], undefined, EX);
const ompXs = ompX.find(i => i.name === 'extraSkill');
ok(ompXs && ompXs.kind === 'builtin', 'omp extra-root pushed stays builtin, not enriched (got ' + JSON.stringify(ompXs) + ')');

// 无额外根时行为不变（回归）。
const claudeNoEx = await svc.listSlashItems(CWD, 'claude');
ok(!names(claudeNoEx).includes('extraSkill'), 'no extra roots → extra skill absent');

// 不变量：多根白名单必须是原生斜杠引擎的子集（否则菜单能选、发送即失败）。
ok(svc.multiRootWhitelistViolations().length === 0,
  'multi-root whitelist ⊆ native-slash engines (violations: ' + JSON.stringify(svc.multiRootWhitelistViolations()) + ')');

// ---------- routeSlashPrompt ----------
const r1 = await svc.routeSlashPrompt(CWD, 'claude', '/ns:cmd x');
ok(r1 === null, 'claude native → null');
const r2 = await svc.routeSlashPrompt(CWD, 'opencode', '/oc arg1');
ok(r2 && r2.type === 'command' && r2.name === 'oc' && r2.args === 'arg1' && r2.path && r2.path.endsWith('oc.md'), 'opencode /oc → command route with path (got ' + JSON.stringify(r2) + ')');
const r3 = await svc.routeSlashPrompt(CWD, 'opencode', '/sub/oc2');
ok(r3 && r3.type === 'command' && r3.name === 'sub/oc2', 'opencode nested command name with slash (got ' + JSON.stringify(r3) + ')');
const r4 = await svc.routeSlashPrompt(CWD, 'opencode', '/single hi');
ok(r4 && r4.type === 'command' && r4.name === 'single' && r4.skill === true && r4.path && r4.path.endsWith('SKILL.md'), 'opencode skill → command route with path+skill flag (got ' + JSON.stringify(r4) + ')');
const r5 = await svc.routeSlashPrompt(CWD, 'codex', '/cskill do it');
ok(r5 && r5.type === 'skill' && r5.name === 'cskill' && r5.path.endsWith('SKILL.md') && r5.args === 'do it', 'codex skill → native skill route (got ' + JSON.stringify(r5) + ')');
const r6 = await svc.routeSlashPrompt(CWD, 'codex', '/myprompt a b');
ok(r6 && r6.type === 'text' && r6.text === 'do a b', 'codex prompt template expand (got ' + JSON.stringify(r6) + ')');
const r7 = await svc.routeSlashPrompt(CWD, 'codex', '/nosuch');
ok(r7 === null, 'unknown → null passthrough');
const r8 = await svc.routeSlashPrompt(CWD, 'kimi', '/kskill');
ok(r8 === null, 'kimi native → null');

console.log('[probe-slash] PASS', pass, 'FAIL', fail);
if (fails.length) { console.log('FAILURES:'); for (const f of fails) console.log(' -', f); process.exit(1); }