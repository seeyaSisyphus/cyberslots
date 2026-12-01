/**
 * skillStore — 统一扩展管理 Phase 2：托管 skill 目录存储。
 *
 * 实体存放在 userData/skills/<name>/，本模块只负责目录级的安装/删除/
 * 重命名与内容 hash，不碰引擎目录（投影归 skillProjector）。所有函数
 * 注入 userDataDir，不 import electron，可直接 vitest。
 *
 * 安全约定：遍历/拷贝只认常规文件 —— symlink 条目跳过不跟随（防逃逸
 * 与循环），`.git` 不拷，`.cyberslots-origin.json`（投影自证标记）
 * 不计入内容 hash（否则 copy 投影副本的 hash 恒不等于托管目录）。
 */

import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';

import { isValidSkillName } from '@shared/extensionRegistry';
import { splitSkillFrontmatter } from '@shared/skillProposal';
import { L } from '../i18n';

/** copy 投影写进目标目录的自证标记文件名（内容 hash 与拷贝均排除）。 */
export const ORIGIN_MARKER = '.cyberslots-origin.json';

/** 托管 skill 根目录：userData/skills。 */
export function managedSkillsRoot(userDataDir: string): string {
  return join(userDataDir, 'skills');
}

/** 递归收集 dir 下所有常规文件（跳过 symlink 条目，不跟随）。 */
async function collectFiles(dir: string, out: string[]): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const abs = join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) await collectFiles(abs, out);
    else if (e.isFile() && e.name !== ORIGIN_MARKER) out.push(abs);
  }
}

/** 目录内容 SHA-256：按相对路径（posix 风格、排序）把 `relpath + '\0' + 内容字节`
 *  依次喂给哈希，输出 hex。与文件创建顺序/mtime 无关，只取决于路径集与字节内容。
 *  目录不存在（或不可读）返回空串。 */
export async function computeContentHash(dir: string): Promise<string> {
  const files: string[] = [];
  try {
    await collectFiles(dir, files);
  } catch {
    return '';
  }
  const rels = files
    .map((abs) => ({ rel: relative(dir, abs).split(sep).join('/'), abs }))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hash = createHash('sha256');
  for (const { rel, abs } of rels) {
    hash.update(rel);
    hash.update('\0');
    hash.update(await fs.readFile(abs));
  }
  return hash.digest('hex');
}

/** 在 dir 一级找 SKILL.md（文件名大小写不敏感），找不到返回 undefined。 */
async function findSkillMd(dir: string): Promise<string | undefined> {
  try {
    const names = await fs.readdir(dir);
    return names.find((n) => n.toLowerCase() === 'skill.md');
  } catch {
    return undefined;
  }
}

/** SKILL.md 文件内容 SHA-256（缺失/不可读 → undefined）。
 *  「提案是否已保存」只认这份文件 hash —— 目录 hash 含附件，别处改一个附件
 *  就会把同一份 SKILL.md 误判成未保存。 */
export async function hashSkillMd(dir: string): Promise<string | undefined> {
  const file = await findSkillMd(dir);
  if (!file) return undefined;
  try {
    return createHash('sha256').update(await fs.readFile(join(dir, file))).digest('hex');
  } catch {
    return undefined;
  }
}

/** 字符串内容的 SHA-256（与 `hashSkillMd` 同口径，供 canonical SKILL.md 比较）。 */
export function hashSkillMdText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 任意文件的 SHA-256（发现技能就地改进的 alreadySaved 判定）。 */
export async function hashFile(file: string): Promise<string | undefined> {
  try {
    return createHash('sha256').update(await fs.readFile(file)).digest('hex');
  } catch {
    return undefined;
  }
}

/** 任意文件的原子替换：同目录唯一 tmp → rename。
 *
 *  发现技能（项目/全局目录）没有托管目录，不能走 `replaceSkillMdAtomic` 的
 *  托管 staging；这里把 tmp 放在目标同目录，保证同一文件系统上的 rename 原子，
 *  写失败时原文件完全不动，tmp 在 finally 清理。`mode` 用于保留原文件权限位
 *  （调用方已 lstat 过，直接传 stat.mode）。 */
export async function replaceFileAtomic(file: string, content: string, mode?: number): Promise<void> {
  const tmp = join(dirname(file), `.${basename(file)}.tmp-${randomUUID()}`);
  try {
    await fs.writeFile(tmp, content, {
      encoding: 'utf8',
      ...(mode !== undefined ? { mode: mode & 0o777 } : {}),
    });
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

/** 解析 SKILL.md frontmatter（`---\nkey: value\n---`）的 name/description：
 *  值去引号、压一行。拆分统一走 shared `splitSkillFrontmatter`（BOM / CRLF /
 *  闭合分隔符容错与适配层同源，避免两套 regex 漂移）。
 *  读不到文件/无 frontmatter 返回 { description: '' }。 */
export async function readSkillMeta(dir: string): Promise<{ name?: string; description: string }> {
  const file = await findSkillMd(dir);
  if (!file) return { description: '' };
  let text: string;
  try {
    text = await fs.readFile(join(dir, file), 'utf8');
  } catch {
    return { description: '' };
  }
  const { frontmatter } = splitSkillFrontmatter(text);
  if (frontmatter === undefined) return { description: '' };
  let name: string | undefined;
  let description = '';
  for (const line of frontmatter.split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv || kv[1] === undefined || kv[2] === undefined) continue;
    let value = kv[2].trim();
    const q = value[0];
    if ((q === '"' || q === "'") && value.endsWith(q) && value.length >= 2) value = value.slice(1, -1);
    value = value.replace(/\s+/g, ' ').trim();
    const key = kv[1].toLowerCase();
    if (key === 'name') name = value || undefined;
    else if (key === 'description') description = value;
  }
  return { name, description };
}

/** 递归拷贝目录：目标先建；跳过 symlink 条目与 `.git` 目录，只拷常规文件。 */
export async function copyDirFiltered(src: string, dest: string): Promise<void> {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const from = join(src, e.name);
    const to = join(dest, e.name);
    if (e.isDirectory()) {
      if (e.name === '.git') continue;
      await copyDirFiltered(from, to);
    } else if (e.isFile()) {
      await fs.copyFile(from, to);
    }
  }
}

/** 从已有目录安装为托管 skill：源目录必须含 SKILL.md（大小写不敏感）；
 *  name 取 opts.name ?? frontmatter name ?? basename(srcDir)，经 isValidSkillName
 *  校验；重名抛错（消息含 name，由调用侧转 UI 文案）。 */
export async function installFromDir(
  userDataDir: string,
  srcDir: string,
  opts?: { name?: string },
): Promise<{ name: string; description: string; contentHash: string; dir: string }> {
  if (!(await findSkillMd(srcDir))) {
    throw new Error(L(`源目录缺少 SKILL.md，不是有效 skill：${srcDir}`, `Source directory is missing SKILL.md and is not a valid skill: ${srcDir}`));
  }
  const meta = await readSkillMeta(srcDir);
  const name = opts?.name ?? meta.name ?? basename(srcDir);
  if (!isValidSkillName(name)) {
    throw new Error(L(`非法 skill 名（须为安全目录名）：${name}`, `Invalid skill name (must be a safe directory name): ${name}`));
  }
  const dir = join(managedSkillsRoot(userDataDir), name);
  // lstat 成败判定存在性（比 existsSync 少一次符号链接跟随歧义）。
  const occupied = await fs.lstat(dir).then(
    () => true,
    () => false,
  );
  if (occupied) throw new Error(L(`skill 已存在：${name}`, `Skill already exists: ${name}`));
  await copyDirFiltered(srcDir, dir);
  const contentHash = await computeContentHash(dir);
  return { name, description: meta.description, contentHash, dir };
}

/** staging 目录前缀（与托管目录同盘，保证 rename 原子）。 */
const STAGING_PREFIX = '.staging-';

/**
 * 清理遗留 staging 目录（进程在写入/rename 之间崩溃留下的孤儿）。
 *
 * 只删超过 `minAgeMs` 的项：并发的保存链路可能正在写自己的 staging，
 * 新目录必须留着。失败一律吞掉（清理是尽力而为，不能阻断安装）。
 */
export async function cleanupStagingOrphans(
  userDataDir: string,
  opts?: { minAgeMs?: number; now?: number },
): Promise<number> {
  const root = managedSkillsRoot(userDataDir);
  const minAgeMs = opts?.minAgeMs ?? 60 * 60 * 1000;
  const now = opts?.now ?? Date.now();
  let names: string[];
  try {
    names = await fs.readdir(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(STAGING_PREFIX)) continue;
    const abs = join(root, name);
    try {
      const st = await fs.lstat(abs);
      if (!st.isDirectory() || now - st.mtimeMs < minAgeMs) continue;
      await fs.rm(abs, { recursive: true, force: true });
      removed += 1;
    } catch {
      /* 并发删除 / 权限问题：跳过 */
    }
  }
  return removed;
}

/**
 * 原子安装一份 canonical SKILL.md 为托管 skill。
 *
 * 同盘 staging 目录写完 → `rename` 到最终名（同一文件系统内 rename 原子），
 * 不会出现「目录已存在但 SKILL.md 只写了一半」的中间态。重名抛错。
 * `description` 由调用方从 canonical 输入直接取，避免再解析一遍 frontmatter。
 */
export async function installSkillFromContent(
  userDataDir: string,
  name: string,
  skillMd: string,
): Promise<{ name: string; contentHash: string; dir: string }> {
  if (!isValidSkillName(name)) {
    throw new Error(L(`非法 skill 名（须为安全目录名）：${name}`, `Invalid skill name (must be a safe directory name): ${name}`));
  }
  const root = managedSkillsRoot(userDataDir);
  await fs.mkdir(root, { recursive: true });
  await cleanupStagingOrphans(userDataDir);
  const dir = join(root, name);
  const occupied = await fs.lstat(dir).then(
    () => true,
    () => false,
  );
  if (occupied) throw new Error(L(`skill 已存在：${name}`, `Skill already exists: ${name}`));
  const staging = join(root, `${STAGING_PREFIX}${randomUUID()}`);
  await fs.mkdir(staging, { recursive: true });
  try {
    await fs.writeFile(join(staging, 'SKILL.md'), skillMd, 'utf8');
    await fs.rename(staging, dir);
  } catch (err) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  return { name, contentHash: await computeContentHash(dir), dir };
}

/**
 * 原子替换托管目录内 SKILL.md（improvement 保存）：同盘临时目录 + rename。
 *
 * 临时文件**不放在技能目录内部**：那里若碰巧在 write 与 rename 之间崩溃，残留的
 * `.SKILL.md.*.tmp` 会被 `computeContentHash` 计入、被 copy 投影复制到引擎目录，
 * 且 `cleanupStagingOrphans` 只扫托管根顶层 `.staging-*`，永远清不到它。
 * 因此用托管根下的标准 staging 目录，rename 同盘原子且可被孤儿清扫覆盖。
 * 目录内其它文件（附件/脚本）原样保留；SKILL.md 缺失时报错。
 */
export async function replaceSkillMdAtomic(dir: string, skillMd: string): Promise<void> {
  const file = await findSkillMd(dir);
  if (!file) throw new Error(L(`托管目录缺少 SKILL.md：${dir}`, `Managed directory is missing SKILL.md: ${dir}`));
  const staging = join(dirname(dir), `${STAGING_PREFIX}${randomUUID()}`);
  await fs.mkdir(staging, { recursive: true });
  const tmp = join(staging, 'SKILL.md');
  try {
    await fs.writeFile(tmp, skillMd, 'utf8');
    await fs.rename(tmp, join(dir, file));
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

/** 删除托管目录（幂等：不存在也成功）。name 校验防路径穿越。 */
export async function removeManagedDir(userDataDir: string, name: string): Promise<void> {
  if (!isValidSkillName(name)) throw new Error(L(`非法 skill 名：${name}`, `Invalid skill name: ${name}`));
  await fs.rm(join(managedSkillsRoot(userDataDir), name), { recursive: true, force: true });
}

/** 重命名托管目录：newName 校验、目标已存在抛错（消息含 newName）。 */
export async function renameManagedDir(userDataDir: string, oldName: string, newName: string): Promise<void> {
  if (!isValidSkillName(newName)) throw new Error(L(`非法 skill 名：${newName}`, `Invalid skill name: ${newName}`));
  const root = managedSkillsRoot(userDataDir);
  const dest = join(root, newName);
  const occupied = await fs.lstat(dest).then(
    () => true,
    () => false,
  );
  if (occupied) throw new Error(L(`skill 已存在：${newName}`, `Skill already exists: ${newName}`));
  await fs.rename(join(root, oldName), dest);
}
