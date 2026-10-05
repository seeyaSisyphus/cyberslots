/**
 * 用户气泡泄露引擎信封的回归锚点（2026-09-29 用户实拍）。
 *
 * 现场：用户用选区魔法贴发了一条提问，气泡里在自己的问题**上方**多出一整段
 * `用户引用了以下代码选区（来自文件预览…）` + `<selection path=…>` 机器文本。
 *
 * 成因（迁移到主进程权威消息库时引入）：渲染层把「引擎下发文本」当成了显示
 * 文本落库 —— `sessionPrompt.text` 同时承载两件事（信封 + 提问），主进程
 * `appendUserMessageFromPrompt` 原样存下，ops 回声把乐观气泡原位替换成带信封
 * 的那条。同类漏网还有 sidechat 只读护栏（`SIDECHAT_GUARD`）。
 *
 * 三条不变量：
 *  ① 落库文本 = 显示文本（信封只随请求下发，绝不进消息库）；
 *  ② 引擎收到的文本 = 原样（信封仍在，AI 的上下文不受影响）；
 *  ③ 已落盘的历史脏行在**加载期**就地收敛（消息库是权威真源，渲染层不做
 *     视图层改判 —— 契约 210），且幂等。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, EngineEventEnvelope, EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import type { ChatSelection, CodeSelection } from '@shared/types';
import { serializeSelections } from '@shared/selectionChips';

import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
const managers: SessionManager[] = [];
afterEach(async () => {
  for (const sm of managers.splice(0)) await sm.flushMessageWrites().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-envelope-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  const sm = new SessionManager(
    {
      get: () =>
        ({
          cnyRate: 7.2,
          workspaceAutoTrust: true,
          workspaces: [],
          engineDefaults: {},
          browserUse: { enabled: false },
          vision: { enabled: false, targets: [] },
          mcpManager: false,
          mcpServers: [],
          errorRetry: { enabled: false },
          notifications: { taskComplete: false, error: false },
        }),
    } as never,
    {} as never,
    {} as never,
    {} as never,
    { ensure: vi.fn(async () => ({ origin: 'http://127.0.0.1:1', gen: 1 })) } as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  managers.push(sm);
  return sm;
}

type Internals = {
  sessions: Map<string, { meta: SessionMeta; adapter?: unknown }>;
  messageStore: { append: (s: string, m: UnifiedMessage) => void; get: (s: string) => UnifiedMessage[] };
  onEngineEvent: (id: string, e: EngineEvent) => void;
  attach: (t: unknown) => void;
};

function injectSession(sm: SessionManager, id: string, engine: EngineId): void {
  (sm as unknown as Internals).sessions.set(id, {
    meta: {
      id,
      engine,
      title: id,
      cwd: 'D:/repo',
      chatMode: 'work',
      modelId: 'deepseek-chat',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
    } as SessionMeta,
    adapter: null,
  });
}

/** 捕获引擎实际收到的下发文本（信封必须原样送达 AI）。 */
function attachFakeAdapter(sm: SessionManager, id: string, texts: string[]): void {
  (sm as unknown as Internals).sessions.get(id)!.adapter = {
    prompt: async (t: string) => {
      texts.push(t);
    },
    cancel: async () => undefined,
    dispose: async () => undefined,
    snapshotInFlightUsage: () => null,
  };
}

function attachTarget(sm: SessionManager): EngineEventEnvelope[][] {
  const batches: EngineEventEnvelope[][] = [];
  (sm as unknown as Internals).attach({
    isDestroyed: () => false,
    send: (_ch: string, batch: EngineEventEnvelope[]) => batches.push(batch),
  });
  return batches;
}

const codeSel: CodeSelection = {
  id: 'sel-1',
  path: 'D:/repo/src/tracer.js',
  fileName: 'tracer.js',
  ext: 'js',
  startLine: 116,
  endLine: 119,
  text: 'const a = 1;\nconst b = 2;',
};

describe('用户气泡不得泄露引擎信封（选区魔法贴）', () => {
  it('★ prompt 落库取显示文本：气泡无信封，引擎仍收到信封', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    const texts: string[] = [];
    attachFakeAdapter(sm, 's1', texts);
    const batches = attachTarget(sm);

    const typed = '这里有必要初始化url吗，时序正确吗';
    const engineText = serializeSelections([codeSel]) + typed;
    await sm.prompt('s1', engineText, undefined, undefined, 'u-1', 'user', {
      selections: [codeSel],
      displayText: typed,
    });

    // ① 落库 = 显示文本（信封不在），且选区快照保留（气泡按它渲染胶囊）
    const stored = sm.getMessages('s1').find((m) => m.id === 'u-1');
    expect(stored).toMatchObject({ kind: 'user', text: typed });
    expect((stored as Extract<UnifiedMessage, { kind: 'user' }>).selections).toHaveLength(1);
    // ② 引擎收到的仍是完整信封 + 提问
    expect(texts).toHaveLength(1);
    expect(texts[0]).toBe(engineText);
    expect(texts[0]!.startsWith('用户引用了以下代码选区')).toBe(true);
    // ③ 下发渲染层的 ops（若有）也只会是显示文本（乐观气泡原位替换后不会闪现信封）
    const put = batches
      .flat()
      .flatMap((e) => e.ops ?? [])
      .filter((o) => o.op === 'put' && o.id === 'u-1');
    for (const op of put) {
      if (op.op === 'put') expect(op.msg.kind === 'user' && op.msg.text).toBe(typed);
    }
    // ④ 全库扫描：任何一条消息都不含信封开头（迁移前的脏行形态）
    for (const m of sm.getMessages('s1')) {
      if ('text' in m) expect(m.text.startsWith('用户引用了以下代码选区')).toBe(false);
    }
  });

  it('★ 缺省 displayText 时行为不变（主进程来源 cron/race 无信封）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    const texts: string[] = [];
    attachFakeAdapter(sm, 's1', texts);
    await sm.prompt('s1', '定时任务正文', undefined, undefined, 'u-2', 'auto');
    const stored = sm.getMessages('s1').find((m) => m.id === 'u-2');
    expect(stored).toMatchObject({ kind: 'user', text: '定时任务正文' });
    expect(texts[0]).toBe('定时任务正文');
  });

  it('★ steer 回显取显示文本：排队项引导进回合后气泡无信封', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    const texts: string[] = [];
    const s = (sm as unknown as Internals).sessions.get('s1')!;
    s.adapter = {
      prompt: async (t: string) => {
        texts.push(t);
      },
      // 无确认能力的引擎：接受即回显（kimi ACP 路径）
      steer: async (t: string) => {
        texts.push(t);
        return true;
      },
      cancel: async () => undefined,
      dispose: async () => undefined,
      snapshotInFlightUsage: () => null,
    };
    const typed = '改成先判空再初始化';
    await sm.steer('s1', serializeSelections([codeSel]) + typed, undefined, 'q-1', typed);
    // 引擎收到信封
    expect(texts[0]!.startsWith('用户引用了以下代码选区')).toBe(true);
    // 回显（落库 + 渲染层）只有显示文本
    const echoed = sm.getMessages('s1').find((m) => m.id === 'q-1');
    expect(echoed).toMatchObject({ kind: 'user', text: typed });
  });

  it('★ 加载期收敛：历史脏行（信封 + 护栏）就地剥离且幂等', async () => {
    const typed = '这里有必要初始化url吗，时序正确吗';
    const polluted: UnifiedMessage[] = [
      {
        kind: 'user',
        id: 'old-1',
        turnId: 1,
        // 迁移前的落库形态：引擎下发文本（信封 + 提问）整段存进了 text
        text: serializeSelections([codeSel]) + typed,
        selections: [codeSel],
        createdAt: 1,
      },
      // sidechat 只读护栏同样漏进过气泡（渲染层 enginePrefix）
      {
        kind: 'user',
        id: 'old-2',
        turnId: 2,
        text: `【只读分支约束】本消息来自只读 sidechat：只允许阅读文件与回答问题，禁止一切写入/编辑/执行命令/创建计划文件等有副作用操作，也不要进入任何 Plan 工作流，直接用文字作答。\n\n这是分支提问`,
        createdAt: 2,
      },
      // 用户自己打的普通提问：必须原样保留（绝不误删）
      { kind: 'user', id: 'old-3', turnId: 3, text: '普通提问', createdAt: 3 },
    ];
    mkdirSync(join(state.dir, 'messages'), { recursive: true });
    writeFileSync(join(state.dir, 'messages', 's1.json'), JSON.stringify(polluted), 'utf8');

    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    const msgs = sm.getMessages('s1');
    expect(msgs.find((m) => m.id === 'old-1')).toMatchObject({ kind: 'user', text: typed });
    expect(msgs.find((m) => m.id === 'old-2')).toMatchObject({ kind: 'user', text: '这是分支提问' });
    expect(msgs.find((m) => m.id === 'old-3')).toMatchObject({ kind: 'user', text: '普通提问' });

    // 幂等：整理结果随下次快照落盘，重载不再变动
    await sm.flushMessageWrites('s1');
    const sm2 = makeSM();
    injectSession(sm2, 's1', 'claude');
    expect(sm2.getMessages('s1').map((m) => ('text' in m ? m.text : ''))).toEqual(
      msgs.map((m) => ('text' in m ? m.text : '')),
    );
  });

  it('★ 剥离判据零启发式：正文里复述信封文字不误删', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    const innocent = '用户引用了以下代码选区（来自文件预览，内容为添加时的快照）：这是我在文档里抄的话，不是信封';
    const polluted: UnifiedMessage[] = [
      { kind: 'user', id: 'x-1', turnId: 1, text: innocent, selections: [codeSel], createdAt: 1 },
    ];
    mkdirSync(join(state.dir, 'messages'), { recursive: true });
    writeFileSync(join(state.dir, 'messages', 's2.json'), JSON.stringify(polluted), 'utf8');
    injectSession(sm, 's2', 'claude');
    expect(sm.getMessages('s2').find((m) => m.id === 'x-1')).toMatchObject({ text: innocent });
  });

  it('★ 已剥净的历史行不被再次改写（幂等 + 不误伤无选区消息）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    const clean: UnifiedMessage[] = [
      { kind: 'user', id: 'c-1', turnId: 1, text: '正常提问', selections: [codeSel], createdAt: 1 },
      { kind: 'user', id: 'c-2', turnId: 2, text: '没有选区', createdAt: 2 },
    ];
    mkdirSync(join(state.dir, 'messages'), { recursive: true });
    writeFileSync(join(state.dir, 'messages', 's3.json'), JSON.stringify(clean), 'utf8');
    injectSession(sm, 's3', 'claude');
    const out = sm.getMessages('s3');
    expect(out.find((m) => m.id === 'c-1')).toMatchObject({ text: '正常提问' });
    expect(out.find((m) => m.id === 'c-2')).toMatchObject({ text: '没有选区' });
    // 未标脏（无改动）——读路径不回写磁盘
    const onDisk = JSON.parse(readFileSync(join(state.dir, 'messages', 's3.json'), 'utf8')) as UnifiedMessage[];
    expect(onDisk).toEqual(clean);
  });
});
