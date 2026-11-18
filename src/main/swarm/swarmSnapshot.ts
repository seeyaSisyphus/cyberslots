/**
 * swarmSnapshot — Antigravity 原生 Swarm 本地状态与消息板的**只读**读取器。
 *
 * 数据来源（`<appDataDir>/brain/<engineSessionId>/.system_generated/swarm/`）：
 *   · `swarm.json`   —— `{ version, backend, swarm_id, created_at }`
 *   · `members.json` —— `{ title, members: { [name]: { conversation_id, role, wake_mode, phase, killed, model, ... } } }`
 *   · `board.jsonl`  —— 追加式 JSONL：`{ seq, agent, text, time, kind?, channel? }`
 *   · `plan.json`    —— 可选概览计划（`swarm_pane` 技能写入：`{ goal, tasks, threads }`）
 *
 * 安全与真实性边界：
 *   · **严格只读**：只 import `readFile` / `readFileSync` / `stat` / `statSync`，绝不写盘、不删锁、不长持句柄；
 *   · **忽略 `.tmp` 写窗口**：半行 JSONL 或空字节文件容错跳过，不因并发写瞬间抛异常；
 *   · **存活态对账（`runtimeLive`）**：当宿主侧引擎进程未运行（冷启动 / 已挂起 / 异常退出）时，
 *     磁盘残留的 `wake_mode === 'working'` 如实折算为 `'stopped'`（对齐官方 `native_swarm` 规范），
 *     绝不把死进程遗留状态谎报为「运行中」。
 */
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

import {
  isSwarmAuxiliaryMember,
  isSwarmCoordinator,
  isSwarmDonePost,
  type SwarmBoardPost,
  type SwarmBoardView,
  type SwarmMemberState,
  type SwarmMemberView,
  type SwarmPlanThreadView,
  type SwarmPlanView,
  type SwarmSnapshot,
} from '@shared/swarmRail';
import { cutText } from '@shared/text';

import { log } from '../log/logger';
import {
  isValidSwarmSessionId,
  resolveAnchoredSwarmFile,
  resolveSwarmDir,
  resolveSwarmLocation,
  type SwarmResolveOptions,
} from './swarmPath';

const SCOPE = 'swarm';
const MAX_JSON_FILE_BYTES = 512 * 1024;
const MAX_BOARD_FILE_BYTES = 4 * 1024 * 1024;
const RECENT_POST_PREVIEW_COUNT = 5;
const RECENT_POST_PREVIEW_CHARS = 400;
const DEFAULT_BOARD_LIMIT = 200;
const MAX_BOARD_RESPONSE_CHARS = 512 * 1024;
const READ_ONLY_NOFOLLOW_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

export interface ReadSwarmSnapshotOptions extends SwarmResolveOptions {
  /** 当前会话的引擎 ACP 进程是否处于存活已启动态；缺省 `false`（冷读保守判 stopped）。 */
  runtimeLive?: boolean;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function rawStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function stripBom(raw: string): string {
  return raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
}

function parseJsonRecord(raw: string): Record<string, unknown> {
  const rec = asRecord(JSON.parse(stripBom(raw)));
  if (!rec) throw new SyntaxError('Expected JSON object');
  return rec;
}

function parseBoardLines(raw: string): SwarmBoardPost[] {
  const posts: SwarmBoardPost[] = [];
  for (const rawLine of stripBom(raw).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const rec = asRecord(parsed);
    if (!rec) continue;
    const seq = num(rec['seq']);
    const agent = str(rec['agent']);
    const text = rawStr(rec['text']);
    if (seq === undefined || !agent || text === undefined) continue;
    posts.push({
      seq,
      agent,
      text,
      ...(str(rec['time']) ? { time: str(rec['time'])! } : {}),
      ...(str(rec['kind']) ? { kind: str(rec['kind'])! } : {}),
      ...(str(rec['channel']) ? { channel: str(rec['channel'])! } : {}),
    });
  }
  posts.sort((a, b) => a.seq - b.seq);
  return posts;
}

function parsePlan(raw: string | undefined): SwarmPlanView | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(raw));
  } catch {
    return undefined;
  }
  const rec = asRecord(parsed);
  if (!rec) return undefined;
  const goal = asRecord(rec['goal']);
  const goalTitle = str(goal?.['title']);
  const goalLine = str(goal?.['line']);
  const rawTasks = asRecord(rec['tasks']);
  let tasks: Record<string, string> | undefined;
  if (rawTasks) {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawTasks)) {
      const val = str(v);
      if (k && val) clean[k] = val;
    }
    if (Object.keys(clean).length > 0) tasks = clean;
  }
  const threads: SwarmPlanThreadView[] = [];
  if (Array.isArray(rec['threads'])) {
    for (const item of rec['threads']) {
      const t = asRecord(item);
      const id = str(t?.['id']);
      const title = str(t?.['title']);
      if (!id || !title) continue;
      const memberTasks = Array.isArray(t?.['tasks'])
        ? t['tasks'].filter((x): x is string => typeof x === 'string' && x.length > 0)
        : [];
      threads.push({
        id,
        title,
        ...(str(t?.['goal']) ? { goal: str(t?.['goal'])! } : {}),
        tasks: memberTasks,
      });
    }
  }
  if (!goalTitle && !goalLine && !tasks && threads.length === 0) return undefined;
  return {
    ...(goalTitle ? { goalTitle } : {}),
    ...(goalLine ? { goalLine } : {}),
    ...(tasks ? { tasks } : {}),
    threads,
  };
}

function deriveMemberState(
  rec: Record<string, unknown>,
  runtimeLive: boolean,
): SwarmMemberState {
  if (rec['killed'] === true) return 'killed';
  const phase = str(rec['phase'])?.toUpperCase();
  const desired = str(rec['desired_state'])?.toUpperCase();
  if (phase === 'STOPPED' || desired === 'STOPPED') return 'stopped';
  if (!runtimeLive) return 'stopped';
  const wakeMode = str(rec['wake_mode'])?.toLowerCase();
  if (wakeMode === 'working') return 'working';
  return 'waiting';
}

interface RawSwarmFiles {
  swarmRaw?: string;
  membersRaw?: string;
  boardRaw?: string;
  planRaw?: string;
}

function buildSnapshotResult(
  files: RawSwarmFiles,
  runtimeLive: boolean,
  readAt: number,
): { snapshot: SwarmSnapshot; posts: SwarmBoardPost[] } {
  const fail = (status: 'malformed'): { snapshot: SwarmSnapshot; posts: SwarmBoardPost[] } => ({
    snapshot: { status, headSeq: 0, postCount: 0, swarmDone: false, members: [], recentPosts: [], readAt },
    posts: [],
  });

  let swarmMeta: Record<string, unknown> | undefined;
  if (files.swarmRaw !== undefined) {
    if (!files.swarmRaw) return fail('malformed');
    try {
      swarmMeta = parseJsonRecord(files.swarmRaw);
    } catch {
      return fail('malformed');
    }
  }

  let membersRoot: Record<string, unknown> | undefined;
  if (files.membersRaw !== undefined) {
    if (!files.membersRaw) return fail('malformed');
    try {
      membersRoot = parseJsonRecord(files.membersRaw);
    } catch {
      return fail('malformed');
    }
  }

  const rawMembersMap = asRecord(membersRoot?.['members']) ?? {};
  const coordinatorNames = new Set<string>(['coordinator']);
  const mentionPatterns = new Map<string, RegExp>();
  for (const [name, rawVal] of Object.entries(rawMembersMap)) {
    const m = asRecord(rawVal);
    if (!m || !name) continue;
    const role = str(m['role']) ?? (name === 'coordinator' ? 'coordinator' : 'worker');
    if (isSwarmCoordinator({ name, role })) {
      coordinatorNames.add(name);
    } else if (!isSwarmAuxiliaryMember(name)) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      mentionPatterns.set(name, new RegExp(`(?:^|\\s)@${escaped}(?=$|[\\s,，:：.!?！？])`, 'i'));
    }
  }

  const posts = files.boardRaw ? parseBoardLines(files.boardRaw) : [];
  const headSeq = posts.at(-1)?.seq ?? 0;

  // 按 seq 顺序扫描消息板：多波次复用同一 swarm 目录时，后续协调者 @mention / brief 或业务帖会自动重置前一轮结项态。
  const lastPostByAgent = new Map<string, { seq: number; time?: string }>();
  const doneAgents = new Set<string>();
  let coordinatorPostedDone = false;
  for (const post of posts) {
    lastPostByAgent.set(post.agent, {
      seq: post.seq,
      ...(post.time ? { time: post.time } : {}),
    });
    if (coordinatorNames.has(post.agent)) {
      if (post.kind !== 'brief' && isSwarmDonePost(post.text)) {
        coordinatorPostedDone = true;
      } else {
        coordinatorPostedDone = false;
        for (const [workerName, re] of mentionPatterns) {
          if (re.test(post.text)) doneAgents.delete(workerName);
        }
      }
      continue;
    }
    if (!isSwarmAuxiliaryMember(post.agent)) coordinatorPostedDone = false;
    if (post.kind !== 'brief' && isSwarmDonePost(post.text)) {
      doneAgents.add(post.agent);
    }
  }

  const members: SwarmMemberView[] = [];
  let coordinatorReadSeq = 0;
  let coordinatorWorking = false;

  for (const [name, rawVal] of Object.entries(rawMembersMap)) {
    const m = asRecord(rawVal);
    if (!m || !name) continue;
    const role = str(m['role']) ?? (name === 'coordinator' ? 'coordinator' : 'worker');
    const killed = m['killed'] === true;
    const state = deriveMemberState(m, runtimeLive);
    const lastReadSeq = num(m['last_read_seq']);
    const postStat = lastPostByAgent.get(name);
    const model = str(m['applied_model']) ?? str(m['model']) ?? str(m['desired_model']);
    const conversationId = str(m['conversation_id']);
    const workspaceMode = str(m['workspace_mode']);
    const channels = Array.isArray(m['channels'])
      ? m['channels'].filter((c): c is string => typeof c === 'string' && c.length > 0)
      : undefined;
    const isCoord = isSwarmCoordinator({ name, role });
    const auxiliary = !isCoord && isSwarmAuxiliaryMember(name);
    const completed = !isCoord && !auxiliary && state !== 'working' && doneAgents.has(name);

    if (isCoord) {
      coordinatorReadSeq = lastReadSeq ?? 0;
      coordinatorWorking = state === 'working';
    }

    members.push({
      name,
      ...(conversationId ? { conversationId } : {}),
      role,
      ...(model ? { model } : {}),
      ...(workspaceMode ? { workspaceMode } : {}),
      state,
      auxiliary,
      completed,
      killed,
      ...(lastReadSeq !== undefined ? { lastReadSeq } : {}),
      ...(postStat ? { lastPostSeq: postStat.seq } : {}),
      ...(postStat?.time ? { lastPostTime: postStat.time } : {}),
      ...(channels && channels.length > 0 ? { channels } : {}),
    });
  }

  // 排序：working → waiting/done → auxiliary → coordinator
  members.sort((a, b) => {
    const rank = (m: SwarmMemberView): number => {
      if (isSwarmCoordinator(m)) return 3;
      if (m.auxiliary) return 2;
      if (m.state === 'working') return 0;
      return 1;
    };
    const dr = rank(a) - rank(b);
    return dr !== 0 ? dr : a.name.localeCompare(b.name);
  });

  const nonAuxWorkers = members.filter((m) => !isSwarmCoordinator(m) && !m.auxiliary);
  const anyBusinessWorking = nonAuxWorkers.some((m) => m.state === 'working');
  const allWorkersSettled =
    nonAuxWorkers.length > 0 &&
    nonAuxWorkers.every((m) => m.state !== 'working' && (m.completed || m.killed));
  const swarmDone =
    !coordinatorWorking &&
    !anyBusinessWorking &&
    (coordinatorPostedDone || (allWorkersSettled && headSeq <= coordinatorReadSeq));

  const title = str(membersRoot?.['title']);
  const swarmId = str(swarmMeta?.['swarm_id']);
  const createdAt = str(swarmMeta?.['created_at']);
  const plan = parsePlan(files.planRaw);
  const recentPosts = posts.slice(-RECENT_POST_PREVIEW_COUNT).map((post) => ({
    ...post,
    text: cutText(post.text, RECENT_POST_PREVIEW_CHARS),
  }));

  return {
    snapshot: {
      status: 'ok',
      ...(title ? { title } : {}),
      ...(swarmId ? { swarmId } : {}),
      ...(createdAt ? { createdAt } : {}),
      headSeq,
      postCount: posts.length,
      swarmDone,
      members,
      recentPosts,
      ...(plan ? { plan } : {}),
      readAt,
    },
    posts,
  };
}

function isMissingFileError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

class SwarmMalformedFileError extends Error {}

function trimLeadingPartialLine(raw: string): string {
  const nl = raw.indexOf('\n');
  return nl >= 0 ? raw.slice(nl + 1) : '';
}

function readBoundedFileSync(
  file: string | undefined,
  maxBytes: number,
  mode: 'json' | 'jsonl' | 'optional',
): string | undefined {
  if (!file) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(file, READ_ONLY_NOFOLLOW_FLAGS);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      if (mode === 'optional') return undefined;
      throw new Error('Swarm path is not a regular file');
    }
    if (st.size === 0) {
      if (mode === 'json') throw new SwarmMalformedFileError('Empty JSON file');
      return '';
    }
    if (st.size > maxBytes && mode !== 'jsonl') {
      if (mode === 'json') throw new SwarmMalformedFileError('JSON file exceeds size limit');
      return undefined;
    }
    const readLen = Math.min(st.size, maxBytes);
    const offset = st.size > maxBytes ? st.size - maxBytes : 0;
    const buf = Buffer.allocUnsafe(readLen);
    let filled = 0;
    while (filled < readLen) {
      const n = readSync(fd, buf, filled, readLen - filled, offset + filled);
      if (n <= 0) break;
      filled += n;
    }
    const text = buf.subarray(0, filled).toString('utf8');
    return offset > 0 ? trimLeadingPartialLine(text) : text;
  } catch (err) {
    if (isMissingFileError(err) || mode === 'optional') return undefined;
    throw err;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

async function readBoundedFileAsync(
  file: string | undefined,
  maxBytes: number,
  mode: 'json' | 'jsonl' | 'optional',
): Promise<string | undefined> {
  if (!file) return undefined;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, READ_ONLY_NOFOLLOW_FLAGS);
    const st = await handle.stat();
    if (!st.isFile()) {
      if (mode === 'optional') return undefined;
      throw new Error('Swarm path is not a regular file');
    }
    if (st.size === 0) {
      if (mode === 'json') throw new SwarmMalformedFileError('Empty JSON file');
      return '';
    }
    if (st.size > maxBytes && mode !== 'jsonl') {
      if (mode === 'json') throw new SwarmMalformedFileError('JSON file exceeds size limit');
      return undefined;
    }
    const readLen = Math.min(st.size, maxBytes);
    const offset = st.size > maxBytes ? st.size - maxBytes : 0;
    const buf = Buffer.allocUnsafe(readLen);
    let filled = 0;
    while (filled < readLen) {
      const { bytesRead } = await handle.read(buf, filled, readLen - filled, offset + filled);
      if (bytesRead <= 0) break;
      filled += bytesRead;
    }
    const text = buf.subarray(0, filled).toString('utf8');
    return offset > 0 ? trimLeadingPartialLine(text) : text;
  } catch (err) {
    if (isMissingFileError(err) || mode === 'optional') return undefined;
    throw err;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function readSnapshotBundleSync(opts: ReadSwarmSnapshotOptions): {
  snapshot: SwarmSnapshot;
  posts: SwarmBoardPost[];
} {
  const readAt = Date.now();
  try {
    const swarmDir = resolveSwarmDir(opts);
    if (!swarmDir) {
      return {
        snapshot: { status: 'not-initialized', headSeq: 0, postCount: 0, swarmDone: false, members: [], recentPosts: [], readAt },
        posts: [],
      };
    }
    const swarmFile = resolveAnchoredSwarmFile(swarmDir, 'swarm.json');
    const membersFile = resolveAnchoredSwarmFile(swarmDir, 'members.json');
    const boardFile = resolveAnchoredSwarmFile(swarmDir, 'board.jsonl');
    const planFile = resolveAnchoredSwarmFile(swarmDir, 'plan.json');
    if (!swarmFile && !membersFile && !boardFile) {
      return {
        snapshot: { status: 'not-initialized', headSeq: 0, postCount: 0, swarmDone: false, members: [], recentPosts: [], readAt },
        posts: [],
      };
    }
    return buildSnapshotResult(
      {
        swarmRaw: readBoundedFileSync(swarmFile, MAX_JSON_FILE_BYTES, 'json'),
        membersRaw: readBoundedFileSync(membersFile, MAX_JSON_FILE_BYTES, 'json'),
        boardRaw: readBoundedFileSync(boardFile, MAX_BOARD_FILE_BYTES, 'jsonl'),
        planRaw: readBoundedFileSync(planFile, MAX_JSON_FILE_BYTES, 'optional'),
      },
      opts.runtimeLive === true,
      readAt,
    );
  } catch (err) {
    if (err instanceof SwarmMalformedFileError) {
      return {
        snapshot: { status: 'malformed', headSeq: 0, postCount: 0, swarmDone: false, members: [], recentPosts: [], readAt },
        posts: [],
      };
    }
    log.warn(SCOPE, 'failed to read swarm snapshot sync', { engineSessionId: opts.engineSessionId }, err);
    return {
      snapshot: { status: 'unreadable', headSeq: 0, postCount: 0, swarmDone: false, members: [], recentPosts: [], readAt },
      posts: [],
    };
  }
}

/** 同步只读快照（供适配器内部同步关联 `[swarm] new board message #N` 与结项状态；永不抛错）。 */
export function readSwarmSnapshotSync(opts: ReadSwarmSnapshotOptions): SwarmSnapshot {
  return readSnapshotBundleSync(opts).snapshot;
}

/** 异步只读快照（供主进程会话协调器、IPC 与远程 RPC 读取；永不抛错）。 */
export async function readSwarmSnapshot(opts: ReadSwarmSnapshotOptions): Promise<SwarmSnapshot> {
  const readAt = Date.now();
  try {
    const swarmDir = resolveSwarmDir(opts);
    if (!swarmDir) {
      return { status: 'not-initialized', headSeq: 0, postCount: 0, swarmDone: false, members: [], recentPosts: [], readAt };
    }
    const swarmFile = resolveAnchoredSwarmFile(swarmDir, 'swarm.json');
    const membersFile = resolveAnchoredSwarmFile(swarmDir, 'members.json');
    const boardFile = resolveAnchoredSwarmFile(swarmDir, 'board.jsonl');
    const planFile = resolveAnchoredSwarmFile(swarmDir, 'plan.json');
    if (!swarmFile && !membersFile && !boardFile) {
      return { status: 'not-initialized', headSeq: 0, postCount: 0, swarmDone: false, members: [], recentPosts: [], readAt };
    }
    const [swarmRaw, membersRaw, boardRaw, planRaw] = await Promise.all([
      readBoundedFileAsync(swarmFile, MAX_JSON_FILE_BYTES, 'json'),
      readBoundedFileAsync(membersFile, MAX_JSON_FILE_BYTES, 'json'),
      readBoundedFileAsync(boardFile, MAX_BOARD_FILE_BYTES, 'jsonl'),
      readBoundedFileAsync(planFile, MAX_JSON_FILE_BYTES, 'optional'),
    ]);
    return buildSnapshotResult({ swarmRaw, membersRaw, boardRaw, planRaw }, opts.runtimeLive === true, readAt).snapshot;
  } catch (err) {
    if (err instanceof SwarmMalformedFileError) {
      return { status: 'malformed', headSeq: 0, postCount: 0, swarmDone: false, members: [], recentPosts: [], readAt };
    }
    log.warn(SCOPE, 'failed to read swarm snapshot', { engineSessionId: opts.engineSessionId }, err);
    return { status: 'unreadable', headSeq: 0, postCount: 0, swarmDone: false, members: [], recentPosts: [], readAt };
  }
}

/** 按序号或范围查询单条或某成员最新消息（单次读盘同时拿回快照与完整帖，供子代理卡回填真实结项正文）。 */
export function lookupSwarmBoardPostSync(
  opts: SwarmResolveOptions & { seq?: number; endSeq?: number; memberConversationId?: string },
): { post?: SwarmBoardPost; member?: SwarmMemberView; snapshot: SwarmSnapshot } {
  const { snapshot, posts } = readSnapshotBundleSync({ ...opts, runtimeLive: true });
  if (snapshot.status !== 'ok') return { snapshot };
  const member = opts.memberConversationId
    ? snapshot.members.find((m) => m.conversationId === opts.memberConversationId)
    : undefined;
  let post: SwarmBoardPost | undefined;
  if (opts.seq !== undefined) {
    if (opts.endSeq !== undefined && opts.endSeq > opts.seq) {
      const inRange = posts.filter((p) => p.seq >= opts.seq! && p.seq <= opts.endSeq!);
      for (let i = inRange.length - 1; i >= 0; i -= 1) {
        if (isSwarmDonePost(inRange[i]!.text)) {
          post = inRange[i];
          break;
        }
      }
      post ??= inRange.at(-1);
    } else {
      post = posts.find((p) => p.seq === opts.seq);
    }
  }
  if (!post && member) {
    let latestNonBrief: SwarmBoardPost | undefined;
    for (let i = posts.length - 1; i >= 0; i -= 1) {
      const p = posts[i]!;
      if (p.agent !== member.name || p.kind === 'brief') continue;
      latestNonBrief ??= p;
      if (member.completed && isSwarmDonePost(p.text)) {
        post = p;
        break;
      }
    }
    post ??= latestNonBrief;
  }
  return { ...(post ? { post } : {}), ...(member ? { member } : {}), snapshot };
}

/** 读取完整 Swarm 消息板（按 `seq` 升序返回尾部 `limit` 条并控字符预算，不修改任何游标）。 */
export async function readSwarmBoard(
  opts: SwarmResolveOptions & { limit?: number },
): Promise<SwarmBoardView> {
  try {
    const swarmDir = resolveSwarmDir(opts);
    if (!swarmDir) {
      return { ok: false, reason: 'not-initialized', headSeq: 0, posts: [], omitted: 0 };
    }
    const swarmFile = resolveAnchoredSwarmFile(swarmDir, 'swarm.json');
    const membersFile = resolveAnchoredSwarmFile(swarmDir, 'members.json');
    const boardFile = resolveAnchoredSwarmFile(swarmDir, 'board.jsonl');
    if (!swarmFile && !membersFile && !boardFile) {
      return { ok: false, reason: 'not-initialized', headSeq: 0, posts: [], omitted: 0 };
    }
    const [swarmRaw, membersRaw, boardRaw] = await Promise.all([
      readBoundedFileAsync(swarmFile, MAX_JSON_FILE_BYTES, 'json'),
      readBoundedFileAsync(membersFile, MAX_JSON_FILE_BYTES, 'json'),
      readBoundedFileAsync(boardFile, MAX_BOARD_FILE_BYTES, 'jsonl'),
    ]);
    if (swarmRaw !== undefined) {
      if (!swarmRaw) return { ok: false, reason: 'malformed', headSeq: 0, posts: [], omitted: 0 };
      try {
        parseJsonRecord(swarmRaw);
      } catch {
        return { ok: false, reason: 'malformed', headSeq: 0, posts: [], omitted: 0 };
      }
    }
    let title: string | undefined;
    if (membersRaw !== undefined) {
      if (!membersRaw) return { ok: false, reason: 'malformed', headSeq: 0, posts: [], omitted: 0 };
      try {
        const parsed = parseJsonRecord(membersRaw);
        title = str(parsed['title']);
      } catch {
        return { ok: false, reason: 'malformed', headSeq: 0, posts: [], omitted: 0 };
      }
    }
    const allPosts = boardRaw ? parseBoardLines(boardRaw) : [];
    const headSeq = allPosts.at(-1)?.seq ?? 0;
    const rawLimit =
      typeof opts.limit === 'number' && Number.isFinite(opts.limit)
        ? Math.trunc(opts.limit)
        : DEFAULT_BOARD_LIMIT;
    const cap = Math.max(1, Math.min(500, rawLimit));
    const tail = allPosts.slice(-cap);
    const picked: SwarmBoardPost[] = [];
    let chars = 0;
    for (let i = tail.length - 1; i >= 0; i -= 1) {
      const p = tail[i]!;
      const cost = p.text.length + p.agent.length + 32;
      if (picked.length > 0 && chars + cost > MAX_BOARD_RESPONSE_CHARS) break;
      if (cost > MAX_BOARD_RESPONSE_CHARS) {
        const textBudget = Math.max(256, MAX_BOARD_RESPONSE_CHARS - p.agent.length - 64);
        picked.push({ ...p, text: cutText(p.text, textBudget) });
        chars += textBudget + p.agent.length + 32;
        break;
      }
      picked.push(p);
      chars += cost;
    }
    picked.reverse();
    const omitted = Math.max(0, allPosts.length - picked.length);
    return {
      ok: true,
      ...(title ? { title } : {}),
      headSeq,
      posts: picked,
      omitted,
    };
  } catch (err) {
    if (err instanceof SwarmMalformedFileError) {
      return { ok: false, reason: 'malformed', headSeq: 0, posts: [], omitted: 0 };
    }
    log.warn(SCOPE, 'failed to read swarm board', { engineSessionId: opts.engineSessionId }, err);
    return { ok: false, reason: 'unreadable', headSeq: 0, posts: [], omitted: 0 };
  }
}

/**
 * 校验某非协调者 `conversation_id` 是否确属当前会话的 Swarm 成员，提取消息板任务书（brief），
 * 并返回严格锚定到同一账号槽 `brain` 根下的 `sessionFile`。
 */
export async function inspectSwarmMemberAccess(
  opts: SwarmResolveOptions & { memberConversationId: string },
): Promise<{ allowed: boolean; brief?: string; sessionFile?: string }> {
  if (!isValidSwarmSessionId(opts.memberConversationId)) return { allowed: false };
  const snap = await readSwarmSnapshot({ ...opts, runtimeLive: false });
  if (snap.status !== 'ok') return { allowed: false };
  const member = snap.members.find(
    (m) => m.conversationId === opts.memberConversationId && !isSwarmCoordinator(m),
  );
  if (!member) return { allowed: false };
  const loc = resolveSwarmLocation(opts);
  if (!loc) return { allowed: false };
  let brief: string | undefined;
  const boardFile = resolveAnchoredSwarmFile(loc.swarmDir, 'board.jsonl');
  const boardRaw = await readBoundedFileAsync(boardFile, MAX_BOARD_FILE_BYTES, 'jsonl').catch(() => undefined);
  const posts = boardRaw ? parseBoardLines(boardRaw) : snap.recentPosts;
  const escaped = member.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mentionWordRe = new RegExp(`(?:^|\\s)@${escaped}(?=$|[\\s,，:：])`, 'i');
  const leadingMentionRe = new RegExp(`^\\s*@${escaped}(?=$|[\\s,，:：])\\s*`, 'i');
  for (let i = posts.length - 1; i >= 0; i -= 1) {
    const p = posts[i]!;
    if (p.kind === 'brief' && mentionWordRe.test(p.text)) {
      brief = p.text.replace(leadingMentionRe, '').trim() || p.text;
      break;
    }
  }
  const sessionFile = join(
    loc.brainRoot,
    opts.memberConversationId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  return { allowed: true, ...(brief ? { brief } : {}), sessionFile };
}

export async function swarmMemberBelongsToSession(
  opts: SwarmResolveOptions & { memberConversationId: string },
): Promise<boolean> {
  const res = await inspectSwarmMemberAccess(opts);
  return res.allowed;
}
