/**
 * ComputerService 审批行为单测：「本会话允许」记忆命中跳过审批、锁屏硬拒不受
 * 记忆/yolo 影响、auto/yolo 免审批档直通、answerPermission 新 optionId 路径
 * （布尔路由返回值）、stop 清空记忆；write 会话独占（owner）互斥与 TTL；
 * 新工具分发（list_windows/activate）、launch path/name 二选一 + cdp 委托、
 * 写后自动验证（[verify] screen diff）、HTTP 调用审计（X-Cyberslots-Client）、
 * 防干扰守卫委托透出（onOwnerActive/onOwnerReleased/onApprovalWait/focusGuardState）。
 * electron / ComputerHost / logger 全部 mock，不拉真实侧车 —— run 按用例
 * stub（或恢复真实 run + 自定义 host 桩），审批走真实 requestApproval 通道。
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cyberslots-computer-test-')) },
}));

vi.mock('./ComputerHost', () => ({
  ComputerHost: class {
    running = true;
    async ensure(): Promise<void> {}
    async call(): Promise<string> {
      return 'ok';
    }
    stop(): void {}
  },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { ComputerService } from './ComputerService';
import { OWNER_IDLE_TTL_MS } from './policy';
import { log } from '../log/logger';

type Send = ReturnType<typeof vi.fn>;

interface PermRequest {
  requestId: string;
  options: Array<{ optionId: string; name: string; kind: string }>;
}

function harness(settings?: Record<string, unknown>): { svc: ComputerService; send: Send } {
  const store = { get: () => ({ computerUse: true, claudeMcpConfig: '', ...settings }) };
  const svc = new ComputerService(store as never);
  (svc as unknown as { status: string }).status = 'running';
  (svc as unknown as { run: unknown }).run = vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  const send = vi.fn();
  svc.attach({ send, isDestroyed: () => false } as never);
  return { svc, send };
}

/** 已发出的 permission.request 事件（按发送顺序）。 */
function requests(send: Send): PermRequest[] {
  return send.mock.calls
    .map((c) => (c[1] as { event?: { type?: string } }).event)
    .filter((e) => e?.type === 'permission.request') as unknown as PermRequest[];
}

async function waitRequests(send: Send, count: number): Promise<void> {
  await vi.waitFor(() => expect(requests(send).length).toBe(count));
}

describe('本会话允许（allow_session）', () => {
  it('审批卡选项：允许 / 本会话允许 / 拒绝（本会话允许居中，kind=allow_always）', async () => {
    const { svc, send } = harness();
    const p = svc.execute('s1', 'click', { id: 1 });
    await waitRequests(send, 1);
    const req = requests(send)[0]!;
    expect(req.options.map((o) => o.optionId)).toEqual(['allow', 'allow_session', 'reject']);
    expect(req.options[1]).toMatchObject({ name: '本会话允许', kind: 'allow_always' });
    svc.answerPermission(req.requestId, 'reject');
    expect((await p).isError).toBe(true);
  });

  it('allow_session 应答后同会话同工具不再弹卡；异工具（double_click）仍审批', async () => {
    const { svc, send } = harness();
    const p1 = svc.execute('s1', 'click', { id: 1 });
    await waitRequests(send, 1);
    expect(svc.answerPermission(requests(send)[0]!.requestId, 'allow_session')).toBe(true);
    expect((await p1).isError).toBeUndefined();

    // 记忆命中：直接放行，无新审批卡
    expect((await svc.execute('s1', 'click', { x: 10, y: 20 })).isError).toBeUndefined();
    expect(requests(send).length).toBe(1);

    // 工具粒度校验：允许 click ≠ 允许 double_click
    const p3 = svc.execute('s1', 'double_click', { id: 2 });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await p3).isError).toBeUndefined();
  });

  it('allow 单次放行不记忆：下次同工具仍弹卡', async () => {
    const { svc, send } = harness();
    const p1 = svc.execute('s1', 'type', { id: 1, text: 'a' });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    await p1;
    const p2 = svc.execute('s1', 'type', { id: 1, text: 'b' });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await p2).isError).toBeUndefined();
  });

  it('stop 清空记忆：之后同工具重新审批', async () => {
    const { svc, send } = harness();
    const p1 = svc.execute('s1', 'click', { id: 1 });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow_session');
    await p1;

    await svc.stop();
    (svc as unknown as { status: string }).status = 'running';
    const p2 = svc.execute('s1', 'click', { id: 2 });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await p2).isError).toBeUndefined();
  });
});

describe('锁屏安全底线（不吃记忆与免审批档）', () => {
  it('记忆命中仍被锁屏硬拒；read（截图）锁屏下照常放行', async () => {
    const { svc, send } = harness();
    const p1 = svc.execute('s1', 'click', { id: 1 });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow_session');
    await p1;

    svc.setLockResolver(() => true);
    const denied = await svc.execute('s1', 'click', { id: 2 });
    expect(denied.isError).toBe(true);
    expect(denied.content[0]).toMatchObject({ type: 'text' });
    expect((denied.content[0] as { text: string }).text).toContain('锁屏');
    expect(requests(send).length).toBe(1); // 未再弹卡，直接拒绝

    // read 不受锁屏影响
    expect((await svc.execute('s1', 'screenshot', {})).isError).toBeUndefined();
  });

  it('yolo 直通同样被锁屏硬拒', async () => {
    const { svc, send } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    svc.setLockResolver(() => true);
    const denied = await svc.execute('s1', 'hotkey', { keys: '^s' });
    expect(denied.isError).toBe(true);
    expect((denied.content[0] as { text: string }).text).toContain('锁屏');
    expect(requests(send).length).toBe(0);
  });
});

describe('免审批档直通（auto/yolo）', () => {
  it('yolo/auto：write 免审批直接执行；default/未知会话照旧审批（fail-closed）', async () => {
    const { svc, send } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    expect((await svc.execute('s1', 'click', { id: 1 })).isError).toBeUndefined();
    expect(requests(send).length).toBe(0);

    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'auto' })) as never);
    expect((await svc.execute('s1', 'launch', { name: 'notepad' })).isError).toBeUndefined();
    expect(requests(send).length).toBe(0);

    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'default' })) as never);
    const p1 = svc.execute('s1', 'scroll', { x: 1, y: 2, delta: -120 });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    await p1;

    svc.bindSessionResolver((() => undefined) as never);
    const p2 = svc.execute('s1', 'scroll', { x: 1, y: 2, delta: 120 });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await p2).isError).toBeUndefined();
  });
});

describe('answerPermission optionId 路径（布尔路由返回值）', () => {
  it('未知 requestId 返回 false（路由回退引擎通道）；命中返回 true', async () => {
    const { svc, send } = harness();
    expect(svc.answerPermission('computer:nope', 'allow_session')).toBe(false);
    const p = svc.execute('s1', 'click', { id: 1 });
    await waitRequests(send, 1);
    expect(svc.answerPermission(requests(send)[0]!.requestId, 'allow')).toBe(true);
    expect((await p).isError).toBeUndefined();
  });

  it('取消/reject 判拒绝且不写记忆', async () => {
    const { svc, send } = harness();
    const p1 = svc.execute('s1', 'click', { id: 1 });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, undefined);
    expect((await p1).isError).toBe(true);

    // 未通过 → 无记忆：第二次仍弹卡
    const p2 = svc.execute('s1', 'click', { id: 2 });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'reject');
    expect((await p2).isError).toBe(true);
  });
});

describe('write 会话独占（owner）', () => {
  it('首个过闸 write 获取占用：getState 暴露 ownerSessionId/ownerExpiresAt', async () => {
    const { svc, send } = harness();
    const p = svc.execute('s1', 'click', { id: 1 });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    expect((await p).isError).toBeUndefined();

    const st = svc.getState();
    expect(st.ownerSessionId).toBe('s1');
    expect(st.ownerExpiresAt).toBeGreaterThan(Date.now());
    expect(st.ownerExpiresAt!).toBeLessThanOrEqual(Date.now() + OWNER_IDLE_TTL_MS);
  });

  it('非 owner 的 write 直接拒绝：文案含占用会话标识与预计释放时间，且不弹审批卡', async () => {
    const { svc, send } = harness();
    // s1 yolo 直通获取占用；s2 默认档（若放行本应弹卡 —— 据此断言未过闸口）
    svc.bindSessionResolver(((id: string) =>
      id === 's1' ? { engine: 'kimi', permissionMode: 'yolo' } : { engine: 'kimi', permissionMode: 'default' }) as never);
    expect((await svc.execute('s1', 'click', { id: 1 })).isError).toBeUndefined();
    expect(svc.getState().ownerSessionId).toBe('s1');

    const denied = await svc.execute('s2', 'type', { id: 1, text: 'x' });
    expect(denied.isError).toBe(true);
    const text = (denied.content[0] as { text: string }).text;
    expect(text).toContain('电脑控制正被会话 s1 占用');
    expect(text).toMatch(/约 \d+ 分钟后释放/);
    expect(requests(send).length).toBe(0); // 非 owner 连闸口都过不了：无审批卡
  });

  it('TTL 惰性释放：超 10 分钟无活动占用自动释放，其它会话 write 恢复可用', async () => {
    const { svc } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    await svc.execute('s1', 'click', { id: 1 });
    expect(svc.getState().ownerSessionId).toBe('s1');

    // 模拟 11 分钟无活动（拨回最后活动时间戳，同 harness 私有字段拨测风格）
    (svc as unknown as { ownerLastActionAt: number }).ownerLastActionAt = Date.now() - OWNER_IDLE_TTL_MS - 60_000;
    // 惰性判定：getState 时计算并顺手释放
    expect(svc.getState().ownerSessionId).toBeUndefined();
    expect(svc.getState().ownerExpiresAt).toBeUndefined();

    expect((await svc.execute('s2', 'click', { id: 2 })).isError).toBeUndefined();
    expect(svc.getState().ownerSessionId).toBe('s2');
  });

  it('releaseSession：占用会话关闭立即释放并清其「本会话允许」记忆；非占用会话关闭不影响', async () => {
    const { svc, send } = harness();
    const p1 = svc.execute('s1', 'click', { id: 1 });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow_session');
    await p1;
    expect(svc.getState().ownerSessionId).toBe('s1');

    // 非占用会话关闭：不影响占用与记忆
    await svc.releaseSession('s9');
    expect(svc.getState().ownerSessionId).toBe('s1');
    expect((await svc.execute('s1', 'click', { id: 2 })).isError).toBeUndefined(); // 记忆仍在
    expect(requests(send).length).toBe(1);

    // 占用会话关闭：立即释放 + 清该会话记忆
    await svc.releaseSession('s1');
    expect(svc.getState().ownerSessionId).toBeUndefined();
    expect(svc.getState().ownerExpiresAt).toBeUndefined();

    // 记忆已清：s1 同工具重新弹卡审批
    const p2 = svc.execute('s1', 'click', { id: 3 });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await p2).isError).toBeUndefined();
  });

  it('锁屏 write 硬拒不占占用位', async () => {
    const { svc } = harness();
    svc.setLockResolver(() => true);
    const denied = await svc.execute('s1', 'click', { id: 1 });
    expect(denied.isError).toBe(true);
    expect((denied.content[0] as { text: string }).text).toContain('锁屏');
    expect(svc.getState().ownerSessionId).toBeUndefined();
  });

  it('read（screenshot/tree）任何会话可用且不抢占：非 owner 照常读，owner 不变', async () => {
    const { svc } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    await svc.execute('s1', 'click', { id: 1 });
    expect(svc.getState().ownerSessionId).toBe('s1');

    expect((await svc.execute('s2', 'screenshot', {})).isError).toBeUndefined();
    expect((await svc.execute('s2', 'tree', {})).isError).toBeUndefined();
    expect(svc.getState().ownerSessionId).toBe('s1');
  });

  it('审批等待期间占用被其它会话取走：获批后执行前复查仍拒绝', async () => {
    const { svc, send } = harness();
    svc.bindSessionResolver(((id: string) => ({
      engine: 'kimi',
      permissionMode: id === 's2' ? 'yolo' : 'default',
    })) as never);
    const p1 = svc.execute('s1', 'click', { id: 1 });
    await waitRequests(send, 1);

    // s1 审批挂起期间，s2（yolo 直通）抢走占用
    expect((await svc.execute('s2', 'click', { id: 2 })).isError).toBeUndefined();
    expect(svc.getState().ownerSessionId).toBe('s2');

    // s1 获批 → 执行前复查发现占用已易主 → 拒绝且不执行
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    const r1 = await p1;
    expect(r1.isError).toBe(true);
    expect((r1.content[0] as { text: string }).text).toContain('占用');
    expect(svc.getState().ownerSessionId).toBe('s2');
  });

  it('stop 强制释放占用', async () => {
    const { svc } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    await svc.execute('s1', 'click', { id: 1 });
    expect(svc.getState().ownerSessionId).toBe('s1');

    await svc.stop();
    expect(svc.getState().ownerSessionId).toBeUndefined();
    expect(svc.getState().ownerExpiresAt).toBeUndefined();
  });
});

describe('防干扰守卫委托（FocusGuard 挂钩）', () => {
  it('onOwnerActive：首个过闸 write 触发（携带到期时间戳与 sessionId），owner 续租再触发', async () => {
    const { svc } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    const onOwnerActive = vi.fn();
    svc.onOwnerActive = onOwnerActive;
    await svc.execute('s1', 'click', { id: 1 });
    expect(onOwnerActive).toHaveBeenCalledTimes(1);
    const [expiresAt, sessionId] = onOwnerActive.mock.calls[0] as [number, string];
    expect(sessionId).toBe('s1');
    expect(expiresAt).toBeGreaterThan(Date.now());
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + OWNER_IDLE_TTL_MS);

    await svc.execute('s1', 'click', { id: 2 }); // owner 续租刷新空闲计时
    expect(onOwnerActive).toHaveBeenCalledTimes(2);
  });

  it('onOwnerReleased：releaseSession 与惰性 TTL 释放均触发', async () => {
    const { svc } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    const onOwnerReleased = vi.fn();
    svc.onOwnerReleased = onOwnerReleased;
    await svc.execute('s1', 'click', { id: 1 });
    await svc.releaseSession('s1');
    expect(onOwnerReleased).toHaveBeenCalledTimes(1);

    await svc.execute('s1', 'click', { id: 2 });
    (svc as unknown as { ownerLastActionAt: number }).ownerLastActionAt = Date.now() - OWNER_IDLE_TTL_MS - 60_000;
    svc.getState(); // 惰性 TTL 判定顺带释放
    expect(onOwnerReleased).toHaveBeenCalledTimes(2);
  });

  it('onApprovalWait：审批挂起 true、落定 finally false；免审批直通不触发', async () => {
    const { svc, send } = harness();
    const onApprovalWait = vi.fn();
    svc.onApprovalWait = onApprovalWait;
    const p = svc.execute('s1', 'click', { id: 1 });
    await waitRequests(send, 1);
    expect(onApprovalWait).toHaveBeenLastCalledWith(true);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    await p;
    expect(onApprovalWait.mock.calls.map((c) => c[0])).toEqual([true, false]);

    // yolo 直通无审批等待：不再触发
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    await svc.execute('s1', 'click', { id: 2 });
    expect(onApprovalWait).toHaveBeenCalledTimes(2);
  });

  it('focusGuardState：接线后 getState 并入 focusGuard 快照；未接线则缺省', () => {
    const { svc } = harness();
    expect(svc.getState().focusGuard).toBeUndefined();
    svc.focusGuardState = () => ({ active: true, suspendedUntil: 123 });
    expect(svc.getState().focusGuard).toEqual({ active: true, suspendedUntil: 123 });
  });
});

// ------------------------------------------------------------ 新工具与增强契约

/** 恢复真实 run 并换自定义 host 桩（harness 默认把 run 整棵 stub 掉）；yolo 直通免审批。 */
function realRun(svc: ComputerService, hostCall: ReturnType<typeof vi.fn>): void {
  (svc as unknown as { host: unknown }).host = {
    running: true,
    ensure: () => Promise.resolve(),
    call: hostCall,
    stop: () => {},
  };
  (svc as unknown as { run: unknown }).run = (ComputerService.prototype as unknown as { run: unknown }).run;
  svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
}

describe('新工具分发（list_windows / activate）', () => {
  it('list_windows：read 直通，输出 handle|pid|title|x,y,w,h|minimized 管道行', async () => {
    const { svc } = harness();
    const hostCall = vi.fn(async () => ({
      windows: [
        { handle: 111, pid: 222, title: '记事本', x: 0, y: 0, w: 800, h: 600, minimized: false },
        { handle: 333, pid: 444, title: '计算器', x: 10, y: 20, w: 300, h: 400, minimized: true },
      ],
    }));
    realRun(svc, hostCall);

    const res = await svc.execute('s1', 'list_windows', {});
    expect(res.isError).toBeUndefined();
    const text = (res.content[0] as { text: string }).text;
    expect(text).toContain('handle|pid|title|x,y,w,h|minimized');
    expect(text).toContain('111|222|记事本|0,0,800,600|');
    expect(text).toContain('333|444|计算器|10,20,300,400|minimized');
    expect(hostCall).toHaveBeenCalledWith('list_windows', {});
  });

  it('activate：结果摘要含窗口标题；handle/pid/title 透传侧车', async () => {
    const { svc } = harness();
    const hostCall = vi.fn(async () => ({ ok: true, window: { title: '记事本' } }));
    realRun(svc, hostCall);

    const ok = await svc.execute('s1', 'activate', { handle: 111 });
    expect(ok.isError).toBeUndefined();
    expect((ok.content[0] as { text: string }).text).toContain('已激活窗口：记事本');
    expect(hostCall).toHaveBeenCalledWith('activate', { handle: 111 });
  });

  it('activate：三参数都缺 → isError；侧车未找到窗口 → isError', async () => {
    const { svc } = harness();
    const hostCall = vi.fn(async () => ({ ok: false }));
    realRun(svc, hostCall);

    const bad = await svc.execute('s1', 'activate', {});
    expect(bad.isError).toBe(true);
    expect((bad.content[0] as { text: string }).text).toContain('handle/pid/title');
    expect(hostCall).not.toHaveBeenCalled();

    const missing = await svc.execute('s1', 'activate', { title: '不存在' });
    expect(missing.isError).toBe(true);
    expect(hostCall).toHaveBeenCalledWith('activate', { title: '不存在' });
  });

  it('activate 是 write 级：锁屏硬拒（与 click 同级）', async () => {
    const { svc } = harness();
    svc.setLockResolver(() => true);
    const denied = await svc.execute('s1', 'activate', { handle: 1 });
    expect(denied.isError).toBe(true);
    expect((denied.content[0] as { text: string }).text).toContain('锁屏');
  });

  it('tree includeShell 透传侧车 get_tree', async () => {
    const { svc } = harness();
    const hostCall = vi.fn(async () => '1|记事本|Edit||0,0,10,10|');
    realRun(svc, hostCall);

    await svc.execute('s1', 'tree', { includeShell: true });
    expect(hostCall).toHaveBeenCalledWith('get_tree', { includeShell: true });
    await svc.execute('s1', 'tree', {});
    expect(hostCall).toHaveBeenCalledWith('get_tree', {});
  });
});

describe('launch 契约（path/name 二选一 + cdp 委托）', () => {
  it('path/name 都缺 → isError 文案且不调侧车；name + args 原样透传', async () => {
    const { svc } = harness();
    const hostCall = vi.fn(async () => ({ resolvedPath: 'C:\\Windows\\notepad.exe', pid: 4321 }));
    realRun(svc, hostCall);

    const bad = await svc.execute('s1', 'launch', {});
    expect(bad.isError).toBe(true);
    expect((bad.content[0] as { text: string }).text).toContain('path 或 name');
    expect(hostCall).not.toHaveBeenCalled();

    const ok = await svc.execute('s1', 'launch', { name: 'notepad', args: ['a.txt'] });
    expect(ok.isError).toBeUndefined();
    expect(hostCall).toHaveBeenCalledWith('launch', { name: 'notepad', args: ['a.txt'] });
    expect((ok.content[0] as { text: string }).text).toContain('已启动：C:\\Windows\\notepad.exe（pid 4321）');
  });

  it('path/name 都给时 path 优先', async () => {
    const { svc } = harness();
    const hostCall = vi.fn(async () => ({ resolvedPath: 'C:\\app\\x.exe', pid: 1 }));
    realRun(svc, hostCall);

    await svc.execute('s1', 'launch', { path: 'C:\\app\\x.exe', name: 'ignored' });
    expect(hostCall).toHaveBeenCalledWith('launch', { path: 'C:\\app\\x.exe', args: [] });
  });

  it('cdp:true → 追加调试端口启动、委托 attachCdpApp（port/label/pid/sessionId）并追加成功文案', async () => {
    vi.useFakeTimers();
    try {
      const { svc } = harness();
      const hostCall = vi.fn(async (_method: string, _params: Record<string, unknown>) => ({ resolvedPath: 'D:\\apps\\demo.exe', pid: 777 }));
      realRun(svc, hostCall);
      const attach = vi.fn(async () => ({ ok: true as const }));
      svc.attachCdpApp = attach;

      const p = svc.execute('s1', 'launch', { name: 'demo', cdp: true });
      await vi.advanceTimersByTimeAsync(2_000);
      const res = await p;
      expect(res.isError).toBeUndefined();
      const text = (res.content[0] as { text: string }).text;
      expect(text).toContain('CDP 接管成功：已注入 browser 工具集（list_pages 可见）');

      const launchParams = hostCall.mock.calls.find((c) => c[0] === 'launch')![1] as unknown as { args: string[] };
      const portArg = launchParams.args.find((a) => a.startsWith('--remote-debugging-port='));
      expect(portArg).toBeDefined();
      const port = Number(portArg!.split('=')[1]);
      expect(port).toBeGreaterThan(0);
      expect(attach).toHaveBeenCalledWith({ port, label: 'demo', pid: 777, sessionId: 's1' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('cdp 接管先败后成（reject 形态失败同样重试）→ 轮询后成功，总耗时在预算内', async () => {
    vi.useFakeTimers();
    try {
      const { svc } = harness();
      const hostCall = vi.fn(async (_method: string, _params: Record<string, unknown>) => ({ resolvedPath: 'D:\\apps\\demo.exe', pid: 777 }));
      realRun(svc, hostCall);
      const attach = vi.fn(async (): Promise<{ ok: true } | { ok: false; error: string }> => ({ ok: true }));
      attach.mockRejectedValueOnce(new Error('connection refused')); // 首试 reject：与 resolve {ok:false} 同权重试
      svc.attachCdpApp = attach;

      const start = Date.now();
      const p = svc.execute('s1', 'launch', { name: 'demo', cdp: true });
      await vi.advanceTimersByTimeAsync(500); // 首等 500ms 后首试（reject）
      await vi.advanceTimersByTimeAsync(500); // 间隔 500ms 重试成功
      const res = await p;
      expect(res.isError).toBeUndefined();
      expect((res.content[0] as { text: string }).text).toContain('CDP 接管成功：已注入 browser 工具集（list_pages 可见）');
      expect(attach).toHaveBeenCalledTimes(2); // 首试失败 + 一次重试
      expect(Date.now() - start).toBe(1_000); // 成功立即返回，总耗时远低于 10s 预算
    } finally {
      vi.useRealTimers();
    }
  });

  it('cdp 接管一直失败 → 轮询至预算耗尽，降级文案含实际等待时长并记一条摘要；未接线 → 未接线提示', async () => {
    vi.useFakeTimers();
    try {
      const { svc } = harness();
      const hostCall = vi.fn(async () => ({ resolvedPath: 'D:\\apps\\demo.exe', pid: 777 }));
      realRun(svc, hostCall);
      const attach = vi.fn(async (): Promise<{ ok: true } | { ok: false; error: string }> => ({ ok: false, error: 'ws 握手超时' }));
      svc.attachCdpApp = attach;
      const warn = log.warn as ReturnType<typeof vi.fn>;
      warn.mockClear();

      const p1 = svc.execute('s1', 'launch', { name: 'demo', cdp: true });
      await vi.advanceTimersByTimeAsync(10_000);
      const fail = await p1;
      expect(fail.isError).toBeUndefined();
      expect((fail.content[0] as { text: string }).text).toContain(
        'CDP 接管失败：等待 10.0s 后 CDP 未就绪（ws 握手超时；程序已启动，可用 UIA/坐标继续操作）',
      );
      expect(attach).toHaveBeenCalledTimes(20); // 500ms 起每 500ms 一试，10s 预算共 20 次
      // 重试过程不刷屏：只在最终降级时记一条摘要（含实际等待时长）
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        'computer',
        'CDP 接管轮询预算耗尽，降级处理',
        expect.objectContaining({ pid: 777, waitedMs: 10_000, port: expect.any(Number) }),
      );

      svc.attachCdpApp = undefined;
      const p2 = svc.execute('s1', 'launch', { name: 'demo', cdp: true });
      await vi.advanceTimersByTimeAsync(2_000);
      const unwired = await p2;
      expect(unwired.isError).toBeUndefined();
      expect((unwired.content[0] as { text: string }).text).toContain('（cdp 接管未接线，程序已正常启动）');
      expect(warn).toHaveBeenCalledTimes(1); // 未接线走原有降级文案，不记轮询摘要
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('写后自动验证（[verify] screen diff）', () => {
  /** 拨 captureScreenSample 桩按序出帧（harness 私有字段拨测风格），yolo 直通。 */
  function verifyHarness(samples: Array<Uint8Array | undefined>): { svc: ComputerService; capture: ReturnType<typeof vi.fn> } {
    const { svc } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    const capture = vi.fn();
    for (const s of samples) capture.mockResolvedValueOnce(s);
    (svc as unknown as { captureScreenSample: unknown }).captureScreenSample = capture;
    return { svc, capture };
  }

  it('首帧只存不比对；第二帧起追加 [verify] 百分比；<2% 追加「几乎无变化」提示', async () => {
    const { svc } = verifyHarness([
      new Uint8Array(16).fill(100), // 首帧：只存不比对
      new Uint8Array(16).fill(220), // 与上帧差 120 → 47.1%
      new Uint8Array(16).fill(221), // 与上帧差 1 → 0.4% <2%
    ]);

    const r1 = await svc.execute('s1', 'click', { id: 1 });
    expect((r1.content[0] as { text: string }).text).not.toContain('[verify]');

    const r2 = await svc.execute('s1', 'click', { id: 2 });
    const t2 = (r2.content[0] as { text: string }).text;
    expect(t2).toContain('[verify] 屏幕像素变化 47.1%');
    expect(t2).not.toContain('几乎无变化');

    const r3 = await svc.execute('s1', 'click', { id: 3 });
    const t3 = (r3.content[0] as { text: string }).text;
    expect(t3).toContain('[verify] 屏幕像素变化 0.4%');
    expect(t3).toContain('（几乎无变化，动作可能未生效，建议 screenshot 确认）');
  });

  it('取帧无样本 → 不追加且不阻塞结果；read 动作不触发验证取帧', async () => {
    const { svc, capture } = verifyHarness([undefined]);
    const r = await svc.execute('s1', 'click', { id: 1 });
    expect(r.isError).toBeUndefined();
    expect((r.content[0] as { text: string }).text).not.toContain('[verify]');

    const before = capture.mock.calls.length;
    await svc.execute('s1', 'screenshot', {});
    expect(capture.mock.calls.length).toBe(before);
  });

  it('写动作失败不做验证取帧', async () => {
    const { svc, capture } = verifyHarness([]);
    (svc as unknown as { run: unknown }).run = vi.fn(async () => ({
      content: [{ type: 'text', text: 'boom' }],
      isError: true,
    }));
    const r = await svc.execute('s1', 'click', { id: 1 });
    expect(r.isError).toBe(true);
    expect(capture).not.toHaveBeenCalled();
  });
});

describe('HTTP 调用审计（X-Cyberslots-Client）', () => {
  it('缺标记头的 /call 记 external MCP caller 警告（不阻断）；带标记头不记', async () => {
    const { svc } = harness();
    const warn = log.warn as ReturnType<typeof vi.fn>;
    warn.mockClear();

    await (svc as unknown as { ensureHttp(): Promise<void> }).ensureHttp();
    try {
      const port = (svc as unknown as { httpPort: number }).httpPort;
      const token = (svc as unknown as { token: string }).token;
      expect(port).toBeGreaterThan(0);

      const call = (headers: Record<string, string>) =>
        fetch(`http://127.0.0.1:${port}/call`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers },
          body: JSON.stringify({ sessionId: 's1', name: 'tree', args: {} }),
        });

      const r1 = await call({});
      expect(r1.status).toBe(200);
      expect(warn).toHaveBeenCalledWith('computer', 'external MCP caller (no stdio client marker)', {
        tool: 'tree',
        sessionId: 's1',
      });

      warn.mockClear();
      const r2 = await call({ 'x-cyberslots-client': 'mcp-stdio pid=1234' });
      expect(r2.status).toBe(200);
      expect(warn).not.toHaveBeenCalledWith('computer', 'external MCP caller (no stdio client marker)', expect.anything());
    } finally {
      await svc.stop();
    }
  });
});
