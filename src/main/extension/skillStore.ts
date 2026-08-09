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

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';

import { isValidSkillName } from '@shared/extensionRegistry';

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

/** 解析 SKILL.md frontmatter（`---\nkey: value\n---`）的 name/description：
 *  值去引号、压一行；容忍 UTF-8 BOM 与 CRLF。读不到文件返回 { description: '' }。 */
export async function readSkillMeta(dir: string): Promise<{ name?: string; description: string }> {
  const file = await findSkillMd(dir);
  if (!file) return { description: '' };
  let text: string;
  try {
    text = await fs.readFile(join(dir, file), 'utf8');
  } catch {
    return { description: '' };
  }
  text = text.replace(/^\uFEFF/, '');
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!fm || fm[1] === undefined) return { description: '' };
  let name: string | undefined;
  let description = '';
  for (const line of fm[1].split(/\r?\n/)) {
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
    throw new Error(`源目录缺少 SKILL.md，不是有效 skill：${srcDir}`);
  }
  const meta = await readSkillMeta(srcDir);
  const name = opts?.name ?? meta.name ?? basename(srcDir);
  if (!isValidSkillName(name)) {
    throw new Error(`非法 skill 名（须为安全目录名）：${name}`);
  }
  const dir = join(managedSkillsRoot(userDataDir), name);
  // lstat 成败判定存在性（比 existsSync 少一次符号链接跟随歧义）。
  const occupied = await fs.lstat(dir).then(
    () => true,
    () => false,
  );
  if (occupied) throw new Error(`skill 已存在：${name}`);
  await copyDirFiltered(srcDir, dir);
  const contentHash = await computeContentHash(dir);
  return { name, description: meta.description, contentHash, dir };
}

/** 删除托管目录（幂等：不存在也成功）。name 校验防路径穿越。 */
export async function removeManagedDir(userDataDir: string, name: string): Promise<void> {
  if (!isValidSkillName(name)) throw new Error(`非法 skill 名：${name}`);
  await fs.rm(join(managedSkillsRoot(userDataDir), name), { recursive: true, force: true });
}

/** 重命名托管目录：newName 校验、目标已存在抛错（消息含 newName）。 */
export async function renameManagedDir(userDataDir: string, oldName: string, newName: string): Promise<void> {
  if (!isValidSkillName(newName)) throw new Error(`非法 skill 名：${newName}`);
  const root = managedSkillsRoot(userDataDir);
  const dest = join(root, newName);
  const occupied = await fs.lstat(dest).then(
    () => true,
    () => false,
  );
  if (occupied) throw new Error(`skill 已存在：${newName}`);
  await fs.rename(join(root, oldName), dest);
}
