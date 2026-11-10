/**
 * towerInbox — 当前引擎对话实例收件箱的**只读**读取器。
 *
 * ## 为什么要有它
 *
 * 在此之前 UI 只能显示「收件箱 N 条消息」（`towerSnapshot` 里的 `countMarkdown`），
 * **没有任何读取入口** —— 用户看得到条数、看不到内容，那个数字就是死路
 *（2026-10-10 用户实问「收到消息我能查看吗？怎么查看？」）。
 * 每个对话的 comms 独立保留作 **audit trail**；旧共享塔仅原持有者可读。
 *
 * ## 只读是安全边界（与 `towerSnapshot` / `towerBranches` 同规矩）
 *
 * · 只 `readdir` + `readFile`，**绝不写、绝不 rename、绝不删**；
 * · **绝不推进引擎的已读水位线** —— 那只有 `TowerInbox` 工具能做。代读顺手标已读
 *   会绕过 worker 的「未读未清不得 completed」闸门（协议正确性，不是 UI 细节）；
 * · 只读 inbox 目录里的 `.md`，不碰 `state.json` 之外的任何协议文件。
 *
 * ## 失败不崩
 *
 * 与 `readTowerSnapshot` 同策：任何失败都归约成一个 `reason`，**永不抛错** ——
 * 收件箱是辅助信息，读不到不该影响会话本身的任何功能。
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type { TowerInboxMessage, TowerInboxView } from '../../shared/types';
import { parseFrontmatter, resolveTowerRepoRoot } from './towerSnapshot';
import { readTowerStateOwner, resolveTowerCommsDir, towerOwnerVisibleToSession } from './towerPath';

/** 单次返回上限。超出的条数经 `omitted` **如实标注**（契约 345：分页快照必须
 *  抬窗并如实标注截断），绝不静默截断。50 条覆盖绝大多数塔一轮的通信量。 */
export const TOWER_INBOX_LIMIT = 50;

/** inbox 只认 `.md`（引擎 `inboxFileName()` 产出的文件名一律是 markdown）。 */
const INBOX_FILE_RE = /\.md$/;

/** 读一条消息。解析/读取失败退化为占位，**不丢文件** —— 一条坏文件不该让整份
 *  列表空掉（那会让用户以为塔没收到东西）。 */
async function readMessage(dir: string, file: string): Promise<TowerInboxMessage> {
  const full = join(dir, file);
  let text = '';
  let mtimeMs = 0;
  try {
    text = await readFile(full, 'utf8');
    mtimeMs = (await stat(full)).mtimeMs;
  } catch {
    // 并发被删 / 权限不足：正文留空，UI 仍列出这条（如实暴露「有但读不到」）。
  }
  const { fields, body } = parseFrontmatter(text);
  const sentAt = fields['sent_at'] || (mtimeMs ? new Date(mtimeMs).toISOString() : '');
  return {
    file,
    from: fields['from'] || '—',
    to: fields['to'] || '—',
    subject: fields['subject'] || '',
    sentAt,
    body,
  };
}

/**
 * 读当前引擎对话实例的塔收件箱（最新在前）。
 *
 * `cwd` 传**会话工作目录**即可 —— 若该会话正跑在塔的 worktree 里，`resolveTowerRepoRoot`
 * 会归一到仓库根（与快照读取同一入口，两处不各算一份）。
 */
export async function readTowerInbox(
  cwd: string,
  ownerSessionId: string | undefined,
  limit = TOWER_INBOX_LIMIT,
): Promise<TowerInboxView> {
  const commsDir = await resolveTowerCommsDir(resolveTowerRepoRoot(cwd), ownerSessionId);
  if (commsDir === undefined) return { ok: false, reason: 'not-initialized', messages: [], omitted: 0 };
  const state = await readTowerStateOwner(join(commsDir, 'state.json'));
  if (state.missing) return { ok: false, reason: 'not-initialized', messages: [], omitted: 0 };
  if (!state.readable) return { ok: false, reason: 'unreadable', messages: [], omitted: 0 };
  if (!(await towerOwnerVisibleToSession(commsDir, ownerSessionId ?? '', state.owner))) {
    return { ok: false, reason: 'not-initialized', messages: [], omitted: 0 };
  }
  const dir = join(commsDir, 'inbox');
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => INBOX_FILE_RE.test(f));
  } catch (err) {
    // 目录不存在 = 当前对话没有可见塔；其余（权限 / 磁盘）= 读不动。
    // **两者必须区分**：谎报「没有消息」会让用户以为塔什么都没收到。
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return {
      ok: false,
      reason: code === 'ENOENT' ? 'not-initialized' : 'unreadable',
      messages: [],
      omitted: 0,
    };
  }

  const all = await Promise.all(files.map((f) => readMessage(dir, f)));
  // 最新在前：`sent_at`（ISO）可直接字典序比较；缺失时回落文件名 —— 引擎的文件名
  // 以 `YYYYMMDD-` 开头，字典序即时间序。两种键混排仍确定（同一比较函数）。
  all.sort((a, b) => {
    const ka = a.sentAt || a.file;
    const kb = b.sentAt || b.file;
    return ka < kb ? 1 : ka > kb ? -1 : 0;
  });

  const messages = all.slice(0, Math.max(0, limit));
  return { ok: true, messages, omitted: Math.max(0, all.length - messages.length) };
}
