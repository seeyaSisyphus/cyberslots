/**
 * slashService — 斜线命令候选扫描：引擎全局目录 + 会话项目目录。
 *
 * 扫描约定（全部只读、目录不存在即跳过）：
 * - Skills（目录内含 SKILL.md，frontmatter 取 name/description；kimi 根顶层
 *   平铺 *.md 也算技能 — kimi scanner.ts 特性）：
 *     全局  ~/.codex/skills（含 .system 内置缓存）、~/.kimi-code/skills、
 *           ~/.config/opencode/{skill,skills}、~/.opencode/{skill,skills}、
 *           ~/.claude/skills、~/.agents/skills
 *     项目  <各级项目目录>/.codex/skills、.kimi-code/skills、
 *           .opencode/{skill,skills}、.claude/skills、.agents/skills
 * - Commands（递归匹配 *.md；子目录名拼入触发名 — claude 冒号命名空间
 *   `ns:cmd`（2.1.220 实测），opencode 路径形式 `sub/cmd`（源码
 *   configEntryNameFromPath）；取 frontmatter description 或首个有效行）：
 *     全局  ~/.codex/prompts（遗留 — 现行 codex 已移除 prompts 命令并迁移为
 *           source-command 技能，此处客户端模板展开为其续命）、
 *           ~/.claude/commands、~/.config/opencode/{command,commands}、
 *           ~/.opencode/{command,commands}
 *     项目  <各级项目目录>/.codex/prompts、.claude/commands、
 *           .opencode/{command,commands}
 *
 * 项目目录基准（逐引擎考证，2026-08-03 复核）：
 * - claude 逐级加载（2.1.220 实测：git 根/中间层/cwd 三级的 .claude/commands
 *   全进 slash_commands；git 根之上的非 git 父目录不加载）；
 * - codex 逐级（load_project_layers 对 git 根→cwd 每个含 .codex 的祖先建
 *   Project 层；.agents/skills 走 dirs_between_project_root_and_cwd）；
 * - opencode 逐级（skill fsys.up start:directory stop:worktree）；
 * - kimi 仅 git 根单级（scanner.ts findProjectRoot 单根，PROJECT_BRAND_DIRS
 *   / PROJECT_GENERIC_DIRS 都锚定该根）→ 中间层对 kimi 是幽灵，特例收窄。
 * 统一实现 = git 根 → cwd 每一级（无 git 根仅 cwd），近 cwd 者优先去重；
 * kimi（含 kimi 会话的 generic 项）在扫描/可见性两层收窄到 git 根。
 *
 * 可见性（以引擎实测/源码为准，勿凭猜测放行 — 幽灵入口点击即报错）：
 * - 本引擎目录：恒可见；
 * - generic（.agents/skills）：codex/kimi/opencode/omp 均加载（各家源码），
 *   claude 2.1.220 实测全局/项目级都不加载 → claude 会话隐藏；
 * - omp（聚合引擎）：展示完全靠引擎推送 — omp 技能只认 /skill:name 形式，
 *   裸名扫描项点击不触发；本地扫描仍全量进行，供推送项来源回贴；
 * - kimi 不读 ~/.codex/skills（0.31.0 ACP 实测；源码中仅迁移技能文档提及）
 *   → 不再有跨引擎可见特例；
 * - opencode 不注册无 frontmatter name 的 SKILL.md（源码 isSkillFrontmatter）
 *   → 无名技能（目录名兜底项）对 opencode 隐藏。
 * 同名同类去重：项目级优先于全局（覆盖语义）；多级项目目录近 cwd 者优先。
 */

import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { app } from 'electron';

import type { SlashItem } from '@shared/ipc';
import type { EngineId, SlashCommandInfo } from '@shared/types';
import { ENGINE_IDS, ENGINE_MANIFESTS, engineManifest, type EngineManifest, type SlashEnginePolicy } from '@shared/engines';
import { capabilityOf } from '@shared/engineCapabilities';
import { claudeConfigDir, codexHomeDir, kimiHomeDir } from '../config/engineConfigs';
import { writeJsonAtomicSync } from '../util/atomicFile';
import { isSamePath } from '../util/pathFlavor';
import { isPathWithinIdentity } from '../util/pathIdentity';
import { L } from '../i18n';

/** 不再下钻的资源目录名（skill 包内的附属目录，不是子 skill）。 */
const SKIP_DESCEND = new Set(['references', 'scripts', 'assets', 'node_modules']);
/** 下钻深度上限 — 覆盖 <root>/<name>/SKILL.md 与 <root>/.system/<name>/SKILL.md，
 *  及命令的 commands/ns/cmd.md 一层命名空间。 */
const MAX_DEPTH = 2;
/** 项目级目录链级数上限（git 根 → cwd 通常 1-3 级，防御过深嵌套拖慢扫描）。 */
const MAX_PROJECT_LEVELS = 6;

/** Claude Code 内置斜杠能力缓存（来自真实 init.slash_commands / commands.update），
 *  避免把引擎内置项写死在代码里。首次需要 Claude 会话 init 后生成。 */
let claudeBuiltinFallback: SlashItem[] = [];

function claudeBuiltinCachePath(): string {
  return join(app.getPath('userData'), 'claude-slash-cache.json');
}

function loadClaudeBuiltinCache(): SlashItem[] {
  try {
    const raw = readFileSync(claudeBuiltinCachePath(), 'utf8');
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter(
      (x): x is SlashItem =>
        !!x &&
        typeof (x as SlashItem).name === 'string' &&
        typeof (x as SlashItem).description === 'string',
    );
  } catch {
    return [];
  }
}

function saveClaudeBuiltinCache(items: SlashItem[]): void {
  try {
    const p = claudeBuiltinCachePath();
    mkdirSync(dirname(p), { recursive: true });
    writeJsonAtomicSync(p, items);
  } catch {
    // 缓存失败不阻断斜杠菜单；下次 init 会再尝试。
  }
}

/** 从引擎推送的 Claude 命令里提取“本地扫描找不到”的内置项，并落盘缓存。 */
function cacheClaudeBuiltins(all: SlashItem[], pushed: SlashCommandInfo[]): void {
  const local = new Set(all.map((i) => i.name.toLowerCase()));
  const builtins: SlashItem[] = [];
  for (const c of pushed) {
    const name = (c.name ?? '').trim();
    if (!name) continue;
    const bare = name.replace(/^skill:/i, '');
    if (local.has(name.toLowerCase()) || local.has(bare.toLowerCase())) continue;
    builtins.push({
      name,
      description: c.description ?? c.hint ?? '',
      kind: 'builtin',
      scope: 'global',
      engine: 'claude',
      path: '',
    });
  }
  if (!builtins.length) return;
  claudeBuiltinFallback = builtins;
  saveClaudeBuiltinCache(builtins);
}

interface Root {
  dir: string;
  engine: SlashItem['engine'];
  scope: SlashItem['scope'];
}

/**
 * 「额外工作区根会真的扩技能发现」的引擎登记表 —— 引擎 → 额外根内的
 * 技能/命令子目录（相对根）。**只有实测/源码确证的引擎才可登记**，否则
 * 菜单出现的是幽灵入口（点了引擎不认，报 Unknown command）。
 *
 * 实测结论（CLI 2.1.274 / codex 0.154.0，2026-09-29）：
 * - claude：`--add-dir <root>` **确实**加载 `<root>/.claude/{skills,commands}`
 *   （三组对照实测：cwd 中立 + `--add-dir` 指向某仓库根 → 该根技能进
 *   init.slash_commands）。且**严格单级、不上溯祖先**（`--add-dir <root>/sub`
 *   只加载 sub 的，不加载 root 的）——故额外根**不得**套 projectDirs 上溯。
 * - omp：`--add-dir` 只放行文件访问。斜线清单来自 `Ym({cwd, extensionRoots})`，
 *   而 extensionRoots 源自 additionalExtensionPaths（与 additionalDirectories
 *   是两套）→ **不扩技能发现**。
 * - codex：`runtimeWorkspaceRoots` / `-c writable_roots` 均为沙箱语义，实测
 *   skills/list 不变；能扩的是 `skills/extraRoots/set`，但它吃的是「技能目录」
 *   而非「工作区根」，且适配器从未调用 → **不扩**。
 * - kimi / dsh：无多根通道。
 *
 * 注：子目录按引擎各自声明（而非共用一个 `.claude/...` 常量）—— 将来登记
 * 别的引擎时不会误扫 claude 的路径。
 */
/**
 * 额外工作区根子目录声明见 `EngineManifest.multiRootSkillSubdirs`（仅 claude 登记）。
 */

/**
 * 项目级扫描目录链：git 根 → cwd 每一级，**按离 cwd 由近到远返回**（scanAll
 * first-seen 去重时近者优先）。无 git 根时仅 cwd（claude 2.1.220 实测：非
 * git 父目录的 .claude 不被加载；kimi findProjectRoot 无 .git 退回 cwd）。
 */
function projectDirs(cwd: string): string[] {
  const chain: string[] = [];
  let cur = cwd;
  for (let i = 0; i < 64; i++) {
    chain.unshift(cur);
    if (existsSync(join(cur, '.git'))) break; // .git 可为文件（worktree/submodule）
    const parent = dirname(cur);
    if (parent === cur) return [cwd];
    cur = parent;
  }
  return chain.reverse().slice(0, MAX_PROJECT_LEVELS);
}

function scanRoots(
  cwd: string,
  extraRoots: string[] = [],
  engine?: EngineId,
): { skills: Root[]; commands: Root[] } {
  const codexHome = codexHomeDir();
  const kimiHome = kimiHomeDir();
  const ocHome = join(homedir(), '.config', 'opencode');
  // opencode home 级配置目录（源码 config/paths.ts 的 ~/.opencode 上溯项）。
  const ocHomeAlt = join(homedir(), '.opencode');
  const claudeHome = claudeConfigDir();
  const skills: Root[] = [
    { dir: join(codexHome, 'skills'), engine: 'codex', scope: 'global' },
    { dir: join(kimiHome, 'skills'), engine: 'kimi', scope: 'global' },
    // opencode 单复数都扫（源码 OPENCODE_SKILL_PATTERN = "{skill,skills}"）。
    { dir: join(ocHome, 'skills'), engine: 'opencode', scope: 'global' },
    { dir: join(ocHome, 'skill'), engine: 'opencode', scope: 'global' },
    { dir: join(ocHomeAlt, 'skills'), engine: 'opencode', scope: 'global' },
    { dir: join(ocHomeAlt, 'skill'), engine: 'opencode', scope: 'global' },
    { dir: join(claudeHome, 'skills'), engine: 'claude', scope: 'global' },
    { dir: join(homedir(), '.agents', 'skills'), engine: 'generic', scope: 'global' },
  ];
  const commands: Root[] = [
    { dir: join(codexHome, 'prompts'), engine: 'codex', scope: 'global' },
    // opencode 两种拼写都扫（commands 现行 / command 历史）。
    { dir: join(ocHome, 'commands'), engine: 'opencode', scope: 'global' },
    { dir: join(ocHome, 'command'), engine: 'opencode', scope: 'global' },
    { dir: join(ocHomeAlt, 'commands'), engine: 'opencode', scope: 'global' },
    { dir: join(ocHomeAlt, 'command'), engine: 'opencode', scope: 'global' },
    { dir: join(claudeHome, 'commands'), engine: 'claude', scope: 'global' },
  ];
  if (cwd) {
    // 项目级：git 根 → cwd 每一级（近 cwd 者排前，first-seen 去重近者优先）。
    const dirs = projectDirs(cwd);
    const gitRoot = dirs[dirs.length - 1]!; // 链尾 = git 根（无 git 根时 = cwd）
    for (const dir of dirs) {
      skills.push(
        { dir: join(dir, '.codex', 'skills'), engine: 'codex', scope: 'project' },
        // kimi 项目技能只认 git 根单级（scanner.ts findProjectRoot 单根，
        // PROJECT_BRAND_DIRS 锚定该根）——中间层的 .kimi-code/skills 引擎
        // 不加载，扫了就是幽灵入口。
        ...(dir === gitRoot
          ? [{ dir: join(dir, '.kimi-code', 'skills'), engine: 'kimi', scope: 'project' } as Root]
          : []),
        { dir: join(dir, '.opencode', 'skills'), engine: 'opencode', scope: 'project' },
        { dir: join(dir, '.opencode', 'skill'), engine: 'opencode', scope: 'project' },
        { dir: join(dir, '.claude', 'skills'), engine: 'claude', scope: 'project' },
        { dir: join(dir, '.agents', 'skills'), engine: 'generic', scope: 'project' },
      );
      commands.push(
        { dir: join(dir, '.codex', 'prompts'), engine: 'codex', scope: 'project' },
        { dir: join(dir, '.opencode', 'commands'), engine: 'opencode', scope: 'project' },
        { dir: join(dir, '.opencode', 'command'), engine: 'opencode', scope: 'project' },
        { dir: join(dir, '.claude', 'commands'), engine: 'claude', scope: 'project' },
      );
    }
  }
  // 额外工作区根（多根会话的其余根）：仅对「实测会从额外根加载技能」的引擎
  // 扫描（登记表见 MULTI_ROOT_SKILL_SUBDIRS）。**严格单级、不上溯祖先** ——
  // claude `--add-dir` 实测只加载该目录自身的 .claude/*，祖先层不加载（上溯
  // 会把引擎没加载的条目摆进菜单 = 幽灵入口）。**不扫 .agents/skills** ——
  // claude 不认该根（实测 dsh 型目录 14 个技能对 claude 完全不可见），扫了
  // 就是一批点击即报错的幽灵。
  const subdirs = engine ? engineManifest(engine)?.multiRootSkillSubdirs : undefined;
  if (engine && subdirs && extraRoots.length) {
    for (const root of extraRoots) {
      if (!root || isSamePath(root, cwd)) continue;
      skills.push({ dir: join(root, subdirs.skills), engine, scope: 'project' });
      commands.push({ dir: join(root, subdirs.commands), engine, scope: 'project' });
    }
  }
  return { skills, commands };
}

/**
 * 引擎可见性 —— 以引擎实测/源码为准（幽灵入口 = 点击即 Unknown command）：
 * - 本引擎目录恒可见；
 * - generic（.agents/skills）：claude 2.1.220 实测不加载 → claude 隐藏；
 *   kimi 项目级 generic 只加载 git 根单级（scanner.ts PROJECT_GENERIC_DIRS
 *   锚定 findProjectRoot）→ kimi 会话隐藏中间层 generic；
 * - omp 聚合引擎：扫描项全隐藏（技能只认引擎推送的 /skill:name 形式；
 *   命令 omp 也自行聚合推送）——扫描仅用于推送项的来源回贴；
 * - opencode 不注册无 frontmatter name 的技能 → 无名项隐藏。
 */
function slashPolicyFor(engine: SlashItem['engine']): SlashEnginePolicy | undefined {
  return engine === 'generic' ? undefined : ENGINE_MANIFESTS[engine].slashPolicy;
}

function visible(item: SlashItem, engine: EngineId, gitRoot?: string): boolean {
  const policy: SlashEnginePolicy = ENGINE_MANIFESTS[engine].slashPolicy;
  if (policy.hideAllScanned) return false;
  if (item.unnamed && item.kind === 'skill' && policy.hideUnnamedSkills) return false;
  if (item.engine === 'generic') {
    if (policy.hideGenericSkills) return false;
    if (policy.narrowProjectGenericToGitRoot && item.scope === 'project' && gitRoot) {
      return item.path.startsWith(join(gitRoot, '.agents', 'skills'));
    }
    return true;
  }
  return item.engine === engine;
}

export async function listSlashItems(
  cwd: string,
  engine: EngineId,
  pushed?: SlashCommandInfo[],
  managedRoot?: string,
  extraRoots: string[] = [],
): Promise<SlashItem[]> {
  const all = await scanAll(cwd, extraRoots, engine);
  // kimi 的项目级 generic 收窄需要 git 根基准（visible 第三参）。
  const dirs = cwd ? projectDirs(cwd) : [];
  const gitRoot = dirs[dirs.length - 1];
  // 可见展示列表：本会话引擎 + generic；同名同类去重（项目级覆盖全局）。
  const seen = new Set<string>();
  const out: SlashItem[] = [];
  for (const item of all) {
    if (!visible(item, engine, gitRoot)) continue;
    const key = `${item.kind}:${item.name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  // Claude 内置斜杠能力的动态 fallback：真实 init 推送后缓存，
  // 本地扫描项或引擎推送同名项优先。
  if ((ENGINE_MANIFESTS[engine].slashPolicy as SlashEnginePolicy).usesBuiltinFallbackCache) {
    if (pushed?.length) cacheClaudeBuiltins(all, pushed);
    if (!claudeBuiltinFallback.length) claudeBuiltinFallback = loadClaudeBuiltinCache();
    const shownNames = new Set(out.map((i) => i.name.toLowerCase()));
    for (const item of claudeBuiltinFallback) {
      if (shownNames.has(item.name.toLowerCase())) continue;
      shownNames.add(item.name.toLowerCase());
      out.push(item);
    }
  }
  // 引擎推送的命令：用全生态扫描索引回贴来源后并入（未命中保留 builtin）。
  if (pushed?.length) appendEnrichedPushed(out, all, pushed, engine);
  // 统一扩展管理：投影进引擎目录的托管 skill（realpath 解析进 managedRoot）
  // 叠加 managed 标记 —— 菜单可据此给「受管」徽标。未投影的托管 skill 不在
  // 引擎目录里，天然不出现（禁用 = 移除投影的真禁用，无菜单黑名单假象）。
  if (managedRoot) await markManaged(out, managedRoot);
  return out;
}

/** 全部全局 skill 根扫描（skill 管理器「发现」列表用；不做会话可见性过滤）。
 *  managedRoot 传入时叠加 managed 标记（投影项 realpath 解析进托管根）。 */
export async function listAllGlobalSkills(managedRoot?: string): Promise<SlashItem[]> {
  const all = await scanAll('');
  const skills = all.filter((i) => i.kind === 'skill');
  if (managedRoot) await markManaged(skills, managedRoot);
  return skills;
}

/** realpath 解析进 managedRoot 的扫描项标 managed=true（失败静默不标）。
 *  比较走物理身份口径：realpath 后剥 extended-length 前缀再按 flavor 判包含。 */
async function markManaged(items: SlashItem[], managedRoot: string): Promise<void> {
  const root = await realpath(managedRoot).catch(() => managedRoot);
  await Promise.all(
    items.map(async (it) => {
      if (it.kind !== 'skill' || !it.path) return;
      const real = await realpath(it.path).catch(() => '');
      if (real && isPathWithinIdentity(real, root)) it.managed = true;
    }),
  );
}

/** stat 跟随 symlink 判目录（readdir Dirent 是 lstat 语义：投影 symlink 的
 *  isDirectory() 为 false，需 stat 跟随才能下钻到 SKILL.md）。 */
function statIsDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 扫描全部根（不受可见性过滤），项目级排前—供去重与来源回贴共用。 */
async function scanAll(cwd: string, extraRoots: string[] = [], engine?: EngineId): Promise<SlashItem[]> {
  const roots = scanRoots(cwd, extraRoots, engine);
  const groups = await Promise.all([
    ...roots.skills.map((r) => scanSkills(r)),
    ...roots.commands.map((r) => scanCommands(r)),
  ]);
  return groups.flat().sort((a, b) => (a.scope === b.scope ? 0 : a.scope === 'project' ? -1 : 1));
}

/**
 * 引擎运行时推送的命令 → 回贴本地来源（专治 omp 等聚合型引擎把用户
 * 安装的技能/命令混标成「引擎」的问题）：
 *  - `skill:X` 命中扫描出的技能 X → 标该技能来源（全局/项目）+ skill 类别；
 *  - 裸名 X 命中命令 X（优先）或技能 X → 标该文件来源；
 *  - 未命中 → kind='builtin'（无源文件，展示为「引擎」）。
 * 保留推送原名（含 `skill:` 前缀）—引擎按此原生解析。
 * 去重：与已展示扫描项同名、或 `skill:X` 与已展示技能 X 同源（kimi ACP
 * 推送 skill:X 与本地扫描 X 会双入口）则跳过 — 扫描项信息更全。
 */
function appendEnrichedPushed(
  out: SlashItem[],
  all: SlashItem[],
  pushed: SlashCommandInfo[],
  engine: EngineId,
): void {
  const shown = new Set(out.map((i) => i.name.toLowerCase()));
  // 已展示技能 X 同时覆盖推送别名 skill:X（同源去重，防双入口）。
  for (const i of out) {
    if (i.kind === 'skill') shown.add(`skill:${i.name.toLowerCase()}`);
  }
  // 全生态名字索引（技能 / 命令分表）—all 已项目先排序，first-seen 即项目优先。
  const skillIdx = new Map<string, SlashItem>();
  const cmdIdx = new Map<string, SlashItem>();
  for (const it of all) {
    const k = it.name.toLowerCase();
    const idx = it.kind === 'skill' ? skillIdx : cmdIdx;
    if (!idx.has(k)) idx.set(k, it);
  }
  for (const c of pushed) {
    const name = (c.name ?? '').trim();
    if (!name || shown.has(name.toLowerCase())) continue;
    shown.add(name.toLowerCase());
    const skillPrefix = /^skill:(.+)$/i.exec(name);
    const src = skillPrefix
      ? skillIdx.get(skillPrefix[1]!.toLowerCase())
      : (cmdIdx.get(name.toLowerCase()) ?? skillIdx.get(name.toLowerCase()));
    out.push(
      src
        ? {
            name, // 保留推送原名，引擎按此解析
            description: src.description || c.description || c.hint || '',
            kind: src.kind,
            scope: src.scope,
            engine: src.engine,
            path: src.path,
          }
        : {
            name,
            description: c.description ?? c.hint ?? '',
            kind: 'builtin',
            scope: 'global',
            engine,
            path: '',
          },
    );
  }
}

// ------------------------------------------------------- send-side routing

export type SlashRoute =
  | { type: 'text'; text: string }
  // path/skill 供 opencode 服务端清单缺项时客户端展开兜底（adapter.command）。
  | { type: 'command'; name: string; args: string; path?: string; skill?: boolean }
  | { type: 'skill'; name: string; path: string; args: string };

/** 注册表条目的 wire 扩展：`source` 只在部分引擎 wire 里出现（opencode v2 的
 *  `Command.Info` 目前没有），共享 `SlashCommandInfo` 不为单个可选字段扩面；
 *  发送侧按**条目**读取（`source === 'skill'`）判定本地技能是否优先。 */
export type RegistryCommandInfo = SlashCommandInfo & { source?: string };

/** 引擎自带斜杠文本解析的通道 — 透传即可：claude CLI 原生解析（2.1.220
 *  实测 stream-json 下命令模板展开 / 技能激活均生效）；kimi ACP（内置命令
 *  + skill:name 引擎侧解析）与 KAP（适配器拦截走 :activate）；
 *  **omp**（`available_commands_update` 推送命令目录即自解析的证据）——
 *  同样透传，不得让客户端展开。 */
const NATIVE_SLASH_ENGINES = new Set<EngineId>(['claude', 'kimi', 'omp', 'antigravity', 'pi']);
// 豁免说明：本集合 = 引擎自解析斜杠文本的**透传短路**，与能力表的
// `nativeSlashCommand` / `nativeSkillPrompt` 面正交；membership 由
// test/engineParity 的 registry.nativeSlash 面看守，刻意不建 32 面表新 face
// （避免第三份名单真源）。

/**
 * 不变量：`MULTI_ROOT_SKILL_SUBDIRS` 登记的引擎必须是 `NATIVE_SLASH_ENGINES` 的
 * **子集**。因为 `routeSlashPrompt`（发送侧路由）不接额外根、只按 cwd 展开，
 * 它靠「本引擎原生透传」提前 return null 来规避。若将来把某个**非原生**引擎
 * （codex/opencode/dsh —— 客户端展开模板者）登记进来，菜单会扫出
 * 额外根条目、点击后 `routeSlashPrompt` 却按 cwd 找不到 → 菜单能选、发送即
 * 失败的分裂。届时必须同步给 `routeSlashPrompt` 传额外根。
 *
 * 导出供 probe-slash 断言（不在此抛错：模块加载期抛异常会连累整个主进程）。
 */
export function multiRootWhitelistViolations(): EngineId[] {
  return ENGINE_IDS.filter(
    (e) => (ENGINE_MANIFESTS[e] as EngineManifest).multiRootSkillSubdirs !== undefined && !NATIVE_SLASH_ENGINES.has(e),
  );
}

// ------------------------------- 发送侧组合决策（纯决策；命令形状仅一次根目录探针）

/** 引擎是否**自解析**斜杠文本（claude/kimi/omp）—— 发送侧必须保持 `/` 在行首，
 *  不得加任何前缀（seed / 工作区事实前置都会让引擎不再把它当命令）。 */
export function parsesSlashTextNatively(engine: EngineId): boolean {
  return NATIVE_SLASH_ENGINES.has(engine);
}

/** 单段 POSIX 根目录名：`/tmp`、`/home` 这类文本是路径而不是斜杠命令。
 *  刻意只用**静态集合**（不 stat 宿主机）：判据必须与宿主环境无关，且不在每条 prompt 的
 *  决策路径上做同步文件系统 I/O；自定义单段根（`/data`）由 `knownCommands` 或
 *  「命令形状」兜底 —— 误判的代价只是这一条不加事实前缀，下一跳即可恢复。 */
const POSIX_ROOT_DIR_NAMES = new Set([
  'bin', 'boot', 'dev', 'etc', 'home', 'lib', 'lib32', 'lib64', 'media', 'mnt',
  'opt', 'proc', 'root', 'run', 'sbin', 'srv', 'sys', 'tmp', 'usr', 'var',
]);

const NATIVE_SLASH_CMD_RE = /^\/([\p{L}\p{N}_][\p{L}\p{N}_:.-]*)(?=\s|$)/u;

/** 不承载上文任务的会话控制/维护斜杠命令：执行后不进入携带历史上下文的任务回合，
 *  严禁附着/消费一次性 `contextSeed`（如 `/compact`、`/clear`、`/model`）。 */
const NATIVE_SLASH_CONTROL_COMMANDS = new Set([
  'compact', 'autocompact', 'clear', 'reset', 'new', 'help', 'status',
  'model', 'cost', 'context', 'doctor', 'config', 'settings', 'permissions',
  'mcp', 'memory', 'login', 'logout', 'exit', 'quit', 'vim', 'theme',
  'export', 'usage', 'reload', 'reload-plugins', 'reload-skills', 'resume',
  'rename', 'fork', 'branch', 'tree', 'undo', 'redo', 'share', 'hotkeys',
  'effort', 'fast', 'focus', 'output-style', 'agents', 'list-agents',
  'auto-mode-setup', 'update-config', 'fewer-permission-prompts',
]);

/** 原生斜杠透传遇待投递 `contextSeed` 时，按引擎 manifest 声明的后置策略附着 seed
 *  （保持 `/` 在行首，避免切号/转 worktree/跨引擎后首条 `/swarm` 等任务指令失忆）。
 *  返回 `null` 表示本条不附着、seed 保留到下一条非斜杠消息。 */
function attachTrailingSeedToNativeSlash(engine: EngineId, text: string, seed: string): string | null {
  const mode = (ENGINE_MANIFESTS[engine].slashPolicy as SlashEnginePolicy).nativeSlashTrailingSeed;
  if (!mode) return null;
  const trimmedStart = text.trimStart();
  const m = NATIVE_SLASH_CMD_RE.exec(trimmedStart);
  if (!m) return null;
  const cmdName = m[1]!.toLowerCase();
  const body = trimmedStart.trimEnd();
  if (mode === 'non-control') {
    if (NATIVE_SLASH_CONTROL_COMMANDS.has(cmdName)) return null;
    return `${body}\n\n${seed}`;
  }
  // mode === 'skill-prefix'：仅 `/skill:<name>` 技能调用后置追加，且命令名后确保有 ASCII 空格
  // （Pi `_expandSkillCommand` 按 `indexOf(' ')` 切分技能名，紧接 `\n` 会破坏名解析）。
  if (!cmdName.startsWith('skill:') || cmdName.length <= 'skill:'.length) return null;
  const token = m[0];
  const rest = body.slice(token.length);
  const normalized = rest.startsWith(' ') ? body : rest ? `${token} ${rest}` : `${token} `;
  return `${normalized}\n\n${seed}`;
}

/** 本条文本是否「引擎自解析的斜杠命令」：必须是**命令形状**，不能只看 `startsWith('/')`。
 *  POSIX 绝对路径（`/home/...`、`/tmp/foo.md`、`/etc/hosts`）同样以 `/` 开头 —— 误判成
 *  命令会让这条消息既不带工作区事实也不带 seed，模型又不知道其它根（缺陷在路径消息上
 *  复发）。判据分三层：
 *  1. 命令名按 Unicode 字母/数字/下划线类（`/技能`、`/skill:技能` 是合法原生命令名），
 *     不含 `/`，故多段路径永不命中；
 *  2. 单段根目录（`/tmp`、`/home`、`/usr`、`/etc` …）按路径处理（静态根名集合，判据与
 *     宿主环境无关）；
 *  3. `knownCommands`（本引擎注册表推送的原生命令/技能名）命中时优先判命令 —— 覆盖
 *     「命令名恰好与某个根目录同名」的极端形态。未知名字仍按命令形状放行：本端还没
 *     拿到目录时把 `/compact` 误判成普通文本，会反过来给它加事实前缀。 */
export function isNativeSlashText(
  engine: EngineId,
  text: string,
  knownCommands?: readonly { name?: string }[],
): boolean {
  if (!parsesSlashTextNatively(engine)) return false;
  const m = NATIVE_SLASH_CMD_RE.exec(text.trimStart());
  if (!m) return false;
  const lower = m[1]!.toLowerCase();
  if (knownCommands?.some((c) => (c.name ?? '').replace(/^\//, '').trim().toLowerCase() === lower)) {
    return true;
  }
  return !POSIX_ROOT_DIR_NAMES.has(lower);
}

/** 技能**全文**展开的唯一实现（契约 202）：OpencodeAdapter 的客户端兜底与发送侧折叠共用
 *  同一份文案。只发「请读取技能文件 <path>」指针会让模型多一跳、且依赖读权限 —— 用户现场
 *  正是「模型读不到 / 找不到」，故折叠必须内联全文（含 `dirname` 相对路径基准）。 */
export function buildSkillExpansionText(path: string, raw: string, args: string): string {
  return [
    L(
      `请严格按以下技能文件 ${path} 的说明执行任务（其中的相对路径以 ${dirname(path)} 为基准解析）：`,
      `Follow the instructions in skill file ${path} strictly (resolve relative paths relative to ${dirname(path)}):`,
    ),
    '',
    raw,
    '',
    args
      ? L(`任务输入：${args}`, `Task input: ${args}`)
      : L('（无附加输入，按技能默认流程执行。）', '(No additional input; follow the skill default workflow.)'),
  ].join('\n');
}

/** 「读技能文件并执行」指令：无原生技能注入面的引擎兜底（路由兜底与发送侧同一句）。
 *  文案逐字复刻旧内联实现 —— 单根无 seed 的既有行为不得变化。 */
export function skillReadInstruction(path: string, args: string): string {
  return [
    L(
      `请读取技能文件 ${path}，严格按其中的说明执行任务。`,
      `Read the skill file ${path} and follow its instructions strictly.`,
    ),
    args
      ? L(`任务输入：${args}`, `Task input: ${args}`)
      : L('（无附加输入，按技能默认流程执行。）', '(No additional input; follow the skill default workflow.)'),
  ].join('\n');
}

/** `routeSlashPrompt` 的发送侧选项。
 *  `expandForFacts`：本条有工作区事实 / 待投递 seed 时为 true —— 原生 args 承载不了上下文，
 *  技能与本地模板命令改客户端**全文**展开成普通 prompt（冻结引擎恒忽略，见实现）。 */
export interface SlashRouteOptions {
  expandForFacts?: boolean;
}

/** 发送侧组合决策的结果（供 SessionManager 直接消费，主文件零新增分支）。 */
export interface PromptDispatchPlan {
  seedAttached: boolean;
  engineText: string;
  route: SlashRoute | null;
  expanded: boolean;
}

const SEED_USER_FIRST_ENGINES: ReadonlySet<EngineId> = new Set(['antigravity']);

/**
 * 一次投递的「seed × 斜杠路由 × 原生斜杠」取舍（决策表单一直源）：
 * - 原生斜杠：保持 `/` 在行首；若引擎声明 `nativeSlashTrailingSeed` 且命令非控制类，
 *   则后置追加 seed（本条消费），否则原文透传、seed **保留**到下一条；
 * - text 路由：seed 折进同一载荷（本条消费）；
 * - command/skill 路由：保持 route、seed 保留（原生 args 不能承载上下文）；
 * - 普通文本：seed 前置（agy 当前用户消息前置）。
 */
export function planPromptDispatch(input: {
  engine: EngineId;
  seed: string | undefined;
  route: SlashRoute | null;
  text: string;
  nativeSlash: boolean;
}): PromptDispatchPlan {
  const { seed, route, text, nativeSlash } = input;
  // **路由优先于原生透传**：native 引擎的应用扫描项（如 Pi 的 `.agents/skills`）由
  // 客户端原生通道执行（promptSkill/command）；只有「引擎自己的命令」才透传。
  if (route?.type === 'text') {
    return {
      seedAttached: !!seed,
      engineText: seed ? `${seed}\n\n${route.text}` : route.text,
      route: null,
      expanded: true,
    };
  }
  if (nativeSlash && !route) {
    if (seed) {
      const withTrailingSeed = attachTrailingSeedToNativeSlash(input.engine, text, seed);
      if (withTrailingSeed !== null) {
        return { seedAttached: true, engineText: withTrailingSeed, route: null, expanded: false };
      }
    }
    return { seedAttached: false, engineText: text, route: null, expanded: false };
  }
  if (route) return { seedAttached: false, engineText: text, route, expanded: false };
  const userLabel = L('用户消息：', 'User message: ');
  return {
    seedAttached: !!seed,
    engineText: seed
      ? SEED_USER_FIRST_ENGINES.has(input.engine)
        ? `${userLabel}${text}\n\n${seed}`
        : `${seed}\n\n${userLabel}${text}`
      : text,
    route: null,
    expanded: false,
  };
}

/**
 * 发送侧斜杠路由 — 引擎侧不解析斜杠文本时由客户端补齐执行语义：
 * - opencode command → 原生 POST /session/{id}/command（调用方走 adapter.command）；
 * - opencode skill → 同样走 command 端点（opencode 把技能聚合为服务端命令，
 *   模板 = 技能全文 + base dir 提示，且有权限门 — 优于客户端文本展开）；
 * - codex skill → {type:'skill'} 原生注入（app-server v2，core 直读 SKILL.md
 *   全文注入，与 TUI $mention 等效 — 免「读文件」指令的一跳工具调用）；
 * - command（codex，遗留 prompts 目录）→ 读 md 模板客户端展开
 *   （$ARGUMENTS / $1..$9）；
 * - **引擎命令注册表**（`commands/list` 推送，`engineCommands`）命中且该引擎声明
 *   `nativeSlashCommand: native` → `{type:'command'}`（走 adapter.command）。dsh 的
 *   命令只存在于注册表（无本地 prompts/commands 扫描根），宿主 prompt 通道自 0.1.2
 *   起也不再拦截斜杠 —— 不查注册表就会把 `/feedback` 之类当普通文本发给模型；
 * - 未知名字 → null 原样透传（用户笔误或引擎私有命令）。
 *
 * **同名的抢占次序（U1 收口）**：引擎注册表命中**优先于同名通用技能**（`visible()`
 * 对 dsh/… 放行 `engine==='generic'`，故 `~/.agents/skills/feedback/SKILL.md` 存在时
 * 旧次序会把 `/feedback` 路由成「读技能文件」文本，永远进不了 `commands/execute`）。
 * **唯一例外（条目级、前向兼容）**：有工作区事实 / 待投递 seed（`expandForFacts`）时，
 * 命中的注册表条目**自身被标注为技能**（`source === 'skill'`）才让本地技能条目优先 ——
 * 原生 command 的 args 承载不了上下文，否则该轮既无事实也无技能正文。opencode v2.1.3
 * 实测 `GET /api/command` 的 `Command.Info` 只有 name/description（无 `source`；技能在
 * 独立 `/api/skill`），故真实 wire 上不命中；常规命令/内置命令（`source` 缺省，如 dsh 的
 * `/feedback`）一律继续抢占，不得被同名通用技能降级成文本。
 * 本地**文件型命令**（`kind==='command'`）：无事实/seed 时保持原有「带 `path` 返回
 * command」语义（服务端清单缺项时由 opencode 客户端展开兜底）；有事实/seed 时改客户端
 * 模板展开 —— 原生 args 同样承载不了上下文。两个能力面各管一段，判据全部走能力面单一真源
 * （契约 311：禁止按引擎名硬编码；契约 282：「无此能力」不得靠猜）：
 *   · `commandCatalog`     —— 有没有**可读的命令目录**（探针面：本端确实读到了引擎注册表）；
 *   · `nativeSlashCommand` —— 能不能把命令**派发**进引擎（`adapter.command`）。
 * 目录不可读（unsupported）时注册表项无从产生，故此处按面收敛、不认注册表项
 * （对 codex = 既有本地路由结果不变）。
 *
 * @param engineCommands 该会话最近一次 `commands.update` 的引擎命令清单（主进程
 *   `runtimeSnaps.commands`）。缺省 = 本端尚未拿到注册表 → 回落「原样透传」。
 * @param opts 发送侧选项（`expandForFacts`）：有工作区事实 / 待投递 seed 时把技能与
 *   本地模板命令改成**客户端全文展开**（原生 args 承载不了上下文）；注册表条目自身
 *   是技能时让本地技能优先。缺省 = 既有形态逐字不变。
 */
export async function routeSlashPrompt(
  cwd: string,
  engine: EngineId,
  text: string,
  engineCommands?: readonly RegistryCommandInfo[],
  opts?: SlashRouteOptions,
): Promise<SlashRoute | null> {
  // 原生 args 不能承载工作区上下文：有事实/seed 时改客户端全文展开。
  const expandForFacts = opts?.expandForFacts === true;
  // 名字字符类含 '/'（opencode 子路径命令 sub/cmd）与 ':'（claude 命名空间）。
  const m = /^\/([A-Za-z0-9][\w:./-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return null;
  const name = m[1]!.toLowerCase();
  const args = (m[2] ?? '').trim();
  if (NATIVE_SLASH_ENGINES.has(engine)) {
    // 引擎自解析斜杠：**引擎自己的命令**（推送目录/本引擎目录）透传；应用扫描项
    // （generic 等引擎原生不保证加载的项）走客户端原生通道。判据 = 是否在引擎命令
    // 目录里 + 能力面是否提供对应原生方法（不按引擎名硬编码）。
    const nativeItems = await listSlashItems(cwd, engine, engineCommands ? [...engineCommands] : undefined);
    const nativeItem = nativeItems.find((it) => it.name.toLowerCase() === name);
    if (!nativeItem || nativeItem.kind === 'builtin') return null;
    const pushed = engineCommands?.some((c) => (c.name ?? '').replace(/^\//, '').trim().toLowerCase() === name);
    if (pushed) return null; // 引擎自己的命令 → 原样透传（引擎展开）
    if (nativeItem.kind === 'skill') {
      if (expandForFacts) {
        return { type: 'text', text: buildSkillExpansionText(nativeItem.path, await readCommandBody(nativeItem.path), args) };
      }
      if (capabilityOf(engine, 'nativeSkillPrompt')?.state === 'native') {
        return { type: 'skill', name: nativeItem.name, path: nativeItem.path, args };
      }
      return null;
    }
    if (nativeItem.kind === 'command') {
      if (expandForFacts && nativeItem.path) {
        return { type: 'text', text: substituteArgs(await readCommandBody(nativeItem.path), args) };
      }
      if (capabilityOf(engine, 'nativeSlashCommand')?.state === 'native') {
        return { type: 'command', name: nativeItem.name, args, path: nativeItem.path };
      }
      return null;
    }
    return null;
  }
  const items = await listSlashItems(cwd, engine);
  const item = items.find((it) => it.name.toLowerCase() === name);
  // 注册表抢占：只在「本地没有同名**文件型命令**」时生效（见函数头抢占次序）。
  // **条目级例外（前向兼容，生产当前不可达）**：只有命中的注册表条目自身被标注为技能
  // （`source === 'skill'`）时，才让本地技能优先 —— 该轮既要有工作区事实又要有技能正文，
  // 而原生 command 的 args 承载不了上下文。opencode v2.1.3 实测 `GET /api/command` 的
  // `Command.Info` 只有 name/description（无 `source`；技能在独立 `/api/skill`），故真实
  // wire 上不会命中此分支；常规命令/内置命令（`source` 缺省，如 dsh 的 `/feedback`）一律
  // 继续 U1 抢占 —— 否则同名通用技能会把真实命令永远挡在 `commands/execute` 之外。
  const registryHit =
    (!item || item.kind !== 'command') &&
    engineCommands?.length &&
    capabilityOf(engine, 'commandCatalog')?.state !== 'unsupported' &&
    capabilityOf(engine, 'nativeSlashCommand')?.state === 'native'
      ? engineCommands.find((c) => (c.name ?? '').replace(/^\//, '').trim().toLowerCase() === name)
      : undefined;
  const registrySkillHit = expandForFacts && item?.kind === 'skill' && registryHit?.source === 'skill';
  if (registryHit && !registrySkillHit) {
    return { type: 'command', name: registryHit.name.replace(/^\//, '').trim(), args };
  }
  if (item) {
    if (item.kind === 'command') {
      // 有事实/seed：模板客户端全文展开（原生 args 承载不了上下文，与文本兜底同一实现）。
      if (expandForFacts && item.path) {
        return { type: 'text', text: substituteArgs(await readCommandBody(item.path), args) };
      }
      // native 集 {opencode,dsh}；dsh 无本地 prompts/commands 扫描根，此分支对其不可达。
      if (capabilityOf(engine, 'nativeSlashCommand')?.state === 'native') {
        return { type: 'command', name: item.name, args, path: item.path };
      }
      return { type: 'text', text: substituteArgs(await readCommandBody(item.path), args) };
    }
    if (item.kind !== 'skill') return null;
    // 有事实/seed：技能内联**全文**（原生 promptSkill / 服务端 command 的 args 承载不了
    // 上下文；只发「读文件」指针又会让模型多一跳，用户现场正是「模型读不到」）。
    if (expandForFacts) {
      return { type: 'text', text: buildSkillExpansionText(item.path, await readCommandBody(item.path), args) };
    }
    if ((ENGINE_MANIFESTS[engine].slashPolicy as SlashEnginePolicy).skillCommandDispatch) {
      return { type: 'command', name: item.name, args, path: item.path, skill: true };
    }
    if (capabilityOf(engine, 'nativeSkillPrompt')?.state === 'native') {
      return { type: 'skill', name: item.name, path: item.path, args };
    }
    // 无原生技能注入面（dsh）：通用激活指令 — 与 TUI 侧的斜杠展开等效
    // （模型自行读 SKILL.md）。
    return { type: 'text', text: skillReadInstruction(item.path, args) };
  }
  // 本地扫描无源文件且注册表也没有（dsh 无 prompts/commands 扫描根，菜单项即注册表项）：
  // 未命中即原样透传，不误吞用户文本。
  return null;
}

/** 读命令模板全文并剥 frontmatter（listSlashItems 只读文件头取描述，此处要全文）。
 *  导出给 OpencodeAdapter 的服务端缺项兜底展开共用。 */
export async function readCommandBody(path: string): Promise<string> {
  const raw = (await readFile(path, 'utf8')).replace(/^﻿/, '');
  const fm = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(raw);
  return (fm ? raw.slice(fm[0].length) : raw).trim();
}

/** 参数代入：$ARGUMENTS 整串、$1..$9 空白分词；模板无占位符且带参时追加到末尾。
 *  导出给 OpencodeAdapter 的服务端缺项兜底展开共用。 */
export function substituteArgs(body: string, args: string): string {
  const words = args ? args.split(/\s+/) : [];
  let used = false;
  let out = body.replace(/\$ARGUMENTS/g, () => {
    used = true;
    return args;
  });
  out = out.replace(/\$([1-9])/g, (_, d: string) => {
    used = true;
    return words[Number(d) - 1] ?? '';
  });
  if (!used && args) out += `\n\n${args}`;
  return out;
}

// --------------------------------------------------------------- scanners

/** 递归找含 SKILL.md 的目录（找到即停，不再下钻该 skill 包内部）。 */
async function scanSkills(root: Root): Promise<SlashItem[]> {
  const out: SlashItem[] = [];
  async function walk(dir: string, depth: number, top: boolean): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // 无权限 / 竞态删除 — 静默跳过
    }
    // SKILL.md 大小写不敏感：实测存在 skill.md 小写命名（如 ~/.claude/skills/…），
    // claude/omp 引擎自身都认，严格匹配会漏扫导致徽章/去重失效。
    const skillEntry = entries.find((e) => e.isFile() && e.name.toLowerCase() === 'skill.md');
    if (skillEntry) {
      const path = join(dir, skillEntry.name);
      const meta = await parseSkillMd(path);
      out.push({
        name: meta.name ?? basename(dir),
        description: meta.description,
        kind: 'skill',
        scope: root.scope,
        engine: root.engine,
        path,
        // 无 frontmatter name（目录名兜底）— opencode 不注册此类技能（隐藏用）。
        ...(meta.name ? {} : { unnamed: true }),
      });
      return;
    }
    // kimi 根顶层平铺 .md 技能（<root>/foo.md — kimi scanner.ts 特性；深层
    //  .md 是技能负载如 references/foo.md，不是技能）。
    if (top && slashPolicyFor(root.engine)?.topLevelFlatMdSkills) {
      for (const e of entries) {
        if (!e.isFile() || !e.name.toLowerCase().endsWith('.md')) continue;
        const path = join(dir, e.name);
        const meta = await parseSkillMd(path);
        out.push({
          name: meta.name ?? e.name.replace(/\.md$/i, ''),
          description: meta.description,
          kind: 'skill',
          scope: root.scope,
          engine: root.engine,
          path,
          ...(meta.name ? {} : { unnamed: true }),
        });
      }
    }
    if (depth >= MAX_DEPTH) return;
    for (const e of entries) {
      // symlink 指向目录同样下钻（托管 skill 投影 = 引擎目录里的 symlink/junction）。
      const asDir = e.isDirectory() || (e.isSymbolicLink() && statIsDir(join(dir, e.name)));
      if (!asDir) continue;
      if (SKIP_DESCEND.has(e.name)) continue;
      // 隐藏目录只下钻 codex 根的 .system（codex 内置技能缓存）；kimi 等引擎
      // 自身跳过 . 开头目录（kimi scanner），下钻会误显引擎不认的技能。
      if (e.name.startsWith('.') && e.name !== slashPolicyFor(root.engine)?.allowedHiddenSkillDir) continue;
      await walk(join(dir, e.name), depth + 1, false);
    }
  }
  if (existsSync(root.dir)) await walk(root.dir, 0, true);
  return out;
}

/** 递归扫描 **​/*.md 命令文件（子目录名拼入触发名：claude 冒号命名空间
 *  `ns:cmd`（2.1.220 实测），其余引擎路径形式 `sub/cmd`（opencode 源码
 *  configEntryNameFromPath 剥前缀后保留子路径）。 */
async function scanCommands(root: Root): Promise<SlashItem[]> {
  const out: SlashItem[] = [];
  async function walk(dir: string, rel: string[], depth: number): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const asDir = e.isDirectory() || (e.isSymbolicLink() && statIsDir(join(dir, e.name)));
      if (asDir) {
        if (e.name.startsWith('.') || depth >= MAX_DEPTH) continue;
        await walk(join(dir, e.name), [...rel, e.name], depth + 1);
        continue;
      }
      if (!e.isFile() || !e.name.toLowerCase().endsWith('.md')) continue;
      const path = join(dir, e.name);
      const parts = [...rel, e.name.replace(/\.md$/i, '')];
      out.push({
        name: parts.join(slashPolicyFor(root.engine)?.commandSeparator ?? '/'),
        description: await parseCommandDesc(path),
        kind: 'command',
        scope: root.scope,
        engine: root.engine,
        path,
      });
    }
  }
  if (existsSync(root.dir)) await walk(root.dir, [], 0);
  return out;
}

// --------------------------------------------------------------- parsers

/** SKILL.md：frontmatter 的 name / description（缺省退回目录名）。 */
async function parseSkillMd(path: string): Promise<{ name?: string; description: string }> {
  const head = await readHead(path, 8192);
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
  if (!fm) return { description: '' };
  return {
    name: fmField(fm[1]!, 'name'),
    description: fmField(fm[1]!, 'description') ?? fmField(fm[1]!, 'short-description') ?? '',
  };
}

/** command md：frontmatter description 优先，否则首个有效正文行。 */
async function parseCommandDesc(path: string): Promise<string> {
  const head = await readHead(path, 4096);
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
  if (fm) {
    const d = fmField(fm[1]!, 'description');
    if (d) return d;
  }
  // 去掉 frontmatter 区块后找首个有效正文行（跳过空行/标题/HTML 注释）。
  const body = fm ? head.slice(fm[0].length) : head;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('<!--')) continue;
    return oneLine(line);
  }
  return '';
}

async function readHead(path: string, cap: number): Promise<string> {
  try {
    // 容忍 UTF-8 BOM（Windows 编辑器常见，否则 frontmatter 锚定失败）。
    return (await readFile(path, 'utf8')).replace(/^﻿/, '').slice(0, cap);
  } catch {
    return '';
  }
}

/** 取 frontmatter 字段首行值（去引号、压成一行）。 */
function fmField(fm: string, key: string): string | undefined {
  const m = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(fm);
  if (!m) return undefined;
  return oneLine(m[1]!.trim().replace(/^["']|["']$/g, ''));
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim().slice(0, 200);
}
