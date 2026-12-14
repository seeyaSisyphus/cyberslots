/**
 * ComputerService 审批行为单测：「本会话允许」记忆命中跳过审批、锁屏硬拒不受
 * 记忆/yolo 影响、auto/yolo 免审批档直通、answerPermission 新 optionId 路径
 * （布尔路由返回值）、stop 清空记忆；write 会话独占（owner）互斥与 TTL；
 * 新工具分发（list_windows/activate）、launch path/name 二选一 + cdp 委托、
 * 写后自动验证（[verify] screen diff）、HTTP 调用审计（X-Cyberslots-Client）。
 * electron / ComputerHost / logger 全部 mock，不拉真实侧车 —— run 按用例
 * stub（或恢复真实 run + 自定义 host 桩），审批走真实 requestApproval 通道。
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { setMainLang } from '../i18n';

const screenMockState = vi.hoisted(() => ({
  enabled: false,
  axTrusted: true,
  axTrustCalls: [] as boolean[],
  screenPermission: 'granted',
  getSources: vi.fn(async () => [] as Array<{ display_id: string; thumbnail: { isEmpty: () => boolean; toJPEG: (q: number) => Buffer; getSize: () => { width: number; height: number } } }>),
  createFromBuffer: vi.fn((): { isEmpty: () => boolean; toJPEG: () => Buffer; getSize: () => { width: number; height: number } } => ({
    isEmpty: () => true,
    toJPEG: () => Buffer.alloc(0),
    getSize: () => ({ width: 0, height: 0 }),
  })),
}));

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cyberslots-computer-test-')) },
  desktopCapturer: { getSources: screenMockState.getSources },
  nativeImage: { createFromBuffer: screenMockState.createFromBuffer },
  screen: {
    getPrimaryDisplay: () => {
      if (!screenMockState.enabled) throw new Error('screen mock disabled');
      return { id: 1, size: { width: 1920, height: 1080 }, bounds: { x: 0, y: 0, width: 1920, height: 1080 } };
    },
  },
  systemPreferences: {
    isTrustedAccessibilityClient: (prompt: boolean) => {
      screenMockState.axTrustCalls.push(prompt);
      return screenMockState.axTrusted;
    },
    getMediaAccessStatus: () => screenMockState.screenPermission,
  },
}));

vi.mock('./ComputerHost', () => ({
  ComputerHost: class {
    running = true;
    exitHook: (() => void) | undefined;
    setExitHook(fn: () => void): void {
      this.exitHook = fn;
    }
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
  it('审批卡选项：允许 / 本会话允许 / 拒绝 顺序不变，域级「本会话允许全部」追加在最后', async () => {
    const { svc, send } = harness();
    const p = svc.execute('s1', 'click', { id: 1 });
    await waitRequests(send, 1);
    const req = requests(send)[0]!;
    // 前三个位置是数字快捷键 1/2/3 的老手感：拒绝必须仍是第 3 个（插在它前面会让
    // 按 3 从「拒绝」变成「放行全部」）。
    expect(req.options.map((o) => o.optionId)).toEqual([
      'allow',
      'allow_session',
      'reject',
      'allow_session_all',
    ]);
    expect(req.options[1]).toMatchObject({ name: '本会话允许', kind: 'allow_always' });
    expect(req.options[3]).toMatchObject({ name: '本会话允许全部', kind: 'allow_always' });
    // 域级档必须自述范围（默认仍按工具最小权限，这一档要讲清覆盖全部写动作）
    expect((req.options[3] as { description?: string }).description).toContain('全部电脑写操作');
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

describe('本会话允许全部（allow_session_all，域级授权）', () => {
  it('一次授权覆盖全部写工具：click/type/hotkey/scroll/launch 不再弹卡', async () => {
    const { svc, send } = harness();
    const p1 = svc.execute('s1', 'click', { id: 1 });
    await waitRequests(send, 1);
    expect(svc.answerPermission(requests(send)[0]!.requestId, 'allow_session_all')).toBe(true);
    expect((await p1).isError).toBeUndefined();

    expect((await svc.execute('s1', 'click', { x: 1, y: 2 })).isError).toBeUndefined();
    expect((await svc.execute('s1', 'type', { id: 3, text: 'abc' })).isError).toBeUndefined();
    expect((await svc.execute('s1', 'hotkey', { keys: '^s' })).isError).toBeUndefined();
    expect((await svc.execute('s1', 'scroll', { x: 1, y: 2, delta: -120 })).isError).toBeUndefined();
    expect((await svc.execute('s1', 'launch', { name: 'notepad' })).isError).toBeUndefined();
    expect(requests(send).length).toBe(1);
  });

  it('域级授权按会话隔离：回合结束不失效，别的会话不因它直通', async () => {
    const { svc, send } = harness();
    const p1 = svc.execute('s1', 'click', { id: 1 });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow_session_all');
    await p1;

    // 回合结束只释放 write 占用，域级记忆保留 → 同会话继续直通
    svc.releaseOwnerForSession('s1');
    expect((await svc.execute('s1', 'hotkey', { keys: '^a' })).isError).toBeUndefined();
    expect(requests(send).length).toBe(1);

    // 另一会话：占用已释放，仍要审批（域级键按 sessionId 归键，不连带）
    svc.releaseOwnerForSession('s1');
    const p2 = svc.execute('s2', 'click', { id: 2 });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'reject');
    expect((await p2).isError).toBe(true);
  });

  it('releaseSession 清空域级记忆：之后重新审批', async () => {
    const { svc, send } = harness();
    const p1 = svc.execute('s1', 'click', { id: 1 });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow_session_all');
    await p1;

    await svc.releaseSession('s1');
    const p2 = svc.execute('s1', 'type', { id: 2, text: 'x' });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await p2).isError).toBeUndefined();
  });

  it('锁屏硬拒不吃域级授权（安全底线）', async () => {
    const { svc, send } = harness();
    const p1 = svc.execute('s1', 'click', { id: 1 });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow_session_all');
    await p1;

    svc.setLockResolver(() => true);
    const denied = await svc.execute('s1', 'click', { id: 2 });
    expect(denied.isError).toBe(true);
    expect((denied.content[0] as { text: string }).text).toContain('锁屏');
    expect(requests(send).length).toBe(1); // 未再弹卡，直接拒绝
  });
});

describe('锁屏安全底线（不吃记忆与免审批档）', () => {
  it('记忆命中仍被锁屏硬拒；read（截图）锁屏下闸口照常放行', async () => {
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

    // read 闸口不受锁屏影响（截图的空帧硬拒在取帧路径，run 已 stub 不涉及）
    expect((await svc.execute('s1', 'screenshot', {})).isError).toBeUndefined();
  });

  it('screenshot 锁屏硬拒：真实 run 在取帧前直接报错，不走到 desktopCapturer 空帧', async () => {
    const { svc } = harness();
    (svc as unknown as { run: unknown }).run = (
      ComputerService.prototype as unknown as { run: unknown }
    ).run;
    svc.setLockResolver(() => true);
    const denied = await svc.execute('s1', 'screenshot', {});
    expect(denied.isError).toBe(true);
    expect((denied.content[0] as { text: string }).text).toContain('锁屏');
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

  it('releaseOwnerForSession：回合结束释放占用但保留「本会话允许」记忆；非占用会话无影响', async () => {
    const { svc, send } = harness();
    const p1 = svc.execute('s1', 'click', { id: 1 });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow_session');
    await p1;
    expect(svc.getState().ownerSessionId).toBe('s1');

    // 非占用会话回合结束：不影响占用
    svc.releaseOwnerForSession('s9');
    expect(svc.getState().ownerSessionId).toBe('s1');

    // 占用会话回合结束：立即释放
    svc.releaseOwnerForSession('s1');
    expect(svc.getState().ownerSessionId).toBeUndefined();
    expect(svc.getState().ownerExpiresAt).toBeUndefined();

    // 记忆仍在：s1 重新获取占用不弹审批卡（请求数不变）
    expect((await svc.execute('s1', 'click', { id: 2 })).isError).toBeUndefined();
    expect(requests(send).length).toBe(1);
    expect(svc.getState().ownerSessionId).toBe('s1');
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
      const hostCall = vi.fn(async (_method: string, _params: Record<string, unknown>) => ({ resolvedPath: 'D:\\apps\\demo.exe', pid: process.pid }));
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
      expect(attach).toHaveBeenCalledWith({ port, label: 'demo', pid: process.pid, sessionId: 's1' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('cdp 接管先败后成（reject 形态失败同样重试）→ 轮询后成功，总耗时在预算内', async () => {
    vi.useFakeTimers();
    try {
      const { svc } = harness();
      const hostCall = vi.fn(async (_method: string, _params: Record<string, unknown>) => ({ resolvedPath: 'D:\\apps\\demo.exe', pid: process.pid }));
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
      const hostCall = vi.fn(async () => ({ resolvedPath: 'D:\\apps\\demo.exe', pid: process.pid }));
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
        expect.objectContaining({ pid: process.pid, waitedMs: 10_000, port: expect.any(Number) }),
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

  it('cdp 浏览器目标（name 或 chrome.exe 路径）→ 自动追加独立 --user-data-dir；非浏览器不追加', async () => {
    vi.useFakeTimers();
    try {
      const { svc } = harness();
      const hostCall = vi.fn(async (_method: string, _params: Record<string, unknown>) => ({ resolvedPath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', pid: process.pid }));
      realRun(svc, hostCall);
      svc.attachCdpApp = vi.fn(async () => ({ ok: true as const }));

      const p1 = svc.execute('s1', 'launch', { name: 'chrome', cdp: true });
      await vi.advanceTimersByTimeAsync(1_000);
      await p1;
      const args1 = (hostCall.mock.calls.find((c) => c[0] === 'launch')![1] as unknown as { args: string[] }).args;
      const profile1 = args1.find((a) => a.startsWith('--user-data-dir='));
      expect(profile1).toBeDefined();
      expect(profile1).toContain('cdp-launch-profiles'); // 独立临时 profile，避开日常 Chrome 单实例锁

      // path 完整路径形态同样命中
      const p2 = svc.execute('s1', 'launch', { path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', cdp: true });
      await vi.advanceTimersByTimeAsync(1_000);
      await p2;
      const args2 = (hostCall.mock.calls.filter((c) => c[0] === 'launch').at(-1)![1] as unknown as { args: string[] }).args;
      expect(args2.find((a) => a.startsWith('--user-data-dir='))).toBeDefined();

      // 非 Chromium 浏览器目标（Electron 应用等）不追加 —— 改写其数据目录会丢应用数据
      const p3 = svc.execute('s1', 'launch', { name: 'some-electron-app', cdp: true });
      await vi.advanceTimersByTimeAsync(1_000);
      await p3;
      const args3 = (hostCall.mock.calls.filter((c) => c[0] === 'launch').at(-1)![1] as unknown as { args: string[] }).args;
      expect(args3.find((a) => a.startsWith('--user-data-dir='))).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cdp 用户显式传 --user-data-dir → 不覆盖用户参数', async () => {
    vi.useFakeTimers();
    try {
      const { svc } = harness();
      const hostCall = vi.fn(async (_method: string, _params: Record<string, unknown>) => ({ resolvedPath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', pid: process.pid }));
      realRun(svc, hostCall);
      svc.attachCdpApp = vi.fn(async () => ({ ok: true as const }));

      const p = svc.execute('s1', 'launch', { name: 'chrome', cdp: true, args: ['--user-data-dir=D:\\my-profile'] });
      await vi.advanceTimersByTimeAsync(1_000);
      await p;
      const launchArgs = (hostCall.mock.calls.find((c) => c[0] === 'launch')![1] as unknown as { args: string[] }).args;
      const profiles = launchArgs.filter((a) => a.startsWith('--user-data-dir='));
      expect(profiles).toEqual(['--user-data-dir=D:\\my-profile']); // 只有用户那份
    } finally {
      vi.useRealTimers();
    }
  });

  it('cdp 进程启动即退出（单实例锁形态）→ 提前终止轮询并给可操作提示，不傻等 10s 预算', async () => {
    vi.useFakeTimers();
    try {
      // spawnSync 同步等子进程退出，拿到一个确定已死的真实 pid
      const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
      expect(dead.pid).toBeGreaterThan(0);

      const { svc } = harness();
      const hostCall = vi.fn(async () => ({ resolvedPath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', pid: dead.pid }));
      realRun(svc, hostCall);
      const attach = vi.fn(async (): Promise<{ ok: true } | { ok: false; error: string }> => ({ ok: false, error: 'connection refused' }));
      svc.attachCdpApp = attach;
      const warn = log.warn as ReturnType<typeof vi.fn>;
      warn.mockClear();

      const p = svc.execute('s1', 'launch', { name: 'chrome', cdp: true, args: ['--user-data-dir=C:\\locked-profile'] });
      await vi.advanceTimersByTimeAsync(2_000);
      const res = await p;
      expect(res.isError).toBeUndefined();
      const text = (res.content[0] as { text: string }).text;
      expect(text).toContain('疑似单实例锁');
      expect(text).toContain('关闭已在运行的实例后重试');
      expect(attach).toHaveBeenCalledTimes(1); // 仅首试，随后 pid 探测发现进程已死立即终止
      expect(warn).toHaveBeenCalledWith('computer', 'CDP 接管失败：进程已退出（疑似单实例锁）', expect.objectContaining({ pid: dead.pid }));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('侧车退出自愈（computer use 可靠性）', () => {
  it('status 仍为 running 但 host 已死 → 当场归 error 并调 ensure 重拉', async () => {
    const { svc } = harness();
    const ensureCalls: number[] = [];
    (svc as unknown as { ensure: unknown }).ensure = vi.fn(async () => {
      ensureCalls.push(1);
      (svc as unknown as { status: string }).status = 'running';
      (svc as unknown as { host: { running: boolean } }).host.running = true;
      return svc.getState();
    });
    (svc as unknown as { host: { running: boolean } }).host.running = false;

    const res = await svc.execute('s1', 'list_windows', {});
    expect(res.isError).toBeUndefined();
    expect(ensureCalls.length).toBe(1);
    expect(svc.getState().status).toBe('running');
  });

  it('侧车 exit 钩子：释放占用、状态归 error、面板即时推送', async () => {
    const { svc, send } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'default' })) as never);
    // 先造一个占用者（内部字段直设，不真跑 write）
    (svc as unknown as { ownerSessionId: string }).ownerSessionId = 's1';
    send.mockClear();
    (svc as unknown as { host: { exitHook?: () => void } }).host.exitHook?.();
    const st = svc.getState();
    expect(st.status).toBe('error');
    expect((st as { error?: string }).error).toContain('自动重启');
    expect((svc as unknown as { ownerSessionId?: string }).ownerSessionId).toBeUndefined();
    expect(send.mock.calls.length).toBeGreaterThan(0);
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

    // 出口状态（token/端口/endpoint.json）归 McpLoopback 持有（服务侧已无
    // http/httpPort/token 字段）：经其公开面取端口与 token，onCall 走真实
    // ComputerService.execute —— 本用例是「真实生产路径」的审计守卫。
    const mcp = (svc as unknown as {
      mcp: { ensure(): Promise<void>; port: number; manifestEnv(sid: string): Record<string, string> };
    }).mcp;
    await mcp.ensure();
    try {
      const port = mcp.port;
      const token = mcp.manifestEnv('s1').CYBERSLOTS_MCP_TOKEN;
      expect(port).toBeGreaterThan(0);
      expect(token).toMatch(/^[0-9a-f]{32}$/);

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

describe('后台模式路由（computerUseMode=background）', () => {
  const origPlatform = process.platform;
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
  });

  /** bg 模式 harness：默认固定 win32 覆盖 Windows handle 路由；macOS / Linux 各自在专测中显式指定平台。 */
  function bgHarness(platform: NodeJS.Platform = 'win32'): { svc: ComputerService; hostCall: ReturnType<typeof vi.fn> } {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    const { svc } = harness({ computerUseMode: 'background' });
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    // harness 桩掉了 run —— 恢复真实实现，打桩侧车出口 host.call。
    const proto = ComputerService.prototype as unknown as { run: (s: unknown, a: unknown, i: unknown) => Promise<unknown> };
    (svc as unknown as { run: unknown }).run = proto.run.bind(svc);
    const hostCall = vi.fn(async () => 'ok');
    (svc as unknown as { host: { call: unknown } }).host.call = hostCall;
    return { svc, hostCall };
  }

  it('click 无 id/handle → isError 且文案含「后台模式」', async () => {
    const { svc, hostCall } = bgHarness();
    const r = await svc.execute('s1', 'click', { x: 10, y: 20 });
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toContain('后台模式');
    expect(hostCall).not.toHaveBeenCalled();
  });

  it('click {id} → host.call("click", {id, bg:true})', async () => {
    const { svc, hostCall } = bgHarness();
    const r = await svc.execute('s1', 'click', { id: 1 });
    expect(r.isError).toBeUndefined();
    expect(hostCall).toHaveBeenCalledWith('click', { id: 1, bg: true });
  });

  it('click {handle,x,y} 未先 screenshot(handle) → isError 提示先取图', async () => {
    const { svc } = bgHarness();
    const r = await svc.execute('s1', 'click', { handle: 5, x: 100, y: 50 });
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toContain('screenshot(handle)');
  });

  it('screenshot {handle} 存坐标映射；随后 click {handle,x,y} 换算 wx/wy 透传', async () => {
    const { svc, hostCall } = bgHarness();
    hostCall.mockResolvedValueOnce({ image: 'aGk=', handle: 5, w: 800, h: 600, imgW: 400, imgH: 300 });
    const shot = await svc.execute('s1', 'screenshot', { handle: 5 });
    expect(shot.isError).toBeUndefined();
    const note = (shot.content.find((c) => c.type === 'text') as { text: string }).text;
    expect(note).toContain('handle=5');
    expect(hostCall).toHaveBeenCalledWith('capture_window', { handle: 5 }, 10_000);

    const r = await svc.execute('s1', 'click', { handle: 5, x: 200, y: 150 });
    expect(r.isError).toBeUndefined();
    expect(hostCall).toHaveBeenCalledWith('click', { bg: true, handle: 5, wx: 400, wy: 300 });
  });

  it('hotkey 无目标 → isError；{keys,handle} → host.call 带 bg:true + handle', async () => {
    const { svc, hostCall } = bgHarness();
    const r1 = await svc.execute('s1', 'hotkey', { keys: 'ctrl+a' });
    expect(r1.isError).toBe(true);
    expect((r1.content[0] as { text: string }).text).toContain('后台模式');

    const r2 = await svc.execute('s1', 'hotkey', { keys: 'ctrl+a', handle: 5 });
    expect(r2.isError).toBeUndefined();
    expect(hostCall).toHaveBeenCalledWith('hotkey', { keys: 'ctrl+a', bg: true, handle: 5 });
  });

  it('activate bg → host.call 带 bg:true', async () => {
    const { svc, hostCall } = bgHarness();
    hostCall.mockResolvedValueOnce({ ok: true, mode: 'no-activate', window: { title: 'X' } });
    const r = await svc.execute('s1', 'activate', { title: 'X' });
    expect(r.isError).toBeUndefined();
    expect(hostCall).toHaveBeenCalledWith('activate', { title: 'X', bg: true });
    expect((r.content[0] as { text: string }).text).toContain('不改变焦点与层级');
  });

  it('scroll bg 无 handle → isError；带 handle+坐标走换算', async () => {
    const { svc, hostCall } = bgHarness();
    const r1 = await svc.execute('s1', 'scroll', { x: 10, y: 10, delta: -120 });
    expect(r1.isError).toBe(true);
    expect((r1.content[0] as { text: string }).text).toContain('后台模式');

    hostCall.mockResolvedValueOnce({ image: 'aGk=', handle: 7, w: 800, h: 600, imgW: 800, imgH: 600 });
    await svc.execute('s1', 'screenshot', { handle: 7 });
    const r2 = await svc.execute('s1', 'scroll', { handle: 7, x: 400, y: 300, delta: -120 });
    expect(r2.isError).toBeUndefined();
    expect(hostCall).toHaveBeenCalledWith('scroll', { bg: true, handle: 7, wx: 400, wy: 300, delta: -120 });
  });

  it('click {handle,x,y} 越界（x=imgW，严格小于）→ isError 报窗口图有效范围且不调侧车', async () => {
    const { svc, hostCall } = bgHarness();
    hostCall.mockResolvedValueOnce({ image: 'aGk=', handle: 5, w: 800, h: 600, imgW: 400, imgH: 300 });
    await svc.execute('s1', 'screenshot', { handle: 5 });
    hostCall.mockClear();
    const r = await svc.execute('s1', 'click', { handle: 5, x: 400, y: 150 });
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toContain('超出窗口截图范围 400x300');
    expect(hostCall).not.toHaveBeenCalled();
  });

  it('click {handle,x,y} 域内边界 (imgW-1,imgH-1) 仍换算透传（不误伤边界）', async () => {
    const { svc, hostCall } = bgHarness();
    hostCall.mockResolvedValueOnce({ image: 'aGk=', handle: 5, w: 800, h: 600, imgW: 400, imgH: 300 });
    await svc.execute('s1', 'screenshot', { handle: 5 });
    hostCall.mockClear();
    const r = await svc.execute('s1', 'click', { handle: 5, x: 399, y: 299 });
    expect(r.isError).toBeUndefined();
    expect(hostCall).toHaveBeenCalledWith('click', { bg: true, handle: 5, wx: 798, wy: 598 });
  });

  it('launch 在后台模式透传 bg:true，在前台模式不带 bg', async () => {
    const { svc: bgSvc, hostCall: bgHost } = bgHarness('win32');
    bgHost.mockResolvedValueOnce({ ok: true, resolvedPath: 'C:\\Windows\\notepad.exe', pid: 1234 });
    const rBg = await bgSvc.execute('s1', 'launch', { name: 'notepad' });
    expect(rBg.isError).toBeUndefined();
    expect(bgHost).toHaveBeenCalledWith('launch', { name: 'notepad', args: [], bg: true });

    const { svc: fgSvc } = harness({ computerUseMode: 'foreground' });
    fgSvc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    const proto = ComputerService.prototype as unknown as { run: (s: unknown, a: unknown, i: unknown) => Promise<unknown> };
    (fgSvc as unknown as { run: unknown }).run = proto.run.bind(fgSvc);
    const fgHost = vi.fn(async () => ({ ok: true, resolvedPath: 'C:\\Windows\\notepad.exe', pid: 1234 }));
    (fgSvc as unknown as { host: { call: unknown } }).host.call = fgHost;
    const rFg = await fgSvc.execute('s1', 'launch', { name: 'notepad' });
    expect(rFg.isError).toBeUndefined();
    expect(fgHost).toHaveBeenCalledWith('launch', { name: 'notepad', args: [] });
  });

  it('verifyScreenChange 跨窗口切换目标时不把旧窗口样本与新窗口混比', async () => {
    const { svc, hostCall } = bgHarness('win32');
    // 准备两张纯色/高对比差异样本：用 captureWindowSample 桩直接返回不同亮度样本
    const samples = [
      new Uint8Array(64).fill(10),
      new Uint8Array(64).fill(240),
      new Uint8Array(64).fill(20),
    ];
    let sampleIdx = 0;
    (svc as unknown as { captureWindowSample: (h: number) => Promise<Uint8Array> }).captureWindowSample = vi.fn(
      async () => samples[sampleIdx++]!,
    );

    // 窗口 10 首写：只记录基准，无 [verify]
    hostCall.mockResolvedValueOnce({ image: 'aGk=', handle: 10, w: 400, h: 300, imgW: 400, imgH: 300 });
    await svc.execute('s1', 'screenshot', { handle: 10 });
    const w1 = await svc.execute('s1', 'click', { handle: 10, x: 10, y: 10 });
    expect((w1.content[0] as { text: string }).text).not.toContain('[verify]');

    // 切到窗口 20 首写：目标变了，绝不能拿窗口 10 的样本比对出虚假差异
    hostCall.mockResolvedValueOnce({ image: 'aGk=', handle: 20, w: 400, h: 300, imgW: 400, imgH: 300 });
    await svc.execute('s1', 'screenshot', { handle: 20 });
    const w2 = await svc.execute('s1', 'click', { handle: 20, x: 10, y: 10 });
    expect((w2.content[0] as { text: string }).text).not.toContain('[verify]');

    // 窗口 20 第二写：同目标比对生效，产出 [verify] 窗口像素变化
    const w3 = await svc.execute('s1', 'click', { handle: 20, x: 20, y: 20 });
    expect((w3.content[0] as { text: string }).text).toContain('[verify] 窗口像素变化');
  });

  it('审批预览在后台 handle 动作下优先复用匹配的窗口截图，不回退抓用户前台桌面', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const { svc, send } = harness({ computerUseMode: 'background' });
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'default' })) as never);
    const proto = ComputerService.prototype as unknown as { run: (s: unknown, a: unknown, i: unknown) => Promise<unknown> };
    (svc as unknown as { run: unknown }).run = proto.run.bind(svc);
    const hostCall = vi.fn(async (method: string) => {
      if (method === 'capture_window') return { image: 'V0lOX1NIT1Q=', handle: 5, w: 400, h: 300, imgW: 400, imgH: 300 };
      return 'ok';
    });
    (svc as unknown as { host: { call: unknown } }).host.call = hostCall;
    const captureScreenSpy = vi.fn(async () => 'U0NSRUVOX1NIT1Q=');
    (svc as unknown as { captureScreenJpeg: unknown }).captureScreenJpeg = captureScreenSpy;

    await svc.execute('s1', 'screenshot', { handle: 5 });
    const pending = svc.execute('s1', 'click', { handle: 5, x: 20, y: 30 });
    await vi.waitFor(() => expect(requests(send)).toHaveLength(1));
    const req = requests(send)[0] as unknown as { requestId: string; computerAction?: { previewImage?: string } };
    expect(req.computerAction?.previewImage).toBe('data:image/jpeg;base64,V0lOX1NIT1Q=');
    expect(captureScreenSpy).not.toHaveBeenCalled();
    svc.answerPermission(req.requestId, 'allow');
    await pending;
    await svc.stop();
  });

  it('Linux X11 后台模式不支持的动作（scroll / hotkey / handle 坐标 click·type / double_click / right_click）审批前直接拒绝，不弹卡', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const { svc, send } = harness({ computerUseMode: 'background' });
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'default' })) as never);
    const proto = ComputerService.prototype as unknown as { run: (s: unknown, a: unknown, i: unknown) => Promise<unknown> };
    (svc as unknown as { run: unknown }).run = proto.run.bind(svc);
    const hostCall = vi.fn(async () => 'ok');
    (svc as unknown as { host: { call: unknown } }).host.call = hostCall;
    (svc as unknown as { captureWindowSample: unknown }).captureWindowSample = vi.fn(async () => new Uint8Array(64).fill(100));
    try {
      await svc.ensure();
      const sRes = await svc.execute('s1', 'scroll', { handle: 5, x: 10, y: 10, delta: -120 });
      const hRes = await svc.execute('s1', 'hotkey', { handle: 5, keys: 'ctrl+a' });
      const cRes = await svc.execute('s1', 'click', { handle: 5, x: 10, y: 10 });
      const tRes = await svc.execute('s1', 'type', { handle: 5, x: 10, y: 10, text: 'hi' });
      const dRes = await svc.execute('s1', 'double_click', { id: 7 });
      const rRes = await svc.execute('s1', 'right_click', { id: 7 });
      for (const res of [sRes, hRes, cRes, tRes, dRes, rRes]) {
        expect(res.isError).toBe(true);
        expect((res.content[0] as { text: string }).text).toContain('Linux X11');
      }
      expect(requests(send)).toEqual([]);
      expect(hostCall).not.toHaveBeenCalled();

      // click(id) 在 Linux 后台走 AT-SPI 合法路径，进入审批而非被前置拒绝
      const okPending = svc.execute('s1', 'click', { id: 7 });
      await vi.waitFor(() => expect(requests(send)).toHaveLength(1));
      svc.answerPermission(requests(send)[0]!.requestId, 'allow');
      const okRes = await okPending;
      expect(okRes.isError).toBeUndefined();
      expect(hostCall).toHaveBeenCalledWith('click', { id: 7, bg: true });
    } finally {
      await svc.stop();
    }
  });
});

describe('前台坐标空间（tree-first：默认 screen，shot 需显式声明）', () => {
  /** 前台 harness：恢复真实 run + host.call 打桩，yolo 直通免审批。 */
  function fgHarness(): { svc: ComputerService; hostCall: ReturnType<typeof vi.fn> } {
    const { svc } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    const proto = ComputerService.prototype as unknown as { run: (s: unknown, a: unknown, i: unknown) => Promise<unknown> };
    (svc as unknown as { run: unknown }).run = proto.run.bind(svc);
    const hostCall = vi.fn(async () => 'ok');
    (svc as unknown as { host: { call: unknown } }).host.call = hostCall;
    // 模拟「本会话截过图」：屏幕 1920x1080 缩放为 1568x882
    (svc as unknown as { lastShotScaleBySession: Map<string, unknown> }).lastShotScaleBySession.set('s1', {
      screenW: 1920, screenH: 1080, shotW: 1568, shotH: 882,
    });
    return { svc, hostCall };
  }

  it('有截图历史时裸 x/y 仍按桌面物理像素透传（tree bbox 直接用，不被旧截图误缩放）', async () => {
    const { svc, hostCall } = fgHarness();
    const r = await svc.execute('s1', 'click', { x: 100, y: 200 });
    expect(r.isError).toBeUndefined();
    expect(hostCall).toHaveBeenCalledWith('click', { x: 100, y: 200 });
  });

  it('space:"shot" 显式声明才把「最近截图坐标」等比换算回桌面', async () => {
    const { svc, hostCall } = fgHarness();
    const r = await svc.execute('s1', 'click', { x: 784, y: 441, space: 'shot' });
    expect(r.isError).toBeUndefined();
    expect(hostCall).toHaveBeenCalledWith('click', { x: 960, y: 540 });
  });

  it('space:"shot" 但本会话无截图 → fail-closed 报错并要求先调用 screenshot（且不跨会话串用其它会话的截图映射）', async () => {
    const { svc, hostCall } = fgHarness();
    // s1 有截图映射，但 s2 从未截图：s2 使用 space:"shot" 必须被拒绝
    const cross = await svc.execute('s2', 'click', { x: 500, y: 300, space: 'shot' });
    expect(cross.isError).toBe(true);
    expect((cross.content[0] as { text: string }).text).toContain('screenshot');
    expect(hostCall).not.toHaveBeenCalled();

    svc.releaseOwnerForSession('s2');
    (svc as unknown as { lastShotScaleBySession: Map<string, unknown> }).lastShotScaleBySession.clear();
    const r = await svc.execute('s1', 'scroll', { x: 500, y: 300, delta: -120, space: 'shot' });
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toContain('screenshot');
    expect(hostCall).not.toHaveBeenCalled();
  });

  it('space:"shot" 越界（x=shotW 严格小于）→ isError 报有效范围且不调侧车；type 同语义', async () => {
    const { svc, hostCall } = fgHarness();
    const r = await svc.execute('s1', 'click', { x: 1568, y: 441, space: 'shot' });
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toContain('超出截图范围 1568x882');
    expect(hostCall).not.toHaveBeenCalled();

    const t = await svc.execute('s1', 'type', { x: 9999, y: 50, space: 'shot', text: 'hi' });
    expect(t.isError).toBe(true);
    expect((t.content[0] as { text: string }).text).toContain('超出截图范围');
    expect(hostCall).not.toHaveBeenCalled();
  });

  it('默认 screen 空间绝不校验（多屏负坐标/超主屏宽合法）→ 原样透传', async () => {
    const { svc, hostCall } = fgHarness();
    const r = await svc.execute('s1', 'click', { x: -1920, y: 300 });
    expect(r.isError).toBeUndefined();
    expect(hostCall).toHaveBeenCalledWith('click', { x: -1920, y: 300 });
  });

  it('type 无坐标 focused 分支不受越界校验影响（hotkey 后输入场景）', async () => {
    const { svc, hostCall } = fgHarness();
    const r = await svc.execute('s1', 'type', { text: 'hi' });
    expect(r.isError).toBeUndefined();
    expect(hostCall).toHaveBeenCalledWith('type', { focused: true, text: 'hi' });
  });
});

describe('挂起审批的回收收尾（stop / releaseSession，委托 ApprovalBroker）', () => {
  it('stop：挂起审批按拒绝收尾并解锁卡片（permission.resolved optionId undefined）', async () => {
    const { svc, send } = harness();
    const p = svc.execute('s1', 'click', { id: 1 });
    await waitRequests(send, 1);
    const requestId = requests(send)[0]!.requestId;

    await svc.stop();
    expect((await p).isError).toBe(true);

    const resolved = send.mock.calls
      .map((c) => (c[1] as { event?: { type?: string; requestId?: string; optionId?: string } }).event)
      .filter((e) => e?.type === 'permission.resolved');
    expect(resolved.map((e) => e?.requestId)).toEqual([requestId]);
    expect(resolved[0]?.optionId).toBeUndefined();
  });

  it('releaseSession：只拒该会话的挂起审批，其他会话仍可正常应答', async () => {
    const { svc, send } = harness();
    const p1 = svc.execute('s1', 'click', { id: 1 });
    await waitRequests(send, 1);
    const p2 = svc.execute('s2', 'click', { id: 2 });
    await waitRequests(send, 2);

    await svc.releaseSession('s1');
    expect((await p1).isError).toBe(true);

    // 其他会话的挂起未受影响：应答后照常放行执行，不重弹审批卡
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await p2).isError).toBeUndefined();
    expect(requests(send).length).toBe(2);
  });
});

// ------------------------------------------------------------ 截图字节去重

describe('截图字节去重（同会话同目标逐字节相同省图，连省 2 次封顶）', () => {
  const winShot = (image: string, blank = false) => ({
    image,
    handle: 7,
    w: 800,
    h: 600,
    imgW: 800,
    imgH: 600,
    blank,
  });
  const hasImage = (res: { content: Array<{ type: string }> }) => res.content.some((c) => c.type === 'image');
  const textOf = (res: { content: Array<{ type: string; text?: string }> }) =>
    (res.content.find((c) => c.type === 'text') as { text: string }).text;

  it('同字节：回图 → 省图（连续第 1 次）→ 省图（第 2 次）→ 第 3 次相同强制回图', async () => {
    const { svc } = harness();
    realRun(svc, vi.fn(async () => winShot('QUFB')));
    expect(hasImage(await svc.execute('s1', 'screenshot', { handle: 7 }))).toBe(true);
    const second = await svc.execute('s1', 'screenshot', { handle: 7 });
    expect(hasImage(second)).toBe(false);
    expect(textOf(second)).toContain('逐字节相同');
    expect(textOf(second)).toContain('连续第 1 次');
    expect(hasImage(await svc.execute('s1', 'screenshot', { handle: 7 }))).toBe(false);
    expect(hasImage(await svc.execute('s1', 'screenshot', { handle: 7 }))).toBe(true);
  });

  it('字节变化 → 回图并重置基准（新帧的第 1 次重复才省）', async () => {
    const { svc } = harness();
    const hostCall = vi.fn();
    hostCall
      .mockResolvedValueOnce(winShot('QUFB'))
      .mockResolvedValueOnce(winShot('Q0ND'))
      .mockResolvedValueOnce(winShot('Q0ND'));
    realRun(svc, hostCall);
    expect(hasImage(await svc.execute('s1', 'screenshot', { handle: 7 }))).toBe(true);
    expect(hasImage(await svc.execute('s1', 'screenshot', { handle: 7 }))).toBe(true);
    expect(hasImage(await svc.execute('s1', 'screenshot', { handle: 7 }))).toBe(false);
  });

  it('会话隔离：另一会话同字节首帧照常回图，互不串扰', async () => {
    const { svc } = harness();
    realRun(svc, vi.fn(async () => winShot('QUFB')));
    expect(hasImage(await svc.execute('s1', 'screenshot', { handle: 7 }))).toBe(true);
    expect(hasImage(await svc.execute('s2', 'screenshot', { handle: 7 }))).toBe(true);
    expect(hasImage(await svc.execute('s1', 'screenshot', { handle: 7 }))).toBe(false);
  });

  it('空 sessionId（外部 MCP 调用方）不去重', async () => {
    const { svc } = harness();
    realRun(svc, vi.fn(async () => winShot('QUFB')));
    expect(hasImage(await svc.execute('', 'screenshot', { handle: 7 }))).toBe(true);
    expect(hasImage(await svc.execute('', 'screenshot', { handle: 7 }))).toBe(true);
  });

  it('blank 灰图不判重：连续两次都回图（带纯色警告）', async () => {
    const { svc } = harness();
    realRun(svc, vi.fn(async () => winShot('QUFB', true)));
    const first = await svc.execute('s1', 'screenshot', { handle: 7 });
    expect(hasImage(first)).toBe(true);
    expect(textOf(first)).toContain('近乎纯色');
    expect(hasImage(await svc.execute('s1', 'screenshot', { handle: 7 }))).toBe(true);
  });

  it('releaseSession 清该会话去重态（再拍同字节重新回图）', async () => {
    const { svc } = harness();
    realRun(svc, vi.fn(async () => winShot('QUFB')));
    expect(hasImage(await svc.execute('s1', 'screenshot', { handle: 7 }))).toBe(true);
    expect(hasImage(await svc.execute('s1', 'screenshot', { handle: 7 }))).toBe(false);
    await svc.releaseSession('s1');
    expect(hasImage(await svc.execute('s1', 'screenshot', { handle: 7 }))).toBe(true);
  });
});

describe('主屏截图 sidecar capture_screen 兜底（附-1）', () => {
  it('desktopCapturer 返回空源时经 running sidecar capture_screen 成功恢复图像；sidecar 亦失败则抛「未获取到屏幕截图源」', async () => {
    vi.useFakeTimers();
    screenMockState.enabled = true;
    try {
      const { svc } = harness();
      (svc as unknown as { run: unknown }).run = (
        ComputerService.prototype as unknown as { run: unknown }
      ).run;
      screenMockState.getSources.mockResolvedValue([]);
      const goodThumb = {
        isEmpty: () => false,
        toJPEG: () => Buffer.from('sidecar-jpeg'),
        getSize: () => ({ width: 1280, height: 720 }),
      };
      screenMockState.createFromBuffer.mockReturnValue(goodThumb);
      const hostCall = vi.fn(async (method: string) => {
        if (method === 'capture_screen') return { image: Buffer.from('sidecar-jpeg').toString('base64'), w: 1920, h: 1080, imgW: 1280, imgH: 720 };
        return 'ok';
      });
      (svc as unknown as { host: { running: boolean; call: unknown } }).host = { running: true, call: hostCall };

      const p = svc.execute('s1', 'screenshot', {});
      await vi.advanceTimersByTimeAsync(300);
      const okRes = await p;
      expect(okRes.isError).toBeUndefined();
      expect(okRes.content[0]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
      expect(hostCall).toHaveBeenCalledWith('capture_screen', { maxDim: 1568, x: 0, y: 0, w: 1920, h: 1080 }, 10_000);

      // blank:true（全黑/纯色驱动空帧）必须拒收并继续回退报错
      const blankHostCall = vi.fn(async () => ({ image: Buffer.from('black').toString('base64'), blank: true }));
      (svc as unknown as { host: { running: boolean; call: unknown } }).host = { running: true, call: blankHostCall };
      const pb = svc.execute('s1', 'screenshot', {});
      await vi.advanceTimersByTimeAsync(300);
      const blankRes = await pb;
      expect(blankRes.isError).toBe(true);
      expect((blankRes.content[0] as { text: string }).text).toContain('未获取到屏幕截图源');

      // 侧车也报错时仍回退「未获取到屏幕截图源」
      const failHostCall = vi.fn(async () => {
        throw new Error('copyFromScreen blocked');
      });
      (svc as unknown as { host: { running: boolean; call: unknown } }).host = { running: true, call: failHostCall };
      const p2 = svc.execute('s1', 'screenshot', {});
      await vi.advanceTimersByTimeAsync(300);
      const errRes = await p2;
      expect(errRes.isError).toBe(true);
      expect((errRes.content[0] as { text: string }).text).toContain('未获取到屏幕截图源');
    } finally {
      screenMockState.enabled = false;
      screenMockState.getSources.mockReset().mockResolvedValue([]);
      screenMockState.createFromBuffer.mockReset().mockImplementation(() => ({
        isEmpty: () => true,
        toJPEG: () => Buffer.alloc(0),
        getSize: () => ({ width: 0, height: 0 }),
      }));
      vi.useRealTimers();
    }
  });
});

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function lifecycleHarness(opts?: {
  hostEnsure?: () => Promise<void>;
  hostStop?: () => void;
  mcpEnsure?: () => Promise<void>;
  mcpClose?: () => Promise<void>;
}) {
  const store = { get: () => ({ computerUse: true, claudeMcpConfig: '' }) };
  const svc = new ComputerService(store as never);
  (svc as unknown as { run: unknown }).run = vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  const send = vi.fn();
  svc.attach({ send, isDestroyed: () => false } as never);

  const host = (svc as unknown as {
    host: {
      running: boolean;
      exitHook?: () => void;
      ensure: ReturnType<typeof vi.fn>;
      call: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    };
  }).host;
  host.running = false;
  host.ensure = vi.fn(async () => {
    if (opts?.hostEnsure) await opts.hostEnsure();
    host.running = true;
  });
  host.call = vi.fn(async () => 'ok');
  host.stop = vi.fn(() => {
    host.running = false;
    opts?.hostStop?.();
  });

  const mcp = {
    port: 47000,
    ensure: vi.fn(async () => {
      if (opts?.mcpEnsure) await opts.mcpEnsure();
    }),
    close: vi.fn(async () => {
      await opts?.mcpClose?.();
    }),
    forgetSession: vi.fn(),
  };
  (svc as unknown as { mcp: unknown }).mcp = mcp;

  return { svc, send, host, mcp };
}

describe('生命周期并发与启停竞态（ensure / stop / onHostGone）', () => {
  it('并发 execute 在 host.ensure 已完成但 mcp.ensure 仍挂起时复用在途启动，不再报「受管桌面未就绪：starting」', async () => {
    const mcpGate = deferred<void>();
    const { svc, host, mcp } = lifecycleHarness({ mcpEnsure: () => mcpGate.promise });
    try {
      const p1 = svc.execute('s1', 'list_windows', {});
      await vi.waitFor(() => expect(mcp.ensure).toHaveBeenCalledTimes(1));
      expect(host.running).toBe(true);
      expect(svc.getState().status).toBe('starting');

      let p2Settled = false;
      const p2 = svc.execute('s1', 'list_windows', {}).then((res) => {
        p2Settled = true;
        return res;
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(p2Settled).toBe(false);

      mcpGate.resolve();
      const [r1, r2] = await Promise.all([p1, p2]);

      expect(r1.isError).toBeUndefined();
      expect((r1.content[0] as { text: string }).text).toBe('ok');
      expect(r2.isError).toBeUndefined();
      expect((r2.content[0] as { text: string }).text).toBe('ok');
      expect(host.ensure).toHaveBeenCalledTimes(1);
      expect(mcp.ensure).toHaveBeenCalledTimes(1);
      expect(svc.getState().status).toBe('running');
    } finally {
      mcpGate.resolve();
      await svc.stop();
    }
  });

  it('ensure 等待 host.ensure 期间调用 stop()：旧启动作废，终态保持 off 且 error 为 undefined', async () => {
    const hostGate = deferred<void>();
    const { svc, mcp } = lifecycleHarness({ hostEnsure: () => hostGate.promise });
    try {
      const ensureP = svc.ensure();
      await vi.waitFor(() => expect(svc.getState().status).toBe('starting'));

      const stopP = svc.stop();
      hostGate.resolve();
      const [ensured] = await Promise.all([ensureP, stopP]);

      expect(ensured.status).toBe('off');
      expect(ensured.error).toBeUndefined();
      expect(svc.getState().status).toBe('off');
      expect(svc.getState().error).toBeUndefined();
      expect(mcp.ensure).not.toHaveBeenCalled();
    } finally {
      hostGate.resolve();
      await svc.stop();
    }
  });

  it('ensure 等待 mcp.ensure 期间调用 stop()：收尾关闭 mcp 与 host，终态保持 off 且 error 为 undefined', async () => {
    const mcpGate = deferred<void>();
    const { svc, host, mcp } = lifecycleHarness({ mcpEnsure: () => mcpGate.promise });
    try {
      const ensureP = svc.ensure();
      await vi.waitFor(() => expect(mcp.ensure).toHaveBeenCalledTimes(1));

      const stopP = svc.stop();
      mcpGate.resolve();
      const [ensured] = await Promise.all([ensureP, stopP]);

      expect(ensured.status).toBe('off');
      expect(ensured.error).toBeUndefined();
      expect(svc.getState().status).toBe('off');
      expect(svc.getState().error).toBeUndefined();
      expect(host.running).toBe(false);
      expect(mcp.close).toHaveBeenCalled();
      expect(host.stop).toHaveBeenCalled();

      mcp.ensure.mockImplementationOnce(async () => undefined);
      const next = await svc.ensure();
      expect(next.status).toBe('running');
    } finally {
      mcpGate.resolve();
      await svc.stop();
    }
  });

  it('ensure 在 stop 后 reject 不覆盖 error/status', async () => {
    const hostGate = deferred<void>();
    const { svc } = lifecycleHarness({ hostEnsure: () => hostGate.promise });
    try {
      const ensureP = svc.ensure();
      await vi.waitFor(() => expect(svc.getState().status).toBe('starting'));

      const stopP = svc.stop();
      hostGate.reject(new Error('late spawn failure'));
      await Promise.all([ensureP, stopP]);

      expect(svc.getState().status).toBe('off');
      expect(svc.getState().error).toBeUndefined();
    } finally {
      hostGate.resolve();
      await svc.stop();
    }
  });

  it('off 状态下 onHostGone 静默忽略且不记 warn 或设置 error', async () => {
    const { svc, host } = lifecycleHarness();
    const warn = log.warn as ReturnType<typeof vi.fn>;
    warn.mockClear();
    expect(svc.getState().status).toBe('off');

    host.exitHook?.();
    expect(warn).not.toHaveBeenCalled();
    expect(svc.getState().status).toBe('off');
    expect(svc.getState().error).toBeUndefined();
  });
});

describe('darwin TCC 权限预检与降级', () => {
  it('Accessibility 未授权时仅阻断 AX/键鼠操作且仅首次弹窗提示，screenshot/list_windows 与 ensure 不被误伤', async () => {
    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    screenMockState.axTrusted = false;
    screenMockState.axTrustCalls = [];
    screenMockState.screenPermission = 'granted';
    screenMockState.enabled = true;
    const { svc } = harness({ computerUseMode: 'foreground' });
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    try {
      await expect(svc.ensure()).resolves.toMatchObject({ status: 'running' });

      const lw = await svc.execute('s1', 'list_windows', {});
      expect(lw.isError).toBeUndefined();
      expect(screenMockState.axTrustCalls).toEqual([]);

      const treeRes = await svc.execute('s1', 'tree', {});
      expect(treeRes.isError).toBe(true);
      expect((treeRes.content[0] as { text: string }).text).toContain('Accessibility');

      const clickRes = await svc.execute('s1', 'click', { x: 10, y: 20 });
      expect(clickRes.isError).toBe(true);
      expect((clickRes.content[0] as { text: string }).text).toContain('Accessibility');
      expect(screenMockState.axTrustCalls).toEqual([true, false]);
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
      screenMockState.axTrusted = true;
      screenMockState.axTrustCalls = [];
      screenMockState.enabled = false;
      await svc.stop();
    }
  });

  it('Screen Recording 未授权时直接在截图预检报错，不回退返回仅有壁纸的侧车帧', async () => {
    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    screenMockState.axTrusted = true;
    screenMockState.screenPermission = 'denied';
    screenMockState.enabled = true;
    screenMockState.getSources.mockClear();

    const { svc } = harness({ computerUseMode: 'background' });
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    const proto = ComputerService.prototype as unknown as { run: (s: unknown, a: unknown, i: unknown) => Promise<unknown> };
    (svc as unknown as { run: unknown }).run = proto.run.bind(svc);
    const hostCall = vi.fn(async () => ({ image: 'fakeWallpaper', blank: false }));
    (svc as unknown as { host: { call: unknown } }).host.call = hostCall;
    (svc as unknown as { captureWindowSample: unknown }).captureWindowSample = vi.fn(async () => new Uint8Array(64).fill(100));
    try {
      const primaryShot = await svc.execute('s1', 'screenshot', {});
      expect(primaryShot.isError).toBe(true);
      expect((primaryShot.content[0] as { text: string }).text).toContain('屏幕录制权限');
      expect(screenMockState.getSources).not.toHaveBeenCalled();
      expect(hostCall).not.toHaveBeenCalled();

      const winShot = await svc.execute('s1', 'screenshot', { handle: 5 });
      expect(winShot.isError).toBe(true);
      expect((winShot.content[0] as { text: string }).text).toContain('屏幕录制权限');
      expect(hostCall).not.toHaveBeenCalled();

      // not-determined / unknown 放行首次截图尝试（不因尚未弹过系统授权误拦）
      for (const perm of ['not-determined', 'unknown']) {
        screenMockState.screenPermission = perm;
        screenMockState.getSources.mockClear();
        const attempt = await svc.execute('s1', 'screenshot', {});
        expect((attempt.content[0] as { text: string }).text).not.toContain('屏幕录制权限');
      }
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
      screenMockState.screenPermission = 'granted';
      screenMockState.enabled = false;
      await svc.stop();
    }
  });

  it('macOS 后台模式全动作（handle 坐标 click/double_click/right_click/type/scroll、hotkey、launch）经 CGEventPostToPid 链路透传 bg:true', async () => {
    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    screenMockState.axTrusted = true;
    screenMockState.screenPermission = 'granted';
    screenMockState.enabled = true;
    const { svc } = harness({ computerUseMode: 'background' });
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    const proto = ComputerService.prototype as unknown as { run: (s: unknown, a: unknown, i: unknown) => Promise<unknown> };
    (svc as unknown as { run: unknown }).run = proto.run.bind(svc);
    const hostCall = vi.fn(async (method: string) => {
      if (method === 'capture_window') return { image: 'aGk=', handle: 5, w: 800, h: 600, imgW: 400, imgH: 300 };
      if (method === 'launch') return { ok: true, resolvedPath: '/Applications/TextEdit.app' };
      return 'ok';
    });
    (svc as unknown as { host: { call: unknown } }).host.call = hostCall;
    (svc as unknown as { captureWindowSample: unknown }).captureWindowSample = vi.fn(async () => new Uint8Array(64).fill(100));
    try {
      await svc.ensure();
      await svc.execute('s1', 'screenshot', { handle: 5 });
      const cRes = await svc.execute('s1', 'click', { handle: 5, x: 100, y: 75 });
      const dRes = await svc.execute('s1', 'double_click', { id: 7 });
      const rRes = await svc.execute('s1', 'right_click', { handle: 5, x: 50, y: 50 });
      const tRes = await svc.execute('s1', 'type', { handle: 5, x: 50, y: 50, text: 'hi' });
      const sRes = await svc.execute('s1', 'scroll', { handle: 5, x: 100, y: 150, delta: -120 });
      const hRes = await svc.execute('s1', 'hotkey', { handle: 5, keys: 'cmd+a' });
      const lRes = await svc.execute('s1', 'launch', { name: 'TextEdit' });
      for (const res of [cRes, dRes, rRes, tRes, sRes, hRes, lRes]) {
        expect(res.isError).toBeUndefined();
      }
      expect(hostCall).toHaveBeenCalledWith('click', { bg: true, handle: 5, wx: 200, wy: 150 });
      expect(hostCall).toHaveBeenCalledWith('double_click', { id: 7, bg: true });
      expect(hostCall).toHaveBeenCalledWith('right_click', { bg: true, handle: 5, wx: 100, wy: 100 });
      expect(hostCall).toHaveBeenCalledWith('type', { bg: true, handle: 5, wx: 100, wy: 100, text: 'hi' });
      expect(hostCall).toHaveBeenCalledWith('scroll', { bg: true, handle: 5, wx: 200, wy: 300, delta: -120 });
      expect(hostCall).toHaveBeenCalledWith('hotkey', { keys: 'cmd+a', bg: true, handle: 5 });
      expect(hostCall).toHaveBeenCalledWith('launch', { name: 'TextEdit', args: [], bg: true });
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
      screenMockState.enabled = false;
      await svc.stop();
    }
  });

  it('remoteInput 尊重其它会话 write 独占并在同会话内串行化', async () => {
    const { svc } = harness({ computerUseMode: 'foreground' });
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    const hostCall = vi.fn<(method: string) => Promise<string>>(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return 'ok';
    });
    (svc as unknown as { host: { call: unknown } }).host.call = hostCall;
    (svc as unknown as { captureWindowSample: unknown }).captureWindowSample = vi.fn(async () => new Uint8Array(64).fill(100));
    try {
      await svc.execute('owner-sess', 'click', { x: 10, y: 10 });
      hostCall.mockClear();

      await expect(svc.remoteInput('other-sess', { kind: 'click', x: 50, y: 50 })).rejects.toThrow(/owner-se/);
      expect(hostCall).not.toHaveBeenCalled();

      const order: string[] = [];
      hostCall.mockImplementation(async (method: string) => {
        order.push(`start:${method}`);
        await new Promise((r) => setTimeout(r, 15));
        order.push(`end:${method}`);
        return 'ok';
      });
      await Promise.all([
        svc.remoteInput('owner-sess', { kind: 'click', x: 10, y: 20 }),
        svc.remoteInput('owner-sess', { kind: 'rightClick', x: 30, y: 40 }),
      ]);
      expect(order).toEqual(['start:click', 'end:click', 'start:right_click', 'end:right_click']);
    } finally {
      await svc.stop();
    }
  });

  it('Linux HiDPI (scaleFactor=2) 统一按物理像素换算 space:"shot"，且与 Windows/macOS 语义区分', async () => {
    const origPlatform = process.platform;
    const { pointerSpaceSize } = await import('./ComputerService');
    try {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      expect(pointerSpaceSize({ size: { width: 1920, height: 1080 }, scaleFactor: 2 })).toEqual({
        width: 3840,
        height: 2160,
      });

      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      expect(pointerSpaceSize({ size: { width: 1920, height: 1080 }, scaleFactor: 2 })).toEqual({
        width: 1920,
        height: 1080,
      });

      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      expect(pointerSpaceSize({ size: { width: 1920, height: 1080 }, scaleFactor: 2 })).toEqual({
        width: 1920,
        height: 1080,
      });
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
    }
  });

  it('stop() 会作废队列中尚未执行的远程输入（不延迟执行到新一轮启动后）', async () => {
    const { svc } = harness({ computerUseMode: 'foreground' });
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const calls: string[] = [];
    const hostCall = vi.fn(async (method: string) => {
      calls.push(method);
      if (method === 'click') await firstGate;
      return 'ok';
    });
    (svc as unknown as { host: { call: unknown } }).host.call = hostCall;
    const p1 = svc.remoteInput('s-queue', { kind: 'click', x: 1, y: 2 });
    const p2 = svc.remoteInput('s-queue', { kind: 'rightClick', x: 3, y: 4 });
    await vi.waitFor(() => expect(calls).toEqual(['click']));
    const stopP = svc.stop();
    (svc as unknown as { status: string }).status = 'running';
    releaseFirst();
    await Promise.allSettled([p1, stopP]);
    await expect(p2).rejects.toThrow(/停止或重新启动/u);
    expect(calls).toEqual(['click']);
  });

  describe('ComputerService (English localization)', () => {
    afterEach(() => {
      setMainLang('zh');
    });

    it('mainLang=en 时 tree/receipt 截断、activate 回执与 stop 作废远程输入均返回英文', async () => {
      setMainLang('en');
      const { svc } = harness({ computerUseMode: 'foreground' });
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r) => {
        releaseFirst = r;
      });
      const hostCall = vi.fn(async (method: string) => {
        if (method === 'get_tree') return 'x'.repeat(40_050);
        if (method === 'activate') return { ok: true, window: { title: 'Notepad' } };
        if (method === 'click') {
          await firstGate;
          return 'ok';
        }
        return 'r'.repeat(250);
      });
      realRun(svc, hostCall);

      try {
        const treeRes = await svc.execute('s-en', 'tree', {});
        expect(treeRes.isError).toBeUndefined();
        expect((treeRes.content[0] as { text: string }).text).toContain('…[truncated 50 chars]');

        const actRes = await svc.execute('s-en', 'activate', { handle: 1 });
        expect((actRes.content[0] as { text: string }).text).toBe('Activated window: Notepad');

        const typeRes = await svc.execute('s-en', 'type', { id: 1, text: 'hello' });
        expect((typeRes.content[0] as { text: string }).text).toContain('…[truncated 50 chars]');

        await expect(svc.remoteInput('s-en-other', { kind: 'click', x: 1, y: 2 })).rejects.toThrow(
          'Desktop control is currently held by session s-en',
        );

        const p1 = svc.remoteInput('s-en', { kind: 'click', x: 1, y: 2 });
        const p2 = svc.remoteInput('s-en', { kind: 'rightClick', x: 3, y: 4 });
        const p2Err = p2.catch((err: unknown) => err);
        await vi.waitFor(() => expect(hostCall).toHaveBeenCalledWith('click', expect.anything()));
        const stopP = svc.stop();
        (svc as unknown as { status: string }).status = 'running';
        releaseFirst();
        await Promise.allSettled([p1, stopP]);
        await expect(p2Err).resolves.toMatchObject({
          message: 'Desktop control has stopped or restarted; please retry',
        });
      } finally {
        await svc.stop();
      }
    });
  });
});

describe('远程观测状态推送（多会话并发 + 在途动作摘要）', () => {
  it('会话 s1 阻塞期间 s2 执行只读动作仍实时触发 onStateChange（非全局边沿不漏推）且携带当次在途摘要', async () => {
    const { svc, send } = harness();
    svc.bindSessionResolver(((id: string) =>
      id === 's2' ? { engine: 'pi', permissionMode: 'yolo' } : { engine: 'pi', permissionMode: 'default' }) as never);

    const snapshots: Array<{
      acting: Record<string, number>;
      summaries: Record<string, string>;
    }> = [];
    svc.onStateChange((_state, acting, inFlightSummaries) => {
      snapshots.push({
        acting: Object.fromEntries(acting),
        summaries: Object.fromEntries(inFlightSummaries ?? new Map()),
      });
    });

    // s1 发起写动作并在审批处挂起（全局 acting 0 → 1）
    const p1 = svc.execute('s1', 'click', { x: 100, y: 200 });
    await waitRequests(send, 1);

    // s2 并发执行只读 screenshot（全局 acting 1 → 2，不触发 globalEdge；actions 中尚无 s2 记录）
    let releaseS2!: () => void;
    const s2Gate = new Promise<void>((r) => {
      releaseS2 = r;
    });
    (svc as unknown as { run: unknown }).run = vi.fn(async () => {
      await s2Gate;
      return { content: [{ type: 'text', text: 'ok' }] };
    });

    const p2 = svc.execute('s2', 'screenshot', {});
    await vi.waitFor(() => {
      expect(snapshots.some((s) => s.acting.s2 === 1)).toBe(true);
    });
    const s2Enter = snapshots.find((s) => s.acting.s2 === 1)!;
    expect(s2Enter.acting.s1).toBe(1);
    expect(s2Enter.summaries.s2).toBe('截屏（jpeg q75 ≤1568px）');

    // s2 结束（全局 acting 2 → 1）：立即推送 s2 归零
    releaseS2();
    await p2;
    const s2Exit = snapshots[snapshots.length - 1]!;
    expect(s2Exit.acting.s2).toBeUndefined();
    expect(s2Exit.acting.s1).toBe(1);
    expect(s2Exit.summaries.s2).toBeUndefined();

    // 验证连续二次调用（即使 s2 已有历史 action）在途摘要仍是当次工具而非上一条完成记录
    const p3 = svc.execute('s2', 'list_windows', {});
    await vi.waitFor(() => {
      expect(snapshots.some((s) => s.acting.s2 === 1 && s.summaries.s2 === '枚举顶层窗口列表')).toBe(true);
    });
    await p3;

    svc.answerPermission(requests(send)[0]!.requestId, 'reject');
    await p1;
    await svc.stop();
  });

  it('decideRemoteInputOwner 与 remoteInput 防护：子会话回合结束释放独占权后回落宿主、已销毁子会话拒绝续锁（N2/M4）', async () => {
    const { decideRemoteInputOwner } = await import('./policy');
    const now = 1_000_000;

    // 1. 子会话 c1 仍持有未过期 owner：允许并维持 owner=c1
    expect(
      decideRemoteInputOwner(
        { sessionId: 'c1', lastActionAt: now - 1000 },
        'c1',
        () => ({ hostSessionId: 'p1' }),
        now,
      ),
    ).toEqual({ decision: 'allow', targetSessionId: 'c1' });

    // 2. TOCTOU：c1 刚结束回合清除了 owner（或已超 TTL），迟到入队/执行时回落记账到宿主 p1
    expect(
      decideRemoteInputOwner(undefined, 'c1', () => ({ hostSessionId: 'p1' }), now),
    ).toEqual({ decision: 'allow', targetSessionId: 'p1' });

    // 3. c1 已被关闭删除（sessionInfo 返回 undefined）：拒绝桌面控制，防止在已销毁子会话名下建锁
    expect(
      decideRemoteInputOwner(undefined, 'c1', () => undefined, now).decision,
    ).toBe('deny');

    // 3b. 第三方会话 other 持有未过期独占锁：即使 c1 有合法宿主也不得绕过互斥，直接 deny
    expect(
      decideRemoteInputOwner(
        { sessionId: 'other', lastActionAt: now - 1000 },
        'c1',
        () => ({ hostSessionId: 'p1' }),
        now,
      ),
    ).toMatchObject({ decision: 'deny' });

    // 3c. c1 自身占用已超 OWNER_IDLE_TTL_MS 过期：过期锁视为失效，记账回落宿主 p1
    const { OWNER_IDLE_TTL_MS } = await import('./policy');
    expect(
      decideRemoteInputOwner(
        { sessionId: 'c1', lastActionAt: now - OWNER_IDLE_TTL_MS },
        'c1',
        () => ({ hostSessionId: 'p1' }),
        now,
      ),
    ).toEqual({ decision: 'allow', targetSessionId: 'p1' });

    // 4. 端到端 ComputerService.remoteInput 排队期 TOCTOU 复查：c1 releaseOwnerForSession 后，p1 记账接手而非重锁 c1
    const { svc } = harness({ computerUseMode: 'foreground' });
    svc.bindSessionResolver(((id: string) =>
      id === 'c1'
        ? { engine: 'pi', permissionMode: 'yolo', hostSessionId: 'p1' }
        : id === 'p1'
          ? { engine: 'claude', permissionMode: 'yolo' }
          : undefined) as never);
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let callIdx = 0;
    const hostCall = vi.fn(async () => {
      callIdx++;
      if (callIdx === 1) await gate;
      return 'ok';
    });
    (svc as unknown as { host: { call: unknown } }).host.call = hostCall;
    (svc as unknown as { captureWindowSample: unknown }).captureWindowSample = vi.fn(async () => new Uint8Array(64).fill(100));

    try {
      await svc.execute('c1', 'click', { x: 10, y: 10 });
      expect(svc.getState().ownerSessionId).toBe('c1');

      const firstInput = svc.remoteInput('c1', { kind: 'click', x: 12, y: 12 });
      const secondInput = svc.remoteInput('c1', { kind: 'click', x: 20, y: 20 });
      await vi.waitFor(() => expect(hostCall).toHaveBeenCalledTimes(1));

      // 第一条仍卡在执行期时，c1 回合结束释放桌面独占权
      svc.releaseOwnerForSession('c1');
      releaseFirst();
      await Promise.all([firstInput, secondInput]);

      // 第二条排入时发现 c1 已不是当前 owner，应记账在宿主 p1 名下而非重新锁死 c1
      expect(svc.getState().ownerSessionId).toBe('p1');

      // 若子会话 c-deleted 已被删出 sessionInfo 解析器，remoteInput 直接拒绝
      await expect(svc.remoteInput('c-deleted', { kind: 'click', x: 1, y: 1 })).rejects.toThrow(
        /已不存在|no longer exists/,
      );
      expect(svc.getState().ownerSessionId).toBe('p1');
    } finally {
      await svc.stop();
    }
  });
});
