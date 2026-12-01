/**
 * rpcDeviceHandlers — 推送、用量、语音凭证、设备遥测、远程终端与投屏控制 RPC。
 */
import { type SessionUsageCost, type UsageStatsQuery, type UsageStatsResult, type TurnUsageCostRequest, coerceEngineId } from '@shared/types';
import { inferDeathHypothesis } from '@shared/bootTrace';
import type { RemoteTerminalOpenResult, RemoteTerminalEntry, RemoteTurnUsageCost, RemotePushDeviceView, RemoteVisibilityResult, WebPushConfig, WebPushPayload, RemoteScreencastSubscribeResult, RemoteScreencastSnapshotResult, RemoteScreencastUnlockResult, RemoteToolActivitySnapshot } from '@shared/remote';
import { log, writeMobileLogs, type LogData, type RendererLogEntry } from '../log/logger';
import { L } from '../i18n';
import { RemoteError } from './deviceRegistry';
import { buildTencentAsrWsUrl, generateTencentVoiceId } from '../stt/tencent/TencentAsrAuth';
import { issueVertexClientToken } from '../stt/vertex/VertexAuth';
import { GEMINI_TRANSCRIBE_LIVE_MODEL } from '@shared/stt';
import type { TerminalService } from '../terminal/TerminalService';
import { SCREENCAST_ERR } from './inputUnlock';
import type { ScreencastHub } from './screencastHub';
import { SCOPE, MAX_DEVICE_LOG_ENTRIES, MAX_DEVICE_BOOT_ENTRIES, MAX_DEVICE_NAV_ENTRIES, REMOTE_TERMINAL_PREFIX, remoteTerminalKey, type RpcCtx, requireRemoteSession, requireRemoteSessionOrSidechatAllowArchived, str, termDim, type RpcDeps } from './rpcShared';

export interface RpcDeviceHost {
  readonly deps: RpcDeps;
}

// ------------------------------------------------------- 手机系统通知
export function pushConfig(host: RpcDeviceHost): WebPushConfig {
  return host.deps.webPush.config();
}

export function pushStatus(host: RpcDeviceHost, ctx: RpcCtx): { registered: boolean } {
  return { registered: host.deps.webPush.hasSubscriptionFor(ctx.deviceId) };
}

export function pushList(host: RpcDeviceHost): RemotePushDeviceView[] {
  const devices = new Map(host.deps.registry.list().map((d) => [d.deviceId, d]));
  return host.deps.webPush.list(devices);
}

export function pushRemove(host: RpcDeviceHost, params: Record<string, unknown>): RemotePushDeviceView[] {
  const deviceId = str(params.deviceId, 'deviceId', 64);
  host.deps.webPush.unregister(deviceId);
  return pushList(host);
}

export function pushRegister(host: RpcDeviceHost, params: Record<string, unknown>, ctx: RpcCtx): { ok: true } {
  const p = params ?? {};
  const sub = p.subscription;
  if (!sub || typeof sub !== 'object') throw new RemoteError(-32602, 'invalid_params: subscription');
  return host.deps.webPush.register(ctx.deviceId, sub);
}

export function pushUnregister(host: RpcDeviceHost, ctx: RpcCtx): { ok: true } {
  host.deps.webPush.unregister(ctx.deviceId);
  return { ok: true };
}

export async function pushTest(host: RpcDeviceHost, ctx: RpcCtx): Promise<{ ok: boolean; reason?: 'no_subscription' | 'send_failed' }> {
  const payload: WebPushPayload = {
    title: 'CyberSlots Remote',
    body: L('系统通知已接通，点击回到 CyberSlots。', 'Notifications are connected. Tap to return to CyberSlots.'),
    url: '#home',
    tag: 'cyberslots:test',
  };
  const result = await host.deps.webPush.sendToDevice(ctx.deviceId, payload);
  if (!result) return { ok: false, reason: 'no_subscription' };
  return result.status === 'sent' ? { ok: true } : { ok: false, reason: 'send_failed' };
}

export function usageStats(host: RpcDeviceHost, params: Record<string, unknown>): UsageStatsResult {
  const startTs = Number(params.startTs);
  const endTs = Number(params.endTs);
  if (!Number.isFinite(startTs) || !Number.isFinite(endTs) || startTs > endTs) {
    throw new RemoteError(-32602, 'invalid_params: startTs/endTs');
  }
  const engine = params.engine == null || params.engine === '' ? undefined : coerceEngineId(str(params.engine, 'engine', 64));
  const query: UsageStatsQuery = { startTs, endTs, engine };
  return host.deps.sessions.usageStats(query);
}

export function sessionUsageCost(host: RpcDeviceHost, params: Record<string, unknown>): SessionUsageCost {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  return host.deps.sessions.sessionUsageCost(meta.id);
}

/** session.turnUsageCosts — 手机端回合信息 tip 的单回合预估费用。
 *  **只收 messageId**：用量快照由主进程按权威消息库现读（客户端不可信、
 *  也避免把 byModel 等计费细节投影上线）；费率表恒留在主进程。 */
export function sessionTurnUsageCosts(host: RpcDeviceHost, params: Record<string, unknown>): RemoteTurnUsageCost[] {
  const meta = requireRemoteSessionOrSidechatAllowArchived(host.deps.sessions, params.sessionId);
  const raw = params.messageIds;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  if (raw.length > 500) throw new RemoteError(-32602, 'invalid_params: messageIds');
  const ids = new Set<string>();
  for (const id of raw) {
    if (typeof id !== 'string' || !id) throw new RemoteError(-32602, 'invalid_params: messageIds');
    ids.add(id);
  }
  const all = host.deps.sessions.getMessages(meta.id);
  const requests: TurnUsageCostRequest[] = [];
  for (const m of all) {
    if (m.kind !== 'turn_end' || !ids.has(m.id)) continue;
    requests.push({
      messageId: m.id,
      createdAt: m.createdAt,
      usage: m.usage,
      modelId: m.modelId,
      resolvedModel: m.resolvedModel,
    });
  }
  if (requests.length === 0) return [];
  return host.deps.sessions.turnUsageCosts(meta.id, requests).map((c) => ({
    messageId: c.messageId,
    cost: c.cost,
    currency: c.currency,
  }));
}

// ---------------------------------------------------------- STT 语音识别 RPC
/**
 * stt.getVertexToken — 桌面持 Service Account JSON 签发短期 access_token；
 * 手机拿到后凭 `?access_token=` 直连 Vertex AI Live WebSocket，音频不经过桌面。
 *
 * 真机实测（scripts/probe-vertex-live.mjs，2026-09-25）：Vertex Live 端点接受查询参数
 * 认证（Authorization 头浏览器无法设置，Sec-WebSocket-Protocol 被服务端拒绝），
 * 故这是手机端零中转直连的唯一可行路径。
 *
 * 安全：只回 token 与 project/location，**永不回私钥**；token 不落盘、不复用过期值。
 */
export async function sttGetVertexToken(host: RpcDeviceHost): Promise<{
  accessToken: string;
  expiresInSec: number;
  projectId: string;
  location: string;
  model: string;
}> {
  const creds = host.deps.settings.get().stt?.vertex;
  if (!creds?.projectId || !creds?.clientEmail || !creds?.privateKey) {
    log.warn(SCOPE, 'STT Vertex token 被拒：配置不完整', {
      hasProjectId: !!creds?.projectId,
      hasClientEmail: !!creds?.clientEmail,
      hasPrivateKey: !!creds?.privateKey,
    });
    throw new RemoteError(
      -32603,
      L(
        'stt_vertex_token_failed: 未完整配置 Vertex AI 服务账号（需 projectId / clientEmail / privateKey，可从 GCP 控制台导出的 Service Account JSON 导入）',
        'stt_vertex_token_failed: Vertex AI service account is not fully configured (requires projectId, clientEmail, and privateKey from a GCP Service Account JSON)',
      ),
    );
  }
  try {
    const issued = await issueVertexClientToken(creds);
    log.info(SCOPE, 'STT Vertex access_token 已签发', {
      projectId: issued.projectId,
      location: issued.location,
      clientEmail: creds.clientEmail,
      tokenLength: issued.accessToken.length,
    });
    return { ...issued, model: GEMINI_TRANSCRIBE_LIVE_MODEL };
  } catch (err) {
    log.error(SCOPE, 'STT getVertexToken failed', {}, err);
    throw new RemoteError(-32603, `stt_vertex_token_failed: ${(err as Error).message}`);
  }
}

/** 手机侧观测上报（device.report）：RTT 分布 / ping 超时 / 断开原因。
 *  手机才知道自己的 RTT 曲线与断开原因，桌面只能看到连接消失 —— 这条把两端观测
 *  并到同一个日志文件，让「局域网延迟高/不稳」的归因不再靠反推。
 *  只落日志、不回存、不参与任何业务判定。 */
export function deviceReport(host: RpcDeviceHost, params: Record<string, unknown>, ctx: RpcCtx): { ok: true } {
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const reasons = Array.isArray(params.reasons)
    ? params.reasons.slice(0, 8).map((r) => {
        const o = (r ?? {}) as Record<string, unknown>;
        // cause = 谁先动的手（客户端判死 / relay 通知 host 下线 / 对端断开）；
        // 关闭码只说明「怎么断的」，两者合起来才够定位。
        const cause = typeof o.cause === 'string' && o.cause ? o.cause.slice(0, 24) : 'remote';
        // 该连接存活期间的 RTT 摘要：断线那一刻手机侧窗口会被清空，
        // 这里是「抖动到多少才断的」这条证据的唯一出口。
        const rttMax = num(o.rttMax);
        const rttP50 = num(o.rttP50);
        return {
          code: num(o.code) ?? 0,
          livedMs: num(o.livedMs) ?? 0,
          cause,
          ...(rttMax !== null ? { rttMax, rttP50 } : {}),
        };
      })
    : [];
  log.info(SCOPE, 'device report', {
    conn: ctx.connId,
    deviceName: ctx.deviceName,
    // 样本所属腿（手机端 relayUrl 的 host）：断线会清空 RTT 窗口，所以同一窗口内
    // 样本必然同腿。缺这个字段时日志里 r0/r1 无法区分，会把两条腿的分位混算。
    relayHost: typeof params.relayHost === 'string' ? params.relayHost.slice(0, 80) : '',
    windowMs: num(params.windowMs),
    samples: num(params.samples),
    rttMin: num(params.rttMin),
    rttP50: num(params.rttP50),
    rttP90: num(params.rttP90),
    rttMax: num(params.rttMax),
    over1500: num(params.over1500),
    pingTimeouts: num(params.pingTimeouts),
    disconnects: num(params.disconnects),
    reasons,
  });
  return { ok: true };
}

/** 手机端前后台切换同步（device.setVisibility）：
 *  hidden=true 时暂停该连接的高频流式推送并记录 dirtySessionIds；
 *  hidden=false 时恢复推送并一次性返还后台期间有流式进展的会话 id 与最新游标。 */
export function deviceSetVisibility(
  host: RpcDeviceHost,
  params: Record<string, unknown>,
  ctx: RpcCtx,
): RemoteVisibilityResult {
  const hidden = params.hidden === true;
  host.deps.hub?.setConnHidden(ctx.connId, hidden);
  return host.deps.service.resume.setConnHidden(ctx.connId, hidden);
}

/** 手机端日志回传（device.logs）：运行期 warn/error 批量 + 上次异常启动的面包屑。
 *
 *  为什么要有这条：手机端 PWA 的现场只有它自己知道，而**启动闪退发生在 auth 完成
 *  之前** —— 实时上报根本来不及发出，只能靠本地同步面包屑 + 下次启动补发。
 *  这条把手机端日志并进桌面日志目录（独立 `mobile-*.jsonl` 分片），
 *  让「打开就闪退」不再只能靠反推。
 *
 *  契约与 device.report 一致：只落日志、不回存、不参与任何业务判定。
 *  设备/连接信息由桌面侧权威覆盖（手机自报不可信）。 */
export function deviceLogs(host: RpcDeviceHost, params: Record<string, unknown>, ctx: RpcCtx): { ok: true; n: number; accepted: string[] } {
  // 运行期日志：形状校验后复用桌面落盘通道（自带脱敏与截断）。
  // **先过滤坏帧再截断** —— 反过来的话坏帧会占掉配额、把后面的好帧挤掉
  //（实测：12 条里 1 条坏帧时，先截后滤只得 7 条有效）。
  const rawEntries = Array.isArray(params.entries) ? params.entries : [];
  const entries: RendererLogEntry[] = [];
  for (const r of rawEntries) {
    if (entries.length >= MAX_DEVICE_LOG_ENTRIES) break;
    const o = (r ?? {}) as Record<string, unknown>;
    if (typeof o.msg !== 'string' || typeof o.scope !== 'string') continue;
    const level = o.level;
    if (level !== 'debug' && level !== 'info' && level !== 'warn' && level !== 'error') continue;
    entries.push({
      ts: typeof o.ts === 'number' && Number.isFinite(o.ts) ? o.ts : Date.now(),
      level,
      scope: o.scope.slice(0, 64),
      msg: o.msg.slice(0, 500),
      ...(o.data && typeof o.data === 'object' ? { data: o.data as LogData } : {}),
      ...(o.err && typeof o.err === 'object' ? { err: o.err as RendererLogEntry['err'] } : {}),
    });
  }
  if (entries.length > 0) writeMobileLogs(entries);

  // 启动面包屑：逐条落成独立日志行（便于按 outcome 聚合统计闪退率）。
  // 同 entries：先过滤无结论的坏帧，再受上限约束。
  const rawBoots = Array.isArray(params.boots) ? params.boots : [];
  let boots = 0;
  /** 实际落盘的 bootId（回传给手机端用于精确 ack，见方法尾注释）。 */
  const acceptedBootIds: string[] = [];
  for (const b of rawBoots) {
    if (boots >= MAX_DEVICE_BOOT_ENTRIES) break;
    const o = (b ?? {}) as Record<string, unknown>;
    const outcome = typeof o.outcome === 'string' ? o.outcome.slice(0, 24) : '';
    if (!outcome) continue;
    boots += 1;
    const bootId = typeof o.bootId === 'string' ? o.bootId.slice(0, 64) : '';
    if (bootId) acceptedBootIds.push(bootId);
    const lastMarkAt = typeof o.lastMarkAt === 'number' && Number.isFinite(o.lastMarkAt) ? o.lastMarkAt : null;
    // 用 warn 级：闪退是需要主动关注的事件，不该淹没在 info 里。
    log.warn(SCOPE, 'mobile boot verdict', {
      conn: ctx.connId,
      deviceId: ctx.deviceId,
      deviceName: ctx.deviceName,
      bootId,
      outcome,
      confidence: typeof o.confidence === 'string' ? o.confidence.slice(0, 8) : '',
      lastMark: typeof o.lastMark === 'string' ? o.lastMark.slice(0, 32) : '',
      lastMarkAt,
      // 存活/内存证据：判定「被系统杀」vs「正常卸载后没建连」的关键。
      // heartbeatAt 由独立定时器每 250ms 刷新（lastMarkAt 只在里程碑更新），
      // heapPeakMb 逼近设备上限即可坐实内存压力回收。
      heartbeatAt: typeof o.heartbeatAt === 'number' && Number.isFinite(o.heartbeatAt) ? o.heartbeatAt : null,
      heartbeats: typeof o.heartbeats === 'number' && Number.isFinite(o.heartbeats) ? o.heartbeats : null,
      heapPeakMb: typeof o.heapPeakMb === 'number' && Number.isFinite(o.heapPeakMb) ? o.heapPeakMb : null,
      deviceMemory: typeof o.deviceMemory === 'number' && Number.isFinite(o.deviceMemory) ? o.deviceMemory : null,
      // hbStopped：心跳为何停止。null/缺失 = 从未走过 pagehide ⇒ 进程被直接终止。
      hbStopped: o.hbStopped === 'unload' || o.hbStopped === 'bfcache' ? o.hbStopped : null,
      // 死因假说（诊断辅助，不参与崩溃分类）：把上面几个数字直接收敛成结论，
      // 免去每次人工比对。判据见 @shared/bootTrace 的 inferDeathHypothesis。
      hypothesis: inferDeathHypothesis({
        heartbeatAt: typeof o.heartbeatAt === 'number' ? o.heartbeatAt : undefined,
        heartbeats: typeof o.heartbeats === 'number' ? o.heartbeats : undefined,
        heapPeakMb: typeof o.heapPeakMb === 'number' ? o.heapPeakMb : undefined,
        deviceMemory: typeof o.deviceMemory === 'number' ? o.deviceMemory : undefined,
        lastMarkAt: lastMarkAt ?? undefined,
        lastMark: typeof o.lastMark === 'string' ? o.lastMark : undefined,
        hbStopped: o.hbStopped === 'unload' || o.hbStopped === 'bfcache' ? o.hbStopped : undefined,
      }),
      navType: typeof o.navType === 'string' ? o.navType.slice(0, 16) : '',
      mode: typeof o.mode === 'string' ? o.mode.slice(0, 16) : '',
      buildAt: typeof o.buildAt === 'string' ? o.buildAt.slice(0, 40) : '',
      reachedAuthOk: o.reachedAuthOk === true,
      // 错误摘要只带前 3 条、message 已由手机端截断（这里再兜一层）。
      errors: Array.isArray(o.errors)
        ? o.errors.slice(0, 3).map((e) => {
            const eo = (e ?? {}) as Record<string, unknown>;
            return {
              scope: typeof eo.scope === 'string' ? eo.scope.slice(0, 40) : '',
              name: typeof eo.name === 'string' ? eo.name.slice(0, 40) : '',
              message: typeof eo.message === 'string' ? eo.message.slice(0, 200) : '',
            };
          })
        : [],
    });
  }

  // SW 侧导航取证：每条记「导航时还有几个同源 window client 存活」，
  // 是判定「新页面顶掉旧页面」的唯一直接证据（桌面日志与页面埋点都拿不到）。
  const rawTrail = Array.isArray(params.navTrail) ? params.navTrail : [];
  let navs = 0;
  for (const t of rawTrail) {
    if (navs >= MAX_DEVICE_NAV_ENTRIES) break;
    const o = (t ?? {}) as Record<string, unknown>;
    const at = typeof o.at === 'number' && Number.isFinite(o.at) ? o.at : null;
    if (at === null) continue;
    navs += 1;
    // assetResult = SW 记录的**静态资源（js/css）加载成败**。
    // 真机已收窄到「HTML 到了、bundle 没执行」，这条是判定「资源下载失败」
    // 与「下载成功但执行失败」的唯一依据（页面侧跑不到，只有 SW 能看到）。
    if (o.kind === 'assetResult') {
      log.warn(SCOPE, 'mobile asset result', {
        conn: ctx.connId,
        deviceId: ctx.deviceId,
        at,
        name: typeof o.name === 'string' ? o.name.slice(0, 80) : '',
        failed: o.failed === true,
        ok: o.ok === true,
        status: typeof o.status === 'number' && Number.isFinite(o.status) ? o.status : null,
        ms: typeof o.ms === 'number' && Number.isFinite(o.ms) ? o.ms : null,
        err: typeof o.err === 'string' ? o.err.slice(0, 120) : '',
      });
      continue;
    }
    // navResult = SW 记录的**导航请求成败**（页面侧唯一看不到的一段）。
    // 与普通导航记录分开落成不同 msg，便于直接聚合「多少次导航请求失败」。
    if (o.kind === 'navResult') {
      log.warn(SCOPE, 'mobile nav result', {
        conn: ctx.connId,
        deviceId: ctx.deviceId,
        at,
        failed: o.failed === true,
        status: typeof o.status === 'number' && Number.isFinite(o.status) ? o.status : null,
        ms: typeof o.ms === 'number' && Number.isFinite(o.ms) ? o.ms : null,
        retried: o.retried === true,
        // 失败原因（两次 fetch 各自）—— 区分「HTML 没拿到」与「拿到但后续失败」。
        err1: typeof o.err1 === 'string' ? o.err1.slice(0, 120) : '',
        err2: typeof o.err2 === 'string' ? o.err2.slice(0, 120) : '',
      });
      continue;
    }
    log.info(SCOPE, 'mobile nav trace', {
      conn: ctx.connId,
      deviceId: ctx.deviceId,
      at,
      // >0 = 导航发生时上一个页面仍存活（新页面顶掉旧页面）。
      aliveClients: typeof o.alive === 'number' && Number.isFinite(o.alive) ? o.alive : null,
      url: typeof o.url === 'string' ? o.url.slice(0, 200) : '',
    });
  }

  log.info(SCOPE, 'device logs', {
    conn: ctx.connId,
    deviceName: ctx.deviceName,
    n: entries.length,
    boots,
    navs,
  });
  // 回传**实际接收**的 bootId 列表（审核 M5）：手机端只能按它 ack ——
  // 若只回 `{ok:true}`，手机端会以为整批都被接受并清库，而坏帧/超限被丢弃的
  // 那几条就永久丢失了（「发了但没到」不得被当成已送达）。
  return { ok: true, n: entries.length, accepted: acceptedBootIds };
}

/** stt.getTencentSignedUrl — 桌面只签名（HMAC-SHA1 纯计算，不访问网络）；
 *  手机拿到预签名 URL 后直连腾讯云 ASR WebSocket，音频不经过桌面中转。 */
export function sttGetTencentSignedUrl(host: RpcDeviceHost): unknown {
  const creds = host.deps.settings.get().stt?.tencentAsr;
  if (!creds?.secretId || !creds?.secretKey || !creds.appId?.trim()) {
    log.warn(SCOPE, 'STT 签名被拒：腾讯云配置不完整', {
      hasSecretId: !!creds?.secretId,
      hasSecretKey: !!creds?.secretKey,
      hasAppId: !!creds?.appId?.trim(),
    });
    throw new RemoteError(
      -32603,
      L(
        'stt_tencent_url_failed: 未完整配置腾讯云 ASR SecretId / SecretKey / APPID（均为必填，APPID 在腾讯云控制台「账号信息」页获取）',
        'stt_tencent_url_failed: Tencent Cloud ASR SecretId, SecretKey, and APPID are all required (find APPID under Account Info in the Tencent Cloud Console)',
      ),
    );
  }
  try {
    const voiceId = generateTencentVoiceId();
    const wsUrl = buildTencentAsrWsUrl(creds, voiceId);
    log.info(SCOPE, 'STT 腾讯云预签名 URL 已签发', {
      voiceId,
      secretIdPrefix: creds.secretId.slice(0, 8),
      appId: creds.appId.trim(),
      engineModelType: creds.engineModelType ?? '16k_zh',
    });
    return { wsUrl, voiceId };
  } catch (err) {
    log.error(SCOPE, 'STT getTencentSignedUrl failed', {}, err);
    throw new RemoteError(-32603, `stt_tencent_url_failed: ${(err as Error).message}`);
  }
}

// ---------------------------------------------------------- 远程终端
export function requireTerminal(host: RpcDeviceHost): TerminalService {
  const term = host.deps.terminal;
  if (!term) throw new RemoteError(-32603, 'terminal_unavailable');
  return term;
}

/** terminal.open — 幂等确保会话的远程 PTY 存在（cwd = 会话工作目录），
 *  返回输出回放供手机端 xterm 重建滚动历史。cols/rows 可选：带上即建后即
 *  resize 到手机实际尺寸（缺省保持桌面同款的 80×24 起步）。 */
export function terminalOpen(host: RpcDeviceHost, params: Record<string, unknown>): RemoteTerminalOpenResult {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  const term = requireTerminal(host);
  const key = remoteTerminalKey(meta.id);
  const replay = term.create(key, meta.cwd);
  const cols = termDim(params.cols);
  const rows = termDim(params.rows);
  if (cols && rows) term.resize(key, cols, rows);
  return { replay };
}

/** terminal.input — 手机端键入 → PTY（data 为原始控制序列文本）。 */
export function terminalInput(host: RpcDeviceHost, params: Record<string, unknown>): { ok: true } {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  const data = str(params.data, 'data', 64 * 1024);
  if (data) requireTerminal(host).input(remoteTerminalKey(meta.id), data);
  return { ok: true };
}

export function terminalResize(host: RpcDeviceHost, params: Record<string, unknown>): { ok: true } {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  const cols = termDim(params.cols);
  const rows = termDim(params.rows);
  if (!cols || !rows) throw new RemoteError(-32602, 'invalid_params: cols/rows');
  requireTerminal(host).resize(remoteTerminalKey(meta.id), cols, rows);
  return { ok: true };
}

/** terminal.dispose — 关覆盖层即杀 PTY（同桌面关 tab 语义）；重开走 open 重建。 */
export function terminalDispose(host: RpcDeviceHost, params: Record<string, unknown>): { ok: true } {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  requireTerminal(host).dispose(remoteTerminalKey(meta.id));
  return { ok: true };
}

/** terminal.list — 本会话名下的桌面终端清单（手机端只读查看候选）。 */
export function terminalList(host: RpcDeviceHost, params: Record<string, unknown>): { terminals: RemoteTerminalEntry[] } {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  return { terminals: requireTerminal(host).listByOwner(meta.id) };
}

/** terminal.attach — 附着桌面终端输出流（只读查看；terminal.input 只映射
 *  remote: key，桌面 tab 结构性写不进）。归属未登记（旧版本创建的 tab）或
 *  非本会话的一律按不存在处理 —— 与会话可见性策略同口径，不泄露存在性。 */
export function terminalAttach(host: RpcDeviceHost, params: Record<string, unknown>): RemoteTerminalOpenResult {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  const term = requireTerminal(host);
  const terminalId = str(params.terminalId, 'terminalId', 128);
  if (terminalId.startsWith(REMOTE_TERMINAL_PREFIX) || term.ownerOf(terminalId) !== meta.id) {
    throw new RemoteError(4004, 'terminal not found');
  }
  host.deps.service.attachTerminal(meta.id, terminalId);
  return { replay: term.replayOf(terminalId) ?? '' };
}

/** terminal.detach — 解除附着停止转发（删映射是安全动作，不校验归属）。 */
export function terminalDetach(host: RpcDeviceHost, params: Record<string, unknown>): { ok: true } {
  requireRemoteSession(host.deps.sessions, params.sessionId);
  host.deps.service.detachTerminal(str(params.terminalId, 'terminalId', 128));
  return { ok: true };
}

// ---------------------------------------------------------- 画面观测/接管
export function requireHub(host: RpcDeviceHost): ScreencastHub {
  if (!host.deps.hub) throw new RemoteError(SCREENCAST_ERR.unavailable, 'screencast_unavailable');
  return host.deps.hub;
}

/** screencast.subscribe — 幂等；kind 缺省 auto（跟随最近活动源）。可见性守卫与
 *  会话操作同口径：sidechat/赛马/归档会话不可观测。params.binary=true 声明二进
 *  制帧能力（旧客户端无此字段 → 保持 JSON base64，新旧混跑）。 */
export function screencastSubscribe(host: RpcDeviceHost, params: Record<string, unknown>, ctx: RpcCtx): RemoteScreencastSubscribeResult {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  const kindRaw = params.kind;
  const kind = kindRaw === 'browser' || kindRaw === 'computer' || kindRaw === 'auto' ? kindRaw : 'auto';
  return requireHub(host).subscribe(ctx.connId, ctx.deviceId, meta.id, kind, params.binary === true, params.ack === true);
}

export function screencastUnsubscribe(host: RpcDeviceHost, params: Record<string, unknown>, ctx: RpcCtx): { ok: true } {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  requireHub(host).unsubscribe(ctx.connId, meta.id);
  return { ok: true };
}

/** screencast.snapshot — 手动高质量单帧（下拉刷新兜底）。 */
export function screencastSnapshot(host: RpcDeviceHost, params: Record<string, unknown>): Promise<RemoteScreencastSnapshotResult> {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  return requireHub(host).snapshot(meta.id);
}

export function screencastActivity(host: RpcDeviceHost, params: Record<string, unknown>, ctx?: RpcCtx): RemoteToolActivitySnapshot {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  const hub = requireHub(host);
  ctx?.stampSync?.('toolActivity', meta.id, false);
  return { sessionId: meta.id, activities: hub.toolActivitiesFor(meta.id) };
}

/** screencast.input — 触控注入。闸口全在 hub（总开关/源档位/口令放行/坐标反算）；
 *  text 内容绝不进日志。 */
export function screencastInput(host: RpcDeviceHost, params: Record<string, unknown>, ctx: RpcCtx): Promise<{ ok: true }> {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  return requireHub(host).input(ctx.deviceId, { ...params, sessionId: meta.id });
}

/** screencast.unlockInput — 口令验证放行（设备级、固定有效期窗口）。pin 参数
 *  只在内存短暂存在：不落盘、不进日志、不进审计通道。 */
export function screencastUnlockInput(host: RpcDeviceHost, params: Record<string, unknown>, ctx: RpcCtx): RemoteScreencastUnlockResult {
  const hub = requireHub(host);
  const { expiresAt } = hub.unlock.unlock(ctx.deviceId, params.pin);
  return { ok: true, expiresAt };
}

/** screencast.stat — 手机端渲染滞后反馈与解码确认（自适应降级 + 端到端信用窗口数据源）。 */
export function screencastStat(host: RpcDeviceHost, params: Record<string, unknown>, ctx?: RpcCtx): { ok: true } {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  requireHub(host).stat(meta.id, params.behindMs, {
    connId: ctx?.connId,
    ackFrameId: params.ackFrameId,
  });
  return { ok: true };
}
