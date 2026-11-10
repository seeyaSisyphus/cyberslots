/**
 * 确定性韧性测试的**新增**注入能力（只放新代码，不改已有 driver）。
 *
 * 现有 kimi 驱动走固定的 `FakeKimiKapHost`，一个 fake server 只能监听一个端口；
 * 断线重连必须让适配器在下一次 `ensure()` 拿到**另一个** server 实例（端口漂移），
 * 否则无法区分“重连成功”与“原连接从未断开”。本文件用 **新的 host 子类**（组合
 * `FakeKapServer`，不碰 `FakeKapServer` 私有字段、不改 `FakeKimiKapHost`）提供这一
 * 能力；适配器、事件源与共享下游管线全部复用生产代码与既有公开驱动件。
 *
 * 边界：只走 `KimiKapAdapter` 公开构造器/`start/prompt/cancel/dispose` 与
 * `FakeKapServer` 的公开 send 接口；不读任何适配器私有字段。
 */
import type { EngineEvent, KimiCatalogModel } from '@shared/types';

import { KimiKapAdapter } from '../../../src/main/engine/kimi/KimiKapAdapter';
import {
  KapServerHost,
  type KapServerInfo,
  type KapServerMeta,
} from '../../../src/main/engine/kimi/KapServerHost';
import type { TranscriptSnapshot } from '../../../src/main/engine/kimi/kapTranscriptTypes';

import {
  createEngineEventSource,
  EngineTestDriver,
  type EngineEventSource,
} from './driver';
import { FakeKapServer } from './kimiDriver';

/** 与 Fake KAP 的 `meta.server_version` 保持一致；低于 2.5.0 会被判 unsupported。 */
export const RESILIENCE_KAP_VERSION = '2.5.0';

/**
 * 可在重连时换到新 fake server 的宿主。
 *
 * `ensure()` 返回当前 server 的连接信息；`fetchServerMeta` 保持同一 server 身份
 * （serverId/startedAt 不变），让适配器把重连判定为**同代**：不清空 transcript
 * 投影、按 `transcript_since` 游标续订 —— 正是要验证的路径。端口变化不参与代次
 * 判据（gen 由 host 自己的进程代次决定），故换端口不会触发 `resetAll`。
 */
export class SwitchableKimiKapHost extends KapServerHost {
  private current: FakeKapServer;
  readonly calls = { ensure: 0, meta: 0, catalog: 0 };

  constructor(server: FakeKapServer) {
    super();
    this.current = server;
  }

  get server(): FakeKapServer {
    return this.current;
  }

  switchTo(server: FakeKapServer): void {
    this.current = server;
  }

  override async ensure(): Promise<KapServerInfo> {
    this.calls.ensure += 1;
    return this.current.info;
  }

  override async fetchServerMeta(_force = false): Promise<KapServerMeta> {
    this.calls.meta += 1;
    return {
      serverVersion: RESILIENCE_KAP_VERSION,
      serverId: 'resilience-kap-server',
      startedAt: '2026-01-01T00:00:00.000Z',
      capabilities: { subscribe_v2: true, transcript: true },
      fetchedAt: Date.now(),
    };
  }

  override async fetchModelCatalog(_force = false): Promise<KimiCatalogModel[]> {
    this.calls.catalog += 1;
    return this.current.catalog;
  }
}

export interface KimiResilienceRig {
  readonly host: SwitchableKimiKapHost;
  readonly adapter: KimiKapAdapter;
  readonly driver: EngineTestDriver;
  readonly eventSource: EngineEventSource;
  readonly sessionId: string;
  readonly cwd: string;
  /** 当前连接中的 fake server（断线重连后会被替换）。 */
  readonly server: FakeKapServer;
  readonly events: readonly EngineEvent[];
  start(): Promise<{ engineSessionId: string }>;
  /** 起第二个 fake server、切 host、断开旧 server；返回新 server。 */
  reconnect(): Promise<FakeKapServer>;
  teardown(): Promise<void>;
}

export interface KimiResilienceRigOptions {
  cwd: string;
  sessionId?: string;
  modelId?: string;
}

/**
 * 与 `startKimiPublicPipeline` 同构，只是 host 可换 server；事件仍交给共享
 * `EngineTestDriver`（真实 foldMessages / ChangeTracker / toRemoteMessages）。
 */
export async function startKimiResilienceRig(
  options: KimiResilienceRigOptions,
): Promise<KimiResilienceRig> {
  const servers: FakeKapServer[] = [];
  let server = await FakeKapServer.start({
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
  });
  servers.push(server);
  const host = new SwitchableKimiKapHost(server);
  const eventSource = createEngineEventSource();
  const modelId = options.modelId ?? 'kimi-fake-1';
  const adapter = new KimiKapAdapter(
    { host, cwd: options.cwd, modelId, turnTimeoutMin: 0 },
    eventSource.emit,
  );
  const driver = new EngineTestDriver({
    adapter,
    engine: 'kimi',
    sessionId: server.sessionId,
    cwd: options.cwd,
    eventSource,
    modelId,
  });
  let tornDown = false;
  const rig: KimiResilienceRig = {
    host,
    adapter,
    driver,
    eventSource,
    sessionId: server.sessionId,
    cwd: options.cwd,
    get server() {
      return server;
    },
    get events() {
      return driver.events;
    },
    start: () => driver.start(),
    async reconnect() {
      const next = await FakeKapServer.start({ sessionId: server.sessionId });
      servers.push(next);
      host.switchTo(next);
      // 旧 server 关闭会 terminate 客户端 WS → 适配器进入指数退避重连；下一个
      // ensure() 从 host 拿到新端口与新实例。
      await server.close();
      server = next;
      return next;
    },
    async teardown() {
      if (tornDown) return;
      tornDown = true;
      try {
        await driver.dispose();
      } finally {
        try {
          await driver.settleChanges();
        } finally {
          for (const instance of servers) await instance.close();
        }
      }
    },
  };
  return rig;
}

/** kimi 的 reset 快照里 items 恒为空（store 只播种 meta/task 等实体）。 */
export function kimiSnapshot(meta: TranscriptSnapshot['meta']): TranscriptSnapshot {
  return {
    items: [],
    tasks: [],
    interactions: [],
    attachments: [],
    todos: [],
    prompts: [],
    meta,
  };
}

/** 活跃回合的 reset 快照 meta：`armColdSkeleton` 只认 activity/phase。 */
export function kimiRunningMeta(turnId: number): TranscriptSnapshot['meta'] {
  return {
    activity: 'turn',
    agent: {
      phase: { kind: 'running', turnId, step: 0, stepId: `t${turnId}.0`, since: 0 },
    },
  };
}
