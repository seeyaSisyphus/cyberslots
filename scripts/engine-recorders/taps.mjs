/**
 * engine-wire-recorder 传输观测 taps（HTTP fetch / WebSocket / OMP RPC / stdio proc / ACP Stream）与端口收尸。
 */
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

import { EngineWireRecorderError, RecorderErrorCode } from './constants.mjs';

/**
 * 包装全局 fetch：记录请求/响应，响应通过 `clone()` 读取，不消耗适配器原流。
 * 返回恢复函数（幂等；只恢复自己安装的 wrapper）。
 */
export function installFetchTap(recorder, fetchImpl) {
  const previous = globalThis.fetch;
  const original = fetchImpl ?? previous;
  if (typeof original !== 'function') return () => {};
  const tapped = async (input, init) => {
    recorder.recordHttpRequest(input, init);
    let response;
    try {
      response = await original(input, init);
    } catch (err) {
      recorder.errors.push(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
    try {
      const clone = response.clone();
      recorder.track(
        clone
          .text()
          .then((text) => recorder.recordHttpResponse(response, text))
          // 引擎/适配器在收尾时 abort 在途请求是**正常行为**（dispose 语义），
          // 克隆体读失败不能算「录制期读取失败」——否则每个引擎收尾都会假红。
          .catch((err) => {
            if (err instanceof Error && err.name === 'AbortError') return undefined;
            throw err;
          }),
      );
    } catch (err) {
      recorder.errors.push(err instanceof Error ? err : new Error(String(err)));
    }
    return response;
  };
  globalThis.fetch = tapped;
  return () => {
    if (globalThis.fetch === tapped) globalThis.fetch = previous;
  };
}

/**
 * 包装 ws 的公开原型：`send()` 记出站，`emit('message')` 记入站。
 * 与适配器共用同一份 ws 模块实例（bundle 把 `ws` external 化）。
 */
export function installWsTap(WebSocketCtor, recorder) {
  const proto = WebSocketCtor?.prototype;
  if (!proto || typeof proto.send !== 'function' || typeof proto.emit !== 'function') {
    throw new EngineWireRecorderError(RecorderErrorCode.RECORD_FAILED, 'ws 原型缺少 send/emit');
  }
  const originalSend = proto.send;
  const originalEmit = proto.emit;
  const patchedSend = function patchedSend(data, ...rest) {
    try {
      recorder.recordWs('out', data);
    } catch {
      /* recorder 自己已记账，绝不阻断引擎 */
    }
    return originalSend.call(this, data, ...rest);
  };
  const patchedEmit = function patchedEmit(event, ...args) {
    if (event === 'message') {
      try {
        recorder.recordWs('in', args[0]);
      } catch {
        /* 同上 */
      }
    }
    return originalEmit.call(this, event, ...args);
  };
  proto.send = patchedSend;
  proto.emit = patchedEmit;
  return () => {
    if (proto.send === patchedSend) proto.send = originalSend;
    if (proto.emit === patchedEmit) proto.emit = originalEmit;
  };
}

/** 审批 select 的选项族（与 `src/main/engine/omp/approvalTitle.ts` 的
 *  `isToolApprovalOptions` 同判据）：选项是协议枚举而非用户正文，录制时必须保真，
 *  否则回放拿到的全是 `<text:length=N>`，审批卡会被误判成提问卡。
 *  **判据只认帧类型/方法/选项枚举，不看 title 文案**（BP-ENG-013：按内容嗅探决定
 *  脱敏会把审批录成提问；title 里的命令仍按正文占位）。 */
function isOmpApprovalSelectFrame(frame) {
  if (typeof frame !== 'object' || frame === null) return false;
  if (frame.type !== 'extension_ui_request' || frame.method !== 'select') return false;
  if (!Array.isArray(frame.options)) return false;
  let hasApprove = false;
  let hasDeny = false;
  for (const option of frame.options) {
    if (typeof option !== 'string' || option.trim().length === 0) return false;
    if (option === 'Approve') {
      hasApprove = true;
      continue;
    }
    if (option === 'Deny') {
      hasDeny = true;
      continue;
    }
    const variant = option.startsWith('Approve ') ? option.slice('Approve '.length) : '';
    // 变体只保留短枚举短语（真机：`bash for this session`）；含路径/URL/键值分隔符
    // 或超长的值一律不保真，仍按正文占位（不让脱敏例外变成泄密通道）。
    if (variant.trim().length === 0 || variant.length > 64 || /[/\\=@:]/.test(variant)) return false;
  }
  return hasApprove && hasDeny;
}

/** 包装真实 OmpTransport：出站 request/send + 入站 onFrame 全部记录。 */
export function createRecordingOmpTransport(OmpTransportCtor, options, recorder) {
  const real = new OmpTransportCtor({
    ...options,
    onFrame: (frame) => {
      recorder.record('rpc', 'in', frame, isOmpApprovalSelectFrame(frame) ? { preserveOptions: true } : undefined);
      options.onFrame(frame);
    },
  });
  const originalRequest = real.request.bind(real);
  real.request = (command, requestOptions) => {
    // 出站由下面包装过的 send 统一记录（真实 OmpTransport.request 内部必走 send），
    // 这里只补记「按 id 兑现、不会进 onFrame 的 response」。
    const pending = originalRequest(command, requestOptions);
    // 纳入 drain：dispose 后迟到的 response 也必须在落盘前记完。
    recorder.track(
      pending.then(
        (frame) => recorder.record('rpc', 'in', frame),
        () => {
          /* 失败/销毁不写伪响应；错误面由适配器事件承载 */
        },
      ),
    );
    return pending;
  };
  const originalSend = real.send.bind(real);
  real.send = (frame) => {
    recorder.record('rpc', 'out', frame);
    return originalSend(frame);
  };
  return real;
}

// ------------------------------------------------------------ stdio proc tee

/** 走 createProcess(stdin/stdout tee) 的引擎；antigravity 用 ACP Stream tap，不在此列。 */
const PROC_TEE_ENGINES = new Set(['claude', 'codex']);

/**
 * NDJSON 行帧切分：StringDecoder 处理「一个多字节字符被拆到两个 chunk」的情况
 * （直接 Buffer#toString 会把中文/emoji 拼成替换字符，帧就解析不出来了）。
 * 只切行、不改内容；残行在 `flush()` 时作为最后一行处理。
 */
function createProcLineTap(onLine) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const emit = (line) => {
    const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (normalized.trim().length === 0) return;
    onLine(normalized);
  };
  return {
    push(chunk) {
      if (typeof chunk === 'string') buffer += chunk;
      else buffer += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        emit(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
      }
    },
    flush() {
      buffer += decoder.end();
      if (buffer.length > 0) emit(buffer);
      buffer = '';
    },
  };
}

/** 记一条 proc 帧：合法 JSON 走完整脱敏；非 JSON 行只留长度（不落原文）。 */
function recordProcLine(recorder, direction, line) {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    recorder.record('proc', direction, { type: '__non_json__', length: line.length });
    return;
  }
  recorder.record('proc', direction, frame);
}

/**
 * claude / codex 的 createProcess 接缝实现：真实 spawn 后返回**同形包装**，
 * 而不是伪造整个 ChildProcess ——
 *   · stdout：PassThrough 承接全部字节（消费者拿到真实流），同一份 chunk 先喂行帧
 *     切分器再写 PassThrough；真实 stdout 的 end/close 透传（end → PassThrough.end）；
 *   · stdin：复用原始 child.stdin，只把 write 包一层（按 \n 切行记 direction=out 帧，
 *     原样转发并返回原 write 的布尔值 = 保留背压语义）；
 *   · pid/exitCode/killed/kill/on/once/off/removeListener/ref/unref 显式委托真 child
 *     （适配器的 killEngineTree / awaitEngineTreeExit 依赖这些面）。
 *
 * 方向约定与 omp 一致：适配器→引擎（写 stdin）= out；引擎→适配器（读 stdout）= in。
 */
export function createRecordingProcess(spawnImpl, recorder, options, engine) {
  if (!PROC_TEE_ENGINES.has(engine)) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.BAD_ARGS,
      `createRecordingProcess 只支持 ${[...PROC_TEE_ENGINES].join(' / ')}，收到：${engine}`,
    );
  }
  const real = spawnImpl(options.command, options.args, {
    cwd: options.cwd,
    env: options.env,
    shell: options.shell === true,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const stdout = new PassThrough();
  const inbound = createProcLineTap((line) => recordProcLine(recorder, 'in', line));
  let pausedForBackpressure = false;
  real.stdout.on('data', (chunk) => {
    inbound.push(chunk);
    // 消费者（适配器）在 dispose 后可能已销毁流：不再转发，但录制的帧仍保留。
    if (stdout.destroyed || stdout.writableEnded) return;
    try {
      if (!stdout.write(chunk) && !pausedForBackpressure) {
        pausedForBackpressure = true;
        // 消费者暂时没读完：暂停真实 stdout，恢复时再 resume（不吞字节）。
        real.stdout.pause();
      }
    } catch {
      /* 同上：流已不可写时静默停止转发 */
    }
  });
  stdout.on('drain', () => {
    if (!pausedForBackpressure) return;
    pausedForBackpressure = false;
    real.stdout.resume();
  });
  const finishInbound = () => {
    inbound.flush();
    if (!stdout.writableEnded) stdout.end();
  };
  real.stdout.on('end', finishInbound);
  real.stdout.on('close', finishInbound);

  const stdin = real.stdin;
  const outbound = createProcLineTap((line) => recordProcLine(recorder, 'out', line));
  const originalWrite = stdin.write.bind(stdin);
  stdin.write = (chunk, encoding, callback) => {
    if (typeof chunk === 'string') outbound.push(chunk);
    else if (chunk !== undefined && chunk !== null) outbound.push(chunk);
    return originalWrite(chunk, encoding, callback);
  };

  const wrapper = {
    stdin,
    stdout,
    stderr: real.stderr,
    get pid() {
      return real.pid;
    },
    get exitCode() {
      return real.exitCode;
    },
    get killed() {
      return real.killed;
    },
    kill(signal) {
      return real.kill(signal);
    },
    on(event, listener) {
      real.on(event, listener);
      return wrapper;
    },
    once(event, listener) {
      real.once(event, listener);
      return wrapper;
    },
    off(event, listener) {
      real.off(event, listener);
      return wrapper;
    },
    removeListener(event, listener) {
      real.removeListener(event, listener);
      return wrapper;
    },
    ref() {
      real.ref();
      return wrapper;
    },
    unref() {
      real.unref();
      return wrapper;
    },
  };
  return wrapper;
}

/**
 * antigravity（`createAntigravityAcpProcess` 的 Stream 层 tap）：把原始 NDJSON 分片
 * 按行切分后双向记录；返回的 `flush()` 由 runEngine 在 dispose 后调用。
 */
export function createAntigravityProcTap(recorder) {
  const outbound = createProcLineTap((line) => recordProcLine(recorder, 'out', line));
  const inbound = createProcLineTap((line) => recordProcLine(recorder, 'in', line));
  const toBuffer = (chunk) => (typeof chunk === 'string' ? chunk : Buffer.from(chunk));
  return {
    tap: {
      onWrite: (chunk) => outbound.push(toBuffer(chunk)),
      onRead: (chunk) => inbound.push(toBuffer(chunk)),
    },
    flush() {
      outbound.flush();
      inbound.flush();
    },
  };
}

/** 录制中已知的引擎服务端口：静默看门狗强制退出前要按端口清理，避免留孤儿。 */
export const ACTIVE_ENGINE_PORTS = new Set();

/** 端口监听者清理（opencode serve 会 double-fork：host.stop() 的树杀不到 daemon，
 *  录制结束按端口兜底收尸，避免测试机堆一串常驻 serve）。返回被杀的 pid 数。 */
export function killPortListeners(port) {
  if (!port) return 0;
  if (process.platform !== 'darwin' && process.platform !== 'linux') return 0;
  try {
    // 必须限定 `-sTCP:LISTEN`：不加时 lsof 会把「连着这个端口的客户端」也列出来，
    // 而录制器自己就是那个客户端 —— 之前自杀了（exit 143，耗时恰好等于录制结束时刻）。
    const found = spawnSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], {
      encoding: 'utf8',
      timeout: 5000,
    });
    const pids = (found.stdout ?? '')
      .split('\n')
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
    }
    return pids.length;
  } catch {
    return 0;
  }
}
