/**
 * towerSnapshot — kimi 塔（Tower）模式的**只读**磁盘快照读取器。
 *
 * ## 为什么需要读盘
 *
 * 塔的 mission / roster / 评审数据**不经 KAP 协议外发**：KAP 只有 `tower_mode`
 * 一个布尔（`agent.status.updated.towerMode` + `/sessions/{id}/status`），
 * `tower_base` 只存在于 profile 入参，`tower.inbox.sent` 也不在 WS 转发白名单里。
 * 要展示看板只能读 `.tower/comms/state.json`。
 *
 * ## 只读是安全边界，不是风格
 *
 * 塔协议**没有任何来源校验**：merge 闸门只读 review 文件的 frontmatter，判
 * `status === 'clean'` 且 `reviewed_commit === 分支 tip` 即放行 —— **任何能写
 * `.tower/comms/reviews/` 的进程都能绕过整个评审闸门**。同理伪造 inbox 可注入指令。
 * 故本模块：
 *   · **只 import 读 API**（`readFile` / `readdir`）—— 无 write/unlink/rename/mkdir，
 *     由单测静态断言守住；
 *   · 绝不触碰 `state.json.lock`（删它会让两个写者同时进入临界区互相覆盖）；
 *   · 绝不长期持有文件句柄（`readFile` 一次读完即释放；Windows 上占着句柄会让
 *     写者的 rename 抛 EPERM/EBUSY，而源码**未处理**这类错误 → 塔会直接停摆）。
 *
 * ## 版本兼容（本机 2.1.1 与 origin/main 的 store 差异）
 *
 * 实测本机安装的 2.1.1 早于上游 #3998：`save()` 的临时文件名是固定的
 * `state.json.tmp`（main 是 `state.json.tmp-<pid>-<uuid>`），且**没有跨进程写锁**、
 * `roster[]` 也没有 `lastInboxReadAt`。`types.ts` 两版差异**仅那一个字段**，
 * 故本读取器同时服务两版：忽略两种 tmp 命名、不依赖 `lastInboxReadAt`。
 *
 * ## 刻意不做的事
 *
 * · **不读** `MISSIONS.md` / `missions/*.md` —— 它们是 `writeFile` 直写（非 tmp+rename），
 *   读者可能拿到**半个文件**；且文件头自称「生成物，勿手改」，权威源是 `state.json`。
 * · **不读** `activity.log` —— 值不转义（`task_drop` 的值含空格），kv 无法可靠解析，
 *   且写入不保证串行。
 * · **不 stat worktree 目录** —— teardown 删目录却**不清理字段**，字段会悬空；
 *   我们只展示相对名。
 * · **不计算「未读」** —— 塔自身的已读水位线在引擎侧不可得（caller 名 `tower`
 *   不在 roster，`markInboxRead` 静默返回），故只给消息总数。
 */

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  TowerMissionView,
  TowerReviewGateView,
  TowerRosterView,
  TowerSnapshot,
} from '@shared/types';

import { log } from '../log/logger';

const SCOPE = 'tower';

/** 磁盘协议版本（`TowerState.version`）。不匹配即拒绝解析，绝不盲读。 */
const SUPPORTED_STATE_VERSION = 1;

/** 「被用户手动停止」的唯一判据字符串（引擎 `userCancellationReason().message`）。
 *  **不是** `deathStatus === 'killed'` —— 会话关闭同样是 killed，但 reason 不同，
 *  两者在 UI 上是相反的建议（「别复活」vs「先诊断」）。 */
const USER_CANCELLED_REASON = 'Aborted by the user';

/**
 * 解析塔的仓库根（含 `.tower/` 的那个目录）。
 *
 * 对齐引擎 `resolveTowerRepoRoot`：把 cwd 里的 `\` 换成 `/` **仅用于查找**，
 * 切片仍作用于原始 cwd。这样隔离检出内的会话（cwd 在 `.tower/worktrees/wt-N/...`）
 * 也能正确回落到源仓库根。
 *
 * ⚠ 已知边界（引擎侧同样未定义）：若仓库自身路径含 `/.tower/worktrees/`，解析会出错。
 * 这是纯字符串匹配的固有代价，此处如实保留（与引擎行为一致，不自行发明规则）。
 */
export function resolveTowerRepoRoot(cwd: string): string {
  const normalized = cwd.replaceAll('\\', '/');
  const marker = '/.tower/worktrees/';
  const index = normalized.indexOf(marker);
  if (index === -1) return cwd;
  return cwd.slice(0, index);
}

/** `state.json` 的最小结构断言（只校验我们**真的会读**的字段形状）。 */
interface RawTowerState {
  version?: unknown;
  base?: unknown;
  mode?: unknown;
  createdAt?: unknown;
  sessionId?: unknown;
  roster?: { agents?: unknown };
  missions?: unknown;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** 解析单个 mission。**所有字段可选处理**（引擎可能新增/改名，缺失即降级不崩）。 */
function parseMission(raw: unknown): TowerMissionView | undefined {
  const m = asRecord(raw);
  if (!m) return undefined;
  const id = str(m['id']);
  if (!id) return undefined; // 无 id 的条目无法在任何 UI 里定位 —— 丢弃而非编造。
  const tasks = asArray(m['tasks']);
  let tasksDone = 0;
  let tasksDropped = 0;
  for (const t of tasks) {
    const task = asRecord(t);
    if (!task) continue;
    if (task['dropped'] === true) tasksDropped += 1;
    else if (task['done'] === true) tasksDone += 1;
  }
  const blockers = asArray(m['blockers']).filter((b): b is string => typeof b === 'string');
  const deps = asArray(m['deps']).filter((d): d is string => typeof d === 'string');
  return {
    id,
    title: str(m['title']) ?? id,
    kind: str(m['kind']) ?? 'build',
    status: str(m['status']) ?? 'planned',
    branch: str(m['branch']) ?? '',
    worktree: str(m['worktree']) ?? '',
    ...(str(m['owner']) === undefined ? {} : { owner: str(m['owner'])! }),
    deps,
    tasksDone,
    tasksTotal: tasks.length,
    tasksDropped,
    ...(blockers.length > 0 ? { blocker: blockers[0]! } : {}),
    blockerCount: blockers.length,
  };
}

/** 解析单个 roster 条目。 */
function parseRosterEntry(raw: unknown): TowerRosterView | undefined {
  const a = asRecord(raw);
  if (!a) return undefined;
  const name = str(a['name']);
  if (!name) return undefined;
  const deathReason = str(a['deathReason']);
  return {
    name,
    kind: str(a['kind']) ?? 'worker',
    ...(str(a['missionId']) === undefined ? {} : { missionId: str(a['missionId'])! }),
    ...(str(a['reviewTarget']) === undefined ? {} : { reviewTarget: str(a['reviewTarget'])! }),
    died: str(a['diedAt']) !== undefined,
    stoppedByUser: deathReason?.trim() === USER_CANCELLED_REASON,
    ...(str(a['deathStatus']) === undefined ? {} : { deathStatus: str(a['deathStatus'])! }),
  };
}

/** frontmatter 解析（引擎 `frontmatter.ts` 同口径：首行 `---`，按第一个 `:` 切分）。 */
export function parseFrontmatter(text: string): { fields: Record<string, string>; body: string } {
  const lines = text.split(/\r?\n/);
  if ((lines[0] ?? '').trim() !== '---') return { fields: {}, body: text.trim() };
  const fields: Record<string, string> = {};
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if ((lines[i] ?? '').trim() === '---') {
      end = i;
      break;
    }
    const line = lines[i] ?? '';
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (key) fields[key] = value;
  }
  if (end === -1) return { fields: {}, body: text.trim() };
  return { fields, body: lines.slice(end + 1).join('\n').trim() };
}

/** 评审文件名前缀（引擎 `reviewFileName`）：`review-<targetSlug>-<reviewer>-r<N>.md`。 */
const REVIEW_FILE_RE = /^review-(.+)\.md$/;

/**
 * 读 reviews/ 目录并按 target 聚合（每 target 取轮次最新的一条）。
 *
 * **必须用 frontmatter 的 `target` 字段二次校验**：引擎的 `targetSlug` 会把 `/` 与 `#`
 * 都换成 `-` 并小写，故 `feat/a-b`、`feat/a/b`、`feat/A-B` 会撞成同一文件名前缀 ——
 * 只信文件名会把别的分支的评审串过来（引擎自己也靠 frontmatter 消歧）。
 *
 * 容错：0 字节文件（`open(...,'wx')` 的写窗口）与 `round` 解析失败一律**跳过**
 * （逐字复刻引擎 `store.ts:1196-1197` 的 `parseInt` + `isNaN` 口径），不报错、不编造。
 */
async function readReviewGate(commsDir: string): Promise<TowerReviewGateView[]> {
  const dir = join(commsDir, 'reviews');
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    return [];
  }
  const best = new Map<string, TowerReviewGateView>();
  for (const file of files) {
    if (!REVIEW_FILE_RE.test(file)) continue;
    let text: string;
    try {
      text = await readFile(join(dir, file), 'utf8');
    } catch {
      continue; // 竞态删除 / 权限 → 跳过
    }
    if (text.length === 0) continue; // 写窗口（0 字节）→ 跳过
    const { fields } = parseFrontmatter(text);
    const target = fields['target'];
    if (!target) continue; // 无 target 无法归组 —— 引擎也依赖它消歧
    // **逐字复刻引擎**（`store.ts:1196-1197` 的 `Number.parseInt(fields['round'] ?? '', 10)`
    // + `Number.isNaN`）。刻意不用 `Number()`/`isInteger()`：两者**反向分叉** ——
    //   · `'2abc'`：parseInt→2（引擎认）／Number→NaN（我们丢）
    //   · `''`    ：parseInt→NaN（引擎丢）／Number→0 且是整数（我们**认成第 0 轮**）
    // 分叉的后果是 UI 显示的「最新轮」与 merge 闸门认定的不是同一条（对抗评审 F6）。
    const round = Number.parseInt(fields['round'] ?? '', 10);
    if (Number.isNaN(round)) continue;
    const prev = best.get(target);
    if (prev && prev.round >= round) continue;
    best.set(target, {
      target,
      round,
      status: fields['status'] ?? 'unknown',
      merge: fields['merge'] ?? 'unknown',
    });
  }
  return [...best.values()].sort((a, b) => a.target.localeCompare(b.target));
}

/** 数目录下的 `.md` 文件（inbox / findings 只需要计数，不解析内容）。 */
async function countMarkdown(dir: string): Promise<number> {
  try {
    const files = await readdir(dir);
    return files.filter((f) => f.endsWith('.md')).length;
  } catch {
    return 0;
  }
}

/**
 * 读取某会话所在仓库的塔快照。
 *
 * **永不抛错** —— 任何失败都归约为一个 `status`，由 UI 给对应文案。
 * 这是刻意的：塔快照是**辅助信息**，读不到不该影响会话本身的任何功能。
 *
 * @param cwd  会话工作目录（内部会解析出 repoRoot）
 * @param ownerSessionId **引擎侧**的会话 id（KAP 的 `session_<uuid>`），不是本程序的
 *   应用会话 id。塔把持有者记在 `state.json.sessionId`，而引擎 `store.adopt()` 拿的是
 *   `sessionCtx.sessionId`（`sessionLifecycleService.createSessionId() = 'session_' + randomUUID()`）。
 *   传本程序的应用 id（裸 `randomUUID()`）会**永不相等于**该值，导致恒返
 *   `owned-by-other-session`。`undefined` = 引擎尚未建会话 → 归属校验放行（无主塔）。
 */
export async function readTowerSnapshot(
  cwd: string,
  ownerSessionId: string | undefined,
): Promise<TowerSnapshot> {
  const empty = (status: TowerSnapshot['status']): TowerSnapshot => ({
    status,
    missions: [],
    roster: [],
    reviewGate: [],
    inboxCount: 0,
    findingsCount: 0,
    readAt: Date.now(),
  });

  if (!cwd) return empty('not-initialized');
  const repoRoot = resolveTowerRepoRoot(cwd);
  const commsDir = join(repoRoot, '.tower', 'comms');
  const stateFile = join(commsDir, 'state.json');

  let raw: string;
  try {
    raw = await readFile(stateFile, 'utf8');
  } catch (err) {
    // 只有**文件不存在**才是「塔尚未初始化」（引擎 load() 同样以「读不到」为未初始化信号）。
    // 权限 / 磁盘错误必须如实归为 `unreadable` —— 一律吞成 not-initialized 会让
    // EACCES 谎报成「塔还没建」，用户按提示去等塔初始化，而真正的问题是读不了盘
    //（对抗评审 F5：`unreadable` 曾是不可达分支，对应词条成死代码）。
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return empty('not-initialized');
    log.warn(SCOPE, 'tower state.json unreadable', {
      ownerSessionId,
      repoRoot,
      code: code ?? 'unknown',
    });
    return empty('unreadable');
  }

  let state: RawTowerState;
  try {
    state = JSON.parse(raw) as RawTowerState;
  } catch {
    // 畸形 JSON：`save()` 是 tmp+rename 原子替换，正常不会读到半截；
    // 真读到说明文件被外部破坏 —— 如实报告，**绝不显示半张表**。
    log.warn(SCOPE, 'tower state.json malformed', { ownerSessionId, repoRoot });
    return empty('malformed');
  }

  if (state.version !== SUPPORTED_STATE_VERSION) {
    log.info(SCOPE, 'tower state version unsupported', {
      ownerSessionId,
      version: typeof state.version === 'number' ? state.version : -1,
    });
    return empty('version-mismatch');
  }

  // 归属校验：塔是工作区级单例，`sessionId` 记的是持有者。
  // 属于别的会话时不展示其数据（上游 transcriptService 对 modes.tower 做过同款归属
  // 修正，说明「A 会话的塔串到 B 会话」是真实存在的坑）。
  // 注意：`sessionId` 是**可选键**（JSON.stringify 丢弃 undefined），故用 undefined 判定，
  // 不用 === null。
  const owner = str(state.sessionId);
  // 只有**两侧都有值**且不等才判「别人的塔」。owner 为 undefined（引擎还没写好键）
  // 或调用方不知道自己的引擎 id（undefined）时都放行 —— 宁可展示，不误报「属于别人」。
  if (owner !== undefined && ownerSessionId !== undefined && owner !== ownerSessionId) {
    return empty('owned-by-other-session');
  }

  const missions = asArray(state.missions)
    .map(parseMission)
    .filter((m): m is TowerMissionView => m !== undefined);
  const roster = asArray(asRecord(state.roster)?.['agents'])
    .map(parseRosterEntry)
    .filter((r): r is TowerRosterView => r !== undefined);

  // reviews / inbox / findings 的读取各自独立容错（单点失败不拖垮整份快照）。
  const [reviewGate, inboxCount, findingsCount] = await Promise.all([
    readReviewGate(commsDir).catch(() => [] as TowerReviewGateView[]),
    countMarkdown(join(commsDir, 'inbox')),
    countMarkdown(join(commsDir, 'findings')),
  ]);

  return {
    status: 'ok',
    ...(str(state.base) === undefined ? {} : { base: str(state.base)! }),
    ...(str(state.mode) === undefined ? {} : { mode: str(state.mode)! }),
    ...(str(state.createdAt) === undefined ? {} : { createdAt: str(state.createdAt)! }),
    missions,
    roster,
    reviewGate,
    inboxCount,
    findingsCount,
    readAt: Date.now(),
  };
}
