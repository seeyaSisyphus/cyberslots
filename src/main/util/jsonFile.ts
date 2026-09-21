/**
 * jsonFile — JSON 持久化文件的读取侧（写入侧见 util/atomicFile.ts）。
 *
 * 为什么需要它：各模块级 JSON store 的 `load()` 各自手抄「existsSync + BOM 剥离 +
 * JSON.parse + catch → `log.warn('… starting empty')`」，而**没有一处**做损坏留证。
 * 后果是一次内容损坏（磁盘写满截断 / 外部工具写坏）→ 静默空库起步 → 下一次
 * persist 用空库覆盖原文件 → 数据永久丢失且无可抢救副本。web 书签、URL 池、
 * Chrome 历史导入、已存密码都属这一类（密码库还专门写了注释说「原文件留盘不删，
 * 用户可手动抢救」——留证把这件事自动化）。
 *
 * 各 store 的 sanitize / 容量上限刻意留在各自文件内（schema 逐字段不同，泛型化
 * 只会得到更难读的代码）；本函数只收「读取 + 留证」这段危险的公共部分。
 */

import { existsSync, readFileSync } from 'node:fs';

import { log } from '../log/logger';
import { retainCorruptCopy } from './atomicFile';

/**
 * 读取 JSON 文件并返回解析结果；以下三种情况返回 `undefined`：
 *  - 文件不存在（首次运行）；
 *  - 读取失败（权限 / 被占用）—— 这不是内容损坏，**不留证**（留证只会复制一份同样读不到的文件）；
 *  - 内容不是合法 JSON —— 先 `retainCorruptCopy` 留证（同目录 `.corrupt-<时间戳>`，保留最近 5 份）
 *    再返回 `undefined`，调用方按空库起步即可，损坏前的数据仍可从留证副本捞回。
 */
export function readJsonFile(file: string, scope: string): unknown | undefined {
  if (!existsSync(file)) return undefined;
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    log.warn(scope, 'json read failed', { file }, err instanceof Error ? err : undefined);
    return undefined;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    const kept = retainCorruptCopy(file);
    log.error(scope, 'json corrupt, corrupt copy retained', { file, kept }, err instanceof Error ? err : undefined);
    return undefined;
  }
}
