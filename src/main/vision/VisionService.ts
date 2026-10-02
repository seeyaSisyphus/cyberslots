/**
 * VisionService — 视觉 MCP（Vision Bridge）主进程服务。
 *
 * 职责：
 *  1. 图片转写核心：读图（白名单格式）→ 超预算等比压缩 → 调用户配置的
 *     视觉模型（OpenAI 兼容 chat/completions）→ 返回文字描述。
 *  2. 自动转写：SessionManager.prompt/steer 在把附件发给引擎前，经
 *     visionBridge 对「引擎 + 模型命中用户配置」的会话逐张转写。
 *  3. 引擎侧 MCP server：cyberslots-vision（stdio 转发脚本 → 主进程 loopback
 *     HTTP），让模型在会话中也能主动 view_image 看图；密钥只存主进程。
 *
 * 端点与模型名完全来自用户设置（vision.baseUrl / vision.model），不写死
 * 任何厂商；任一缺失时转写显式报错提示配置。
 *
 * 设计约束：
 *  - 密钥不进 settings.json 以外的任何落盘（settings.vision.apiKey 为用户
 *    显式配置；留空回退环境变量 MINIMAX_API_KEY）；不进入引擎子进程 env。
 *  - 日志只记摘要（文件名/耗时/成功否），图片字节与描述正文绝不落盘。
 */

import { app, nativeImage, screen } from 'electron';
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';

import { sleep } from '../util/async';
import { writeJsonAtomicSync } from '../util/atomicFile';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { EngineId, VisionSettings } from '@shared/types';
import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';
import { normalizeVisionBaseUrl } from '@shared/vision';
import type { SettingsStore } from '../config/settings';
import { readInlineImage } from '../engine/attachments';
import type { DescribeImageOptions } from '../engine/visionBridge';
import { codexMcpOverrideArgs } from '../extension/mcpProjection';
import { log } from '../log/logger';
import { dominantColor, neighborhoodAverage, palette, pixelAt, rgbToHex } from './color';
import { blockGrid, blockPromptPrefix, parseRegion, regionToPixels, type ImageRegion } from './geometry';
import { Limiter } from './limiter';
import {
  alignment,
  bboxToPixels,
  compressedSize,
  distance,
  imageToScreenScale,
  mapCenterToScreen,
  mapCompressedToOriginal,
  parseBboxJson,
  sizeOf,
} from './measure';
import { MCP_SERVER_NAME, MCP_SERVER_SCRIPT } from './mcpServerScript';
import { extractStreamUsage, readChatCompletionStream } from './stream';
import type { CompletionUsage, DirectUsageRecorder } from '../usage/directUsage';

/** 测试连接用内置 1x1 PNG（透明像素）：不依赖用户文件，验证端点/key/模型。 */
const TEST_IMAGE_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/** 分块目标：每块最长边 ≤ 该值（模拟视觉塔按 patch 感知，块内文字/UI 更清晰）。
 *  整图压缩到 maxSide 后若仍需分块才切。 */
const BLOCK_MAX_SIDE = 1024;

/** region 放大目标：裁剪出的局部若小于该最长边，等比放大后转述（提高小字可读性）。 */
const REGION_UPSCALE_SIDE = 1024;

/** 工具清单：view_image —— 读一张图片（路径或 dataURL）转写为文字描述。
 *  支持分块（大图自动逐片转述）与 region（局部放大追问）。 */
const VISION_TOOLS = [
  {
    name: 'view_image',
    description:
      '读取并描述一张图片。默认转述整张图（大图会自动分块逐片转述后汇总）；' +
      '可传 region 相对坐标只转述图中指定局部，用于放大追问看不清的区域。' +
      'path 传绝对路径，或 dataUrl 传 data:image/...;base64,...。' +
      '图片会交给配置的视觉模型转写为文字描述，返回给纯文本模型理解图片内容。' +
      '适合查看工作区图片、截图、UI 图、流程图、错误弹窗等；描述保留关键文字与布局细节。' +
      '注意：每次调用是一次网络转写，单张 1–5 秒；一次描述一张图片，避免无必要地反复调用。' +
      '若上一步描述中标了「看不清 / 不确定」，可对同一图再次调用并只传 region 放大该区域追问。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '图片文件的绝对路径（PNG/JPEG/GIF/WebP）' },
        dataUrl: { type: 'string', description: '图片 data URL（data:image/...;base64,...）' },
        region: {
          type: 'string',
          description:
            '可选：只转述图中局部区域。相对百分比坐标 "x%,y%,w%,h%"（如 "40,20,30,50" = ' +
            '从图左 40%、上 20% 处起，宽 30%、高 50%；% 可省略，越界自动截断）。' +
            '坐标基于本工具看到的那张图（已按设置压缩后）。用于对「看不清 / 不确定」的区域放大追问。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'sample_color',
    description:
      '确定性地读取图片某点/区域颜色（像素级精确，不经视觉模型，零幻觉零 API 消耗）。' +
      '支持像素坐标 x,y、或 point 相对百分比、或 region 相对区域。' +
      '返回该点精确 HEX/RGB、3×3 邻域均值（抗 JPEG 边缘/抗锯齿噪声）、区域主色与调色板（占比）。' +
      '坐标基于原始图片像素。适合回答「这个按钮什么颜色」「背景色是什么」等精确取色问题。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '图片绝对路径（PNG/JPEG/GIF/WebP）' },
        dataUrl: { type: 'string', description: '图片 data URL（data:image/...;base64,...）' },
        x: { type: 'number', description: '像素横坐标（与 y 一起；优先于 point/region）' },
        y: { type: 'number', description: '像素纵坐标' },
        point: { type: 'string', description: '相对百分比 "x,y"（0-100），采样该点颜色' },
        region: { type: 'string', description: '相对百分比 "x,y,w,h"（0-100），采样该区域主色与调色板' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'measure',
    description:
      '识别图中元素并输出结构化 bbox，主进程据此确定性计算坐标/距离/对齐/尺寸/布局。' +
      '视觉模型只负责「元素识别 + 归一化坐标」，精确距离/对齐由主进程计算，不靠自然语言猜。' +
      '视觉模型不给合法 bbox 时自动降级为纯描述，绝不报错阻塞。' +
      'bbox 坐标为 0-1000 归一化（OpenAI 惯例）。origin=screen 时（图片为整屏截图）额外输出桌面屏幕坐标，供 computer click 联动。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '图片绝对路径（PNG/JPEG/GIF/WebP）' },
        dataUrl: { type: 'string', description: '图片 data URL（data:image/...;base64,...）' },
        targets: { type: 'array', items: { type: 'string' }, description: '要测量的元素名（如 ["登录按钮","输入框"]）；不给则自动识别主要元素' },
        region: { type: 'string', description: '只在局部识别（相对百分比 "x,y,w,h"）' },
        origin: { type: 'string', enum: ['image', 'screen'], description: 'screen = 图片为整屏截图时额外输出屏幕坐标（供 computer click）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'compare',
    description:
      '把多张图片放同一次视觉请求里对比差异（哪里不一样/配色是否一致/元素增减/文字变化）。' +
      '一次调用批量对比，避免逐图描述后再靠模型脑补差异。',
    inputSchema: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: '图片绝对路径（至少 2 张，至多 6 张）' },
        dataUrls: { type: 'array', items: { type: 'string' }, description: '图片 data URL 数组' },
        focus: { type: 'string', description: '对比重点，如「配色一致性」「布局差异」「文字差异」' },
      },
      additionalProperties: false,
    },
  },
];

export class VisionService {
  private readonly token = randomBytes(16).toString('hex');
  /** 全局转写并发信号量（跨会话共享；max 跟随设置运行时更新）。 */
  private readonly limiter = new Limiter(2);
  private http: Server | undefined;
  private httpReady: Promise<void> | undefined;
  private httpPort = 0;
  /** 转写结果指纹缓存（path+size+mtimeMs → 描述）：同一文件内容不变时
   *  重复转写（引擎切换/fork/undo 种子、模型切换补注、同图多次引用）直接
   *  命中，不重复消费视觉配额。内容变化（size/mtime 变）即失效；失败不缓存。
   *  上限 + TTL 防无限增长；只缓存整图（region 局部转述不缓存）。 */
  private readonly transcribeCache = new Map<string, { text: string; at: number }>();
  private static readonly TRANSCRIBE_CACHE_TTL_MS = 30 * 60_000;
  private static readonly TRANSCRIBE_CACHE_MAX = 256;

  constructor(private readonly settings: SettingsStore, private readonly directUsage: DirectUsageRecorder) {}

  /** 会话 cwd 解析器（main 接线时由 SessionManager 注入）：MCP 工具收到的
   *  相对路径按该会话工作目录解析 —— 引擎子进程的 cwd 就是会话 cwd，模型
   *  很自然会传相对路径；主进程自身的 cwd 与会话 cwd 无关（打包后尤其是），
   *  直接 readFileSync 相对路径必然读不到（omp 会话实测踩坑）。 */
  private sessionCwd: ((sessionId: string) => string | undefined) | undefined;

  setSessionCwdResolver(fn: (sessionId: string) => string | undefined): void {
    this.sessionCwd = fn;
  }

  /** 模型给的路径常见毛边统一归一：去首尾引号、file:// URI 还原、
   *  相对路径按会话 cwd 解析（无 resolver / 无会话时退回原样）。 */
  private normalizeImagePath(raw: string, sessionId?: string): string {
    let p = raw.trim().replace(/^["']+|["']+$/g, '');
    if (/^file:\/\//i.test(p)) {
      try {
        p = fileURLToPath(p);
      } catch {
        /* 非法 URI 原样放行，由读图报错反馈 */
      }
    }
    if (p && !isAbsolute(p)) {
      const cwd = sessionId ? this.sessionCwd?.(sessionId) : undefined;
      if (cwd) p = join(cwd, p);
    }
    return p;
  }

  // ------------------------------------------------------------ 转写核心

  /** 转写一张图片文件（白名单格式；非白名单/读失败抛错）。opts.region 只转述局部；
   *  opts.prompt 覆盖默认转写指令（问题感知转写）。 */
  async describeImagePath(path: string, opts?: DescribeImageOptions): Promise<string> {
    const img = readInlineImage(path);
    if (!img) {
      throw new Error(
        `图片读取失败（${shortName(path)}）：文件不存在、格式不支持（仅 PNG/JPEG/GIF/WebP）或不可读；` +
          '请传图片文件绝对路径（相对路径按会话工作目录解析）；网页图片请先下载或用浏览器工具查看',
      );
    }
    // 整图转写走指纹缓存（region 局部转述不缓存；有改写 prompt 也不缓存 ——
    // 不同问题需不同描述，缓存 key 不含 prompt）。
    if (!opts?.region && !opts?.prompt) {
      let key: string | undefined;
      try {
        const st = statSync(path);
        key = `${path}|${st.size}|${st.mtimeMs}`;
      } catch {
        key = undefined; // 读文件已成功，stat 极端失败 → 不缓存兜底
      }
      if (key) {
        const hit = this.transcribeCache.get(key);
        if (hit && Date.now() - hit.at < VisionService.TRANSCRIBE_CACHE_TTL_MS) return hit.text;
        const text = await this.describeImage(img.mediaType, img.data, shortName(path), opts);
        this.transcribeCache.set(key, { text, at: Date.now() });
        this.pruneTranscribeCache();
        return text;
      }
    }
    return this.describeImage(img.mediaType, img.data, shortName(path), opts);
  }

  /** 缓存超上限时淘汰最旧条目（Map 插入序 = 时间序）。 */
  private pruneTranscribeCache(): void {
    if (this.transcribeCache.size <= VisionService.TRANSCRIBE_CACHE_MAX) return;
    const now = Date.now();
    for (const [key, v] of this.transcribeCache) {
      if (now - v.at >= VisionService.TRANSCRIBE_CACHE_TTL_MS) this.transcribeCache.delete(key);
    }
    while (this.transcribeCache.size > VisionService.TRANSCRIBE_CACHE_MAX) {
      const oldest = this.transcribeCache.keys().next().value;
      if (oldest === undefined) break;
      this.transcribeCache.delete(oldest);
    }
  }

  /** 转写一个图片 data URL。opts 同 describeImagePath。 */
  async describeImageDataUrl(dataUrl: string, opts?: DescribeImageOptions): Promise<string> {
    const m = /^data:([a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!m) throw new Error('dataUrl 格式无效');
    return this.describeImage(m[1]!, m[2]!, 'dataURL', opts);
  }

  /** 设置页「测试连接」：用内置 1x1 图片真实走一遍端点/key/模型，
   *  返回成功耗时或失败原因（不落盘图片内容，日志只记结果摘要）。 */
  async testConnection(): Promise<{ ok: boolean; ms?: number; error?: string }> {
    const t0 = Date.now();
    try {
      await this.describeImageDataUrl(TEST_IMAGE_DATA_URL);
      return { ok: true, ms: Date.now() - t0 };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log.warn('vision', 'vision test connection failed', { ms: Date.now() - t0 });
      return { ok: false, ms: Date.now() - t0, error };
    }
  }

  private async describeImage(
    mediaType: string,
    data: string,
    label: string,
    opts?: DescribeImageOptions,
  ): Promise<string> {
    const { base, key, cfg } = this.visionEndpoint();
    const region = opts?.region;
    const effectivePrompt = opts?.prompt ?? cfg.prompt;
    // 分块/region 的坐标一律基于「实际发送给视觉模型的图」（压缩后），所见即所得。
    const { data: payload, mediaType: outMime } = this.maybeCompress(mediaType, data, cfg.maxSide);
    // 全局并发信号量：同一时刻最多 maxConcurrent 个转写请求在途（多会话共享）——
    // 每个网络请求各占一个槽，分块并发与单张重试共用同一上限。
    this.limiter.max = cfg.maxConcurrent;
    const img = nativeImage.createFromBuffer(Buffer.from(payload, 'base64'));
    const size = img.getSize();

    const t0 = Date.now();
    // region：只转述指定局部（裁剪 + 小区域放大），单次请求。
    if (region) {
      if (img.isEmpty()) {
        throw new Error('图片无法解码（原生图像为空），无法按 region 裁剪转述');
      }
      const rect = regionToPixels(region, size.width, size.height);
      if (rect.width < 1 || rect.height < 1) {
        throw new Error(`region 裁剪区域无效或无内容（x=${region.x}% y=${region.y}% w=${region.w}% h=${region.h}%）`);
      }
      const block = upscaleTo(img.crop(rect), REGION_UPSCALE_SIDE);
      const prefix =
        `（这是原图中位于 x=${region.x}%~${Math.min(100, region.x + region.w)}%、` +
        `y=${region.y}%~${Math.min(100, region.y + region.h)}% 区域的局部转述。只描述本区域内容，坐标/布局相对于本区域自身。）\n`;
      const out = await this.transcribeOnce(base, key, cfg, 'image/png', block.toPNG().toString('base64'), prefix + effectivePrompt, `${label}#region`, opts?.onDelta, opts?.signal);
      log.info('vision', 'image region transcribed', { label, region: `${region.x},${region.y},${region.w},${region.h}`, ms: Date.now() - t0 });
      return out;
    }

    // 分块 map-reduce：模拟视觉塔按 patch 感知 —— 大图先等比切块、逐块独立转述（定位标注），再顺序汇总。
    const grid = blockGrid(size.width, size.height, BLOCK_MAX_SIDE);
    if (!grid) {
      return this.transcribeOnce(base, key, cfg, outMime, payload, effectivePrompt, label, opts?.onDelta, opts?.signal);
    }
    const { cols, rows } = grid;
    const bw = size.width / cols;
    const bh = size.height / rows;
    const blocks: Array<{ text: string; rect: { x: number; y: number; width: number; height: number } }> = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        const x = Math.round(c * bw);
        const y = Math.round(r * bh);
        blocks.push({
          text: blockPromptPrefix(i, cols, rows) + effectivePrompt,
          rect: {
            x,
            y,
            width: Math.max(1, Math.min(Math.round(bw), size.width - x)),
            height: Math.max(1, Math.min(Math.round(bh), size.height - y)),
          },
        });
      }
    }
    // 分块并发转述：单块失败不拖垮整图（降级标注缺失块）；全部失败才整图抛错，
    // 令上游 visionBridge 的 note/block 失败策略照常生效。
    // 流式预览：各块快照按块序拼接上报（块间换行），用户看到的是整图累计文本。
    const blockAcc = blocks.map(() => '');
    const settled = await Promise.allSettled(
      blocks.map((b, i) =>
        this.transcribeOnce(
          base,
          key,
          cfg,
          'image/png',
          img.crop(b.rect).toPNG().toString('base64'),
          b.text,
          `${label}#${i + 1}/${blocks.length}`,
          opts?.onDelta
            ? (acc) => {
                blockAcc[i] = acc;
                opts.onDelta!(blockAcc.filter(Boolean).join('\n'));
              }
            : undefined,
          opts?.signal,
        ),
      ),
    );
    const failedIdx: number[] = [];
    const descs = settled.map((x, i) => {
      if (x.status === 'fulfilled') return x.value;
      failedIdx.push(i);
      const reason = x.reason instanceof Error ? x.reason.message : String(x.reason);
      return `（本片转写失败：${reason}）`;
    });
    if (failedIdx.length === blocks.length) {
      const detail = failedIdx.map((i) => `块 ${i + 1}：${descs[i]}`).join('；');
      throw new Error(`图片转写失败（全部分块失败）：${detail}`);
    }
    let joined = `【整图共 ${blocks.length} 块，按序汇总】\n${descs.map((d, i) => `块 ${i + 1}：\n${d}`).join('\n\n')}`;
    if (failedIdx.length > 0) {
      joined += `\n【其中 ${failedIdx.length}/${blocks.length} 片转写失败，其余已汇总】`;
      log.warn('vision', 'image transcribed with failed blocks', {
        label,
        blocks: blocks.length,
        failed: failedIdx.length,
        ms: Date.now() - t0,
      });
    } else {
      log.info('vision', 'image transcribed (blocked map-reduce)', { label, blocks: blocks.length, ms: Date.now() - t0 });
    }
    return joined;
  }

  /** 单次 chat/completions 请求内核：OpenAI 兼容 + 重试 1 次 + 全局并发限流。
   *  单图（transcribeOnce）与多图（describeImages）共用。
   *  传了 onDelta 时按 SSE 流式请求（stream:true），逐条增量经 onDelta 上报
   *  「该次 attempt 已累计的完整快照」（重试时新 attempt 从空重新累积，调用方
   *  无需感知）；端点忽略 stream 返回普通 JSON 时自动回退非流式解析。
   *  超时用竞速兜底而非单纯 abort：实测（2026-08-14 三次线上实例）端点假死
   *  （连接建立后永不吐字节 / 流中途静止）时 undici 的 abort 打不断挂起的
   *  fetch/body 读取——不 reject、无日志，直到发送等待上限兜底降级。
   *  Promise.race 保证超时必然 reject + 记 warn + 走重试；abort 仅作资源清理。 */
  private doFetch(
    base: string,
    key: string,
    cfg: VisionSettings,
    body: { model: string; max_tokens: number; temperature: number; messages: unknown[] },
    label: string,
    onDelta?: (accumulated: string) => void,
    signal?: AbortSignal,
  ): Promise<string> {
    const url = `${base}/chat/completions`;
    return this.limiter.run(async () => {
      // 已取消（含排队期间取消）不发起任何网络请求；任务自身的 AbortError
      // 作为终止原因向上传播，调用方按取消收尾而非失败重试。
      if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
      let lastErr: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) await sleep(300);
        if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
        const t0 = Date.now();
        const ctrl = new AbortController();
        const onExternalAbort = (): void => {
          try {
            ctrl.abort(signal?.reason);
          } catch {
            /* abort 清理失败不影响取消语义 */
          }
        };
        if (signal) signal.addEventListener('abort', onExternalAbort, { once: true });
        // 单个计时器覆盖整个 attempt（响应头 + body 读取合计 ≤ timeoutMs）。
        let fireTimeout!: () => void;
        const timeoutP = new Promise<never>((_, reject) => {
          fireTimeout = () => {
            const err = new DOMException('vision fetch timed out', 'TimeoutError');
            try {
              ctrl.abort(err);
            } catch {
              /* abort 清理失败不影响竞速结果 */
            }
            reject(err);
          };
        });
        const timer = setTimeout(fireTimeout, cfg.timeoutMs);
        // race 输家（迟到的 fetch/读流 settle）由 race 已挂的 handler 消费，
        // 不产生 unhandled rejection；timeoutP 同理（每次 race 都挂 handler）。
        const race = <T>(p: Promise<T>): Promise<T> => Promise.race([p, timeoutP]);
        // 外部取消与超时共用一个请求 signal —— 任一先到，fetch/body 读取立即断。
        const requestSignal = signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal;
        try {
          const res = await race(
            fetch(url, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
              body: JSON.stringify(onDelta ? { ...body, stream: true } : body),
              signal: requestSignal,
            }),
          );
          if (!res.ok) {
            void res.text().catch(() => undefined); // 排空连接（不 await，防挂起）
            lastErr = new Error(`视觉模型 HTTP ${res.status}${res.status === 401 ? '（API key 无效）' : ''}`);
            log.warn('vision', 'vision api error', { label, status: res.status, ms: Date.now() - t0 });
            continue;
          }
          const ct = res.headers.get('content-type') ?? '';
          if (onDelta && res.body && ct.includes('text/event-stream')) {
            const { text: streamed, usage } = await race(readChatCompletionStream(res.body, onDelta));
            if (streamed.trim()) {
              this.recordVisionUsage(body.model, usage);
              log.info('vision', 'image transcribed', { label, ms: Date.now() - t0, chars: streamed.trim().length });
              return streamed.trim();
            }
            lastErr = new Error('视觉模型返回空描述');
            continue;
          }
          // 非流式回退（端点不支持/未请求流式）。
          const text = await race(res.text());
          let json: unknown;
          try {
            json = JSON.parse(text);
          } catch {
            lastErr = new Error('视觉模型返回非法 JSON');
            continue;
          }
          const usage = extractStreamUsage(text);
          const choices = json && typeof json === 'object' && 'choices' in json && Array.isArray((json as { choices: unknown }).choices)
            ? (json as { choices: Array<unknown> }).choices
            : [];
          const first = choices[0];
          const msg = first && typeof first === 'object' && 'message' in first ? (first as { message: unknown }).message : undefined;
          const content = msg && typeof msg === 'object' && 'content' in msg ? (msg as { content: unknown }).content : undefined;
          if (typeof content === 'string' && content.trim()) {
            this.recordVisionUsage(body.model, usage);
            log.info('vision', 'image transcribed', { label, ms: Date.now() - t0, chars: content.trim().length });
            return content.trim();
          }
          lastErr = new Error('视觉模型返回空描述');
        } catch (err) {
          lastErr = err;
          // 用户主动取消不按常规失败记 warn/重试 —— 直接抛出，立即收尾。
          if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
          log.warn('vision', 'vision call failed', { label, attempt, ms: Date.now() - t0 });
        } finally {
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onExternalAbort);
        }
      }
      throw new Error(`图片转写失败：${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
    }, signal);
  }

  /** 直连视觉模型调用的用量入账（fire-and-forget，记账失败绝不影响转写链路）。
   *  只在请求成功返回时调用；端点未回 usage 时 token 记 0、次数照记。 */
  private recordVisionUsage(model: string, usage: CompletionUsage | undefined): void {
    this.directUsage.record('vision', model, usage).catch((err: unknown) => {
      log.warn('vision', 'direct usage record failed', { model }, err instanceof Error ? err : undefined);
    });
  }

  /** 单块（或整图）的一次转写请求：构造单图 body 后走 doFetch 内核。
   *  onDelta 透传给 doFetch 启用流式（收该块已累计快照）。 */
  private transcribeOnce(
    base: string,
    key: string,
    cfg: VisionSettings,
    mediaType: string,
    data: string,
    prompt: string,
    label: string,
    onDelta?: (accumulated: string) => void,
    signal?: AbortSignal,
  ): Promise<string> {
    return this.doFetch(base, key, cfg, {
      model: cfg.model,
      max_tokens: Math.max(256, Math.min(8192, Math.round(cfg.maxTokens))),
      temperature: 0.2,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: `data:${mediaType};base64,${data}` } },
          ],
        },
      ],
    }, label, onDelta, signal);
  }

  /** 超预算图片先等比压缩（Electron nativeImage，转 JPEG q80），保证
   *  视觉 API 载荷可控；非图/空图原样放行（让 API 侧报错更直接）。 */
  private maybeCompress(
    mediaType: string,
    data: string,
    maxSide: number,
  ): { data: string; mediaType: string } {
    const img = nativeImage.createFromBuffer(Buffer.from(data, 'base64'));
    if (img.isEmpty()) return { data, mediaType };
    const { width, height } = img.getSize();
    const longest = Math.max(width, height);
    if (!longest || longest <= maxSide) return { data, mediaType };
    const scale = maxSide / longest;
    const resized = img.resize({
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
      quality: 'good',
    });
    return { data: resized.toJPEG(80).toString('base64'), mediaType: 'image/jpeg' };
  }

  // ------------------------------------------------------------ MCP 注册面

  /** ACP（kimi/omp）newSession 的 mcpServers 规格（stdio，每会话携带 sessionId）。 */
  acpMcpServers(sessionId: string): Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }> {
    this.prewarmHttp();
    return [
      {
        name: MCP_SERVER_NAME,
        command: process.execPath,
        args: [this.mcpScriptPath()],
        env: Object.entries(this.mcpEnv(sessionId)).map(([name, value]) => ({ name, value })),
      },
    ];
  }

  /** claude --mcp-config 配置文件路径（按会话物化，sessionId env 随会话不同）。 */
  claudeMcpConfigPath(sessionId: string): string {
    this.prewarmHttp();
    const file = join(this.mcpDir(), `claude-mcp-${sessionId}.json`);
    writeFileSync(
      file,
      JSON.stringify(
        {
          mcpServers: {
            [MCP_SERVER_NAME]: {
              command: process.execPath,
              args: [this.mcpScriptPath()],
              env: this.mcpEnv(sessionId),
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    return file;
  }

  /** codex `-c mcp_servers.*` 配置覆盖参数（值 smol-toml 序列化，见 mcpProjection）。 */
  codexConfigArgs(sessionId: string): string[] {
    this.prewarmHttp();
    return codexMcpOverrideArgs(MCP_SERVER_NAME, {
      command: process.execPath,
      args: [this.mcpScriptPath()],
      env: this.mcpEnv(sessionId),
    });
  }

  /** 未接线的引擎面（opencode / antigravity / kimi-KAP）——降级记录。 */
  logDegraded(engine: EngineId): void {
    log.info('vision', 'engine MCP surface not wired, vision MCP degraded off for this engine', { engine });
  }

  /** 会话回收（SessionManager 会话销毁路径接线调用；幂等）。
   *
   *  只清**本会话物化的** `claude-mcp-<sid>.json`：它是 claude 合并配置的输入源
   *  （见 `SessionManager.claudeMergedMcpConfigPath`），删掉不影响任何在跑进程 ——
   *  传给 claude 的是**合并产物**（`claude-mcp/claude-mcp-<sid>.json`），本文件只被
   *  SessionManager 自己「写完即读」用于合并，且每次 spawn 都会重新物化自愈。
   *  `server.mjs` / `endpoint.json` 是**全局单份**（非会话键控），绝不能在此删。
   *
   *  与 BrowserService/ComputerService 的同名方法同构，补齐「每开一个会话漏一个
   *  文件」的缺口（此前 vision 是三个 MCP 服务里唯一没实现 releaseSession 的）。 */
  async releaseSession(sessionId: string): Promise<void> {
    if (!sessionId) return;
    try {
      rmSync(join(this.mcpDir(), `claude-mcp-${sessionId}.json`), { force: true });
    } catch {
      /* 忽略：文件不存在/被占用都不影响会话销毁本身 */
    }
  }

  private mcpEnv(sessionId: string): Record<string, string> {
    return {
      ELECTRON_RUN_AS_NODE: '1',
      CYBERSLOTS_MCP_MANIFEST: JSON.stringify(
        VISION_TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
      ),
      CYBERSLOTS_MCP_PORTFILE: join(this.mcpDir(), 'endpoint.json'),
      CYBERSLOTS_MCP_TOKEN: this.token,
      CYBERSLOTS_SESSION_ID: sessionId,
    };
  }

  private mcpDir(): string {
    const dir = join(app.getPath('userData'), 'vision-mcp');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private mcpScriptPath(): string {
    const dir = this.mcpDir();
    const target = join(dir, 'server.mjs');
    this.materializeMcpScript();
    return target;
  }

  /** 预热 MCP 出口（app 启动时调用，vision.enabled 开才生效）：只拉 HTTP
   *  监听 + 物化脚本 —— 保证引擎侧 tools/call 时 endpoint.json 已存在。 */
  async warmEndpoint(): Promise<void> {
    if (!this.settings.get().vision.enabled) return;
    this.materializeMcpScript();
    await this.ensureHttp();
    log.info('vision', 'mcp endpoint warmed', { httpPort: this.httpPort });
  }

  /** 物化 MCP server 脚本（内容比对后幂等覆写，版本升级自动刷新）。 */
  private materializeMcpScript(): void {
    const file = join(this.mcpDir(), 'server.mjs');
    let stale = true;
    try {
      stale = readFileSync(file, 'utf8') !== MCP_SERVER_SCRIPT;
    } catch {
      /* 不存在 → 直接写 */
    }
    if (stale) writeFileSync(file, MCP_SERVER_SCRIPT, 'utf8');
  }

  // ------------------------------------------------------------ HTTP 出口

  /** 工具调用 HTTP 出口（lazy 拉起）：脚本转发 tools/call 到这里，统一在主
   *  进程读图/压缩/调视觉模型；endpoint.json 只放端口，token 经 env 注入脚本。 */
  private ensureHttp(): Promise<void> {
    if (this.httpReady) return this.httpReady;
    this.httpReady = new Promise<void>((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.onHttp(req, res).catch((err) => {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        });
      });
      server.once('error', (err) => {
        this.httpReady = undefined;
        reject(err);
      });
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        this.httpPort = typeof address === 'object' && address ? address.port : 0;
        this.http = server;
        writeJsonAtomicSync(join(this.mcpDir(), 'endpoint.json'), { port: this.httpPort });
        log.info('vision', 'vision mcp http exit ready', { port: this.httpPort });
        resolve();
      });
    });
    return this.httpReady;
  }

  /** 注册面创建 MCP spec 时顺带预热 HTTP 出口（失败不阻塞 spec 创建，
   *  引擎首次调用前 warmEndpoint/下次预热会再拉起）。 */
  private prewarmHttp(): void {
    void this.ensureHttp().catch((err) =>
      log.warn('vision', 'vision mcp http prewarm failed', undefined, err),
    );
  }

  private async onHttp(
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
  ): Promise<void> {
    if (req.method !== 'POST' || !req.url?.startsWith('/call')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    const auth = req.headers.authorization ?? '';
    if (auth !== `Bearer ${this.token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    await this.ensureHttp();
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let body: { sessionId?: string; name?: string; args?: Record<string, unknown> };
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof body;
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid json' }));
      return;
    }
    const t0 = Date.now();
    // 参数容错：个别引擎的 MCP 客户端会把 arguments 双重编码成 JSON 字符串
    // 传来（对象形态才是 MCP 标准）—— 能解则解，解不开照旧走参数校验报错。
    let args: Record<string, unknown> = body.args ?? {};
    if (typeof (args as unknown) === 'string') {
      try {
        const parsed: unknown = JSON.parse(args as unknown as string);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
      } catch {
        /* 保持原值，dispatchTool 的参数错误会如实反馈给模型 */
      }
    }
    try {
      const text = await this.dispatchTool(body.name ?? '', args, body.sessionId);
      log.info('vision', 'mcp tool call', { sessionId: body.sessionId, tool: body.name, ms: Date.now() - t0 });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text }] }));
    } catch (err) {
      // 失败原因必须入日志（摘要级）：历史上只记 tool/ms 不记原因，
      // 「view_image 总失败」无从排查。
      log.warn('vision', 'mcp tool call failed', {
        sessionId: body.sessionId,
        tool: body.name,
        ms: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true }));
    }
  }

  /** 校验并返回视觉端点配置（baseUrl/model/key 缺失时抛友好错误）。 */
  private visionEndpoint(): { base: string; key: string; cfg: VisionSettings } {
    const cfg = this.settings.get().vision;
    const base = normalizeVisionBaseUrl(cfg.baseUrl);
    if (!base) throw new Error('视觉模型 Base URL 未配置（设置页「视觉 MCP」填写）');
    if (!cfg.model.trim()) throw new Error('视觉模型名未配置（设置页「视觉 MCP」填写）');
    const key = (cfg.apiKey || process.env.VISION_API_KEY || process.env.MINIMAX_API_KEY || '').trim();
    if (!key) throw new Error('视觉模型 API key 未配置（设置页「视觉 MCP」填写，或设置环境变量 VISION_API_KEY）');
    return { base, key, cfg };
  }

  /** 统一解析 path / dataUrl 二选一 → 原始图（不经压缩，供 sample_color 读原始
   *  像素；measure/compare 在此基础上再 maybeCompress）。 */
  private resolveImage(args: Record<string, unknown>, sessionId?: string): {
    mediaType: string;
    data: string;
    img: Electron.NativeImage;
    width: number;
    height: number;
    label: string;
  } {
    const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : undefined;
    const dataUrl = typeof args.dataUrl === 'string' && args.dataUrl.trim() ? args.dataUrl.trim() : undefined;
    if (!rawPath && !dataUrl) throw new Error('需要 path 或 dataUrl 参数');
    let mediaType: string;
    let data: string;
    let label: string;
    if (rawPath) {
      const path = this.normalizeImagePath(rawPath, sessionId);
      const inline = readInlineImage(path);
      if (!inline) {
        throw new Error(
          `图片读取失败（${shortName(path)}）：文件不存在、格式不支持（仅 PNG/JPEG/GIF/WebP）或不可读；` +
            '请传图片文件绝对路径（相对路径按会话工作目录解析）；网页图片请先下载或用浏览器工具查看',
        );
      }
      mediaType = inline.mediaType;
      data = inline.data;
      label = shortName(path);
    } else {
      const m = /^data:([a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl!);
      if (!m) throw new Error('dataUrl 格式无效');
      mediaType = m[1]!;
      data = m[2]!;
      label = 'dataURL';
    }
    const img = nativeImage.createFromBuffer(Buffer.from(data, 'base64'));
    if (img.isEmpty()) throw new Error('图片无法解码（原生图像为空）');
    const { width, height } = img.getSize();
    return { mediaType, data, img, width, height, label };
  }

  /** sample_color：确定性颜色采样（读原始字节，不经压缩/视觉模型，零 API 消耗）。 */
  private sampleColor(args: Record<string, unknown>, sessionId?: string): string {
    const { img, width, height, label } = this.resolveImage(args, sessionId);
    const bmp = img.toBitmap();
    const channels = width > 0 && height > 0 ? Math.floor(bmp.length / (width * height)) : 0;
    if (channels < 3) throw new Error('图片通道数不足（无法读取 RGB）');

    // 采样点：x,y 像素坐标（优先）> point 百分比 > region 中心；否则整图无单点。
    let sampleX: number | undefined;
    let sampleY: number | undefined;
    let regionRect: { x: number; y: number; width: number; height: number } | undefined;

    const xNum = typeof args.x === 'number' && Number.isFinite(args.x) ? args.x : undefined;
    const yNum = typeof args.y === 'number' && Number.isFinite(args.y) ? args.y : undefined;
    if (xNum !== undefined && yNum !== undefined) {
      sampleX = Math.max(0, Math.min(width - 1, Math.round(xNum)));
      sampleY = Math.max(0, Math.min(height - 1, Math.round(yNum)));
    } else {
      const rawPoint = typeof args.point === 'string' && args.point.trim() ? args.point.trim() : undefined;
      const rawRegion = typeof args.region === 'string' && args.region.trim() ? args.region.trim() : undefined;
      if (rawPoint) {
        const pt = parsePoint(rawPoint);
        if (!pt) throw new Error('point 格式无效：请用相对百分比 "x,y"（如 "50,50"，0–100 之间）');
        sampleX = Math.max(0, Math.min(width - 1, Math.round((pt.x / 100) * width)));
        sampleY = Math.max(0, Math.min(height - 1, Math.round((pt.y / 100) * height)));
      } else if (rawRegion) {
        const reg = parseRegion(rawRegion);
        if (!reg) throw new Error('region 格式无效：请用相对百分比 "x,y,w,h"（0–100 之间）');
        regionRect = regionToPixels(reg, width, height);
        sampleX = regionRect.x + Math.floor(regionRect.width / 2);
        sampleY = regionRect.y + Math.floor(regionRect.height / 2);
      }
    }

    const lines: string[] = [`【颜色采样】${label}`, `- 尺寸：${width}×${height}px`];
    // 单点采样（有坐标时）。
    if (sampleX !== undefined && sampleY !== undefined) {
      const px = pixelAt(bmp, width, height, channels, sampleX, sampleY);
      if (px) {
        lines.push(
          `- 采样点 (${sampleX},${sampleY})：精确 ${rgbToHex(px)}（rgb ${Math.round(px.r)}, ${Math.round(px.g)}, ${Math.round(px.b)}）`,
        );
        const avg = neighborhoodAverage(bmp, width, height, channels, sampleX, sampleY);
        if (avg) lines.push(`- 3×3 邻域均值：${rgbToHex(avg)}`);
      }
    }
    // 区域/整图主色 + 调色板（有 region 或没有任何坐标时）。
    if (regionRect || sampleX === undefined) {
      const dom = dominantColor(bmp, width, height, channels, regionRect);
      if (dom) {
        lines.push(`- 主色：${dom.hex}（占比 ${(dom.ratio * 100).toFixed(1)}%）`);
        const pal = palette(bmp, width, height, channels, regionRect, 6, 0.01);
        if (pal.length) {
          lines.push(`- 调色板（前 ${pal.length}）：`);
          for (const c of pal) lines.push(`  - ${c.hex}（${(c.ratio * 100).toFixed(1)}%）`);
        }
      }
    }
    return lines.join('\n');
  }

  /** measure：视觉模型输出 bbox JSON → 主进程确定性计算坐标/距离/对齐/尺寸。 */
  private async measure(args: Record<string, unknown>, sessionId?: string): Promise<string> {
    const { mediaType, data, img, width: origW, height: origH, label } = this.resolveImage(args, sessionId);
    void img; // 已解码校验；压缩走 maybeCompress
    const { base, key, cfg } = this.visionEndpoint();
    const { data: payload, mediaType: outMime } = this.maybeCompress(mediaType, data, cfg.maxSide);
    const { w: compW, h: compH } = compressedSize(origW, origH, cfg.maxSide);

    const targets = Array.isArray(args.targets)
      ? (args.targets as unknown[]).filter((t): t is string => typeof t === 'string' && !!t.trim()).map((t) => t.trim())
      : [];
    const origin = args.origin === 'screen' ? 'screen' : 'image';
    let regionDesc = '';
    const rawRegion = typeof args.region === 'string' && args.region.trim() ? args.region.trim() : undefined;
    if (rawRegion) {
      if (!parseRegion(rawRegion)) {
        throw new Error('region 格式无效：请用相对百分比 "x,y,w,h"（0–100 之间）');
      }
      regionDesc = `只识别图中 ${rawRegion} 区域内的元素（bbox 仍是相对整图的 0-1000 坐标）。`;
    }

    const measurePrompt = [
      '你是 UI 布局测量助手。识别图中元素，输出严格 JSON（只输出 JSON，不要任何其他文字）：',
      '{"elements":[{"label":"元素名","bbox":[x0,y0,x1,y1]}]}',
      'bbox 用 0-1000 归一化角点坐标（x0,y0 为左上角，x1,y1 为右下角，相对整图）。',
      targets.length ? `需要识别的元素：${targets.join('、')}。` : '自动识别主要可见元素（按钮/输入框/标题/图标等，3-8 个）。',
      regionDesc,
    ]
      .filter(Boolean)
      .join('\n');

    const raw = await this.transcribeOnce(base, key, cfg, outMime, payload, measurePrompt, `${label}#measure`);
    const elements = parseBboxJson(raw);
    if (!elements) {
      return `视觉模型未返回可解析的 bbox（未含结构化坐标），已降级为纯描述：\n${raw.slice(0, 2000)}`;
    }

    const pxElements = elements.map((el) => {
      const compRect = bboxToPixels(el.bbox, compW, compH);
      const px = mapCompressedToOriginal(compRect, compW, compH, origW, origH);
      return { label: el.label, px, center: { x: px.x + px.width / 2, y: px.y + px.height / 2 } };
    });

    // origin=screen 联动：图片为整屏截图时输出屏幕坐标（供 computer click）。
    let screenScale: { scaleX: number; scaleY: number } | null = null;
    let screenNote = '';
    if (origin === 'screen') {
      const display = screen.getPrimaryDisplay();
      const screenW = Math.round(display.bounds.width * display.scaleFactor);
      const screenH = Math.round(display.bounds.height * display.scaleFactor);
      screenScale = imageToScreenScale(origW, origH, screenW, screenH);
      if (!screenScale) {
        screenNote = '\n（非整屏截图：宽高比与主屏不匹配，未输出屏幕坐标；请用 computer tree/activate 定位后按元素 id 点击）';
      }
    }

    const lines: string[] = [
      `【几何测量】${label}`,
      `- 图片尺寸：${origW}×${origH}px（识别基于压缩图 ${compW}×${compH}，坐标已投影回原始图）`,
      '',
      `元素（${pxElements.length} 个）：`,
    ];
    pxElements.forEach((el, i) => {
      const s = sizeOf(el.px, origW, origH);
      let line = `${i + 1}. ${el.label}：bbox [${el.px.x},${el.px.y},${el.px.width},${el.px.height}]，中心 (${Math.round(el.center.x)},${Math.round(el.center.y)})，尺寸 ${el.px.width}×${el.px.height}（宽 ${(s.wPct * 100).toFixed(1)}% 高 ${(s.hPct * 100).toFixed(1)}%）`;
      if (screenScale) {
        const sc = mapCenterToScreen(el.center, screenScale);
        line += `，屏幕坐标 (${sc.x},${sc.y})（computer click 请传 space:"screen"）`;
      }
      lines.push(line);
    });

    if (pxElements.length >= 2) {
      lines.push('', '两两关系（距离/对齐）：');
      for (let i = 0; i < pxElements.length; i++) {
        for (let j = i + 1; j < pxElements.length; j++) {
          const a = pxElements[i]!;
          const b = pxElements[j]!;
          const d = distance(a.px, b.px);
          const al = alignment(a.px, b.px);
          const gapH = d.horizontalGap === null ? '重叠' : `${d.horizontalGap}px`;
          const gapV = d.verticalGap === null ? '重叠' : `${d.verticalGap}px`;
          lines.push(
            `- ${a.label} vs ${b.label}：水平间隙 ${gapH}，垂直间隙 ${gapV}，中心距 ${Math.round(d.euclidean)}px，对齐 ${al.h}/${al.v}（偏移 ${Math.round(al.offsetH)},${Math.round(al.offsetV)}）`,
          );
        }
      }
    }
    if (screenNote) lines.push(screenNote);
    return lines.join('\n');
  }

  /** 多图单请求：content = text + 多个 image_url（复用 doFetch 重试/限流内核）。 */
  private describeImages(
    images: Array<{ mediaType: string; data: string }>,
    prompt: string,
    label: string,
  ): Promise<string> {
    const { base, key, cfg } = this.visionEndpoint();
    const content = [
      { type: 'text', text: prompt },
      ...images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mediaType};base64,${i.data}` } })),
    ];
    return this.doFetch(base, key, cfg, {
      model: cfg.model,
      max_tokens: Math.max(256, Math.min(8192, Math.round(cfg.maxTokens))),
      temperature: 0.2,
      messages: [{ role: 'user', content }],
    }, label);
  }

  /** compare：多图放同一次视觉请求里对比差异。 */
  private async compare(args: Record<string, unknown>, sessionId?: string): Promise<string> {
    const MAX = 6;
    const paths = Array.isArray(args.paths)
      ? (args.paths as unknown[]).filter((p): p is string => typeof p === 'string' && !!p.trim()).map((p) => p.trim())
      : [];
    const dataUrls = Array.isArray(args.dataUrls)
      ? (args.dataUrls as unknown[]).filter((p): p is string => typeof p === 'string' && !!p.trim()).map((p) => p.trim())
      : [];
    const images: Array<{ mediaType: string; data: string; label: string }> = [];
    for (const raw of paths.slice(0, MAX)) {
      const p = this.normalizeImagePath(raw, sessionId);
      const inline = readInlineImage(p);
      if (!inline) continue; // 单张读失败跳过
      images.push({ mediaType: inline.mediaType, data: inline.data, label: shortName(p) });
    }
    for (const d of dataUrls.slice(0, MAX - images.length)) {
      const m = /^data:([a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(d);
      if (!m) continue;
      images.push({ mediaType: m[1]!, data: m[2]!, label: `图${images.length + 1}` });
    }
    if (images.length < 2) throw new Error('compare 至少需要 2 张可读图片');
    const { cfg } = this.visionEndpoint();
    const focus = typeof args.focus === 'string' && args.focus.trim() ? args.focus.trim() : undefined;
    const prompt = [
      `这是 ${images.length} 张图片，请逐张编号（图 1、图 2…）对比，指出差异：`,
      '新增/消失的元素、位置/尺寸变化、颜色/配色变化、文字变化；相同部分不必重复。',
      focus ? `对比重点：${focus}。` : '',
    ]
      .filter(Boolean)
      .join('\n');
    const compressed = images.map((i) => this.maybeCompress(i.mediaType, i.data, cfg.maxSide));
    return this.describeImages(
      compressed.map((c) => ({ mediaType: c.mediaType, data: c.data })),
      prompt,
      `compare×${images.length}`,
    );
  }

  private async dispatchTool(name: string, args: Record<string, unknown>, sessionId?: string): Promise<string> {
    switch (name) {
      case 'view_image': {
        const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : undefined;
        const dataUrl = typeof args.dataUrl === 'string' && args.dataUrl.trim() ? args.dataUrl.trim() : undefined;
        if (!rawPath && !dataUrl) throw new Error('view_image 需要 path 或 dataUrl 参数');
        let region: { x: number; y: number; w: number; h: number } | undefined;
        const rawRegion = typeof args.region === 'string' && args.region.trim() ? args.region.trim() : undefined;
        if (rawRegion) {
          const parsed = parseRegion(rawRegion);
          if (!parsed) throw new Error('region 格式无效：请用相对百分比 "x,y,w,h"（0–100 之间）');
          region = parsed;
        }
        if (rawPath) return this.describeImagePath(this.normalizeImagePath(rawPath, sessionId), region ? { region } : undefined);
        return this.describeImageDataUrl(dataUrl!, region ? { region } : undefined);
      }
      case 'sample_color':
        return this.sampleColor(args, sessionId);
      case 'measure':
        return this.measure(args, sessionId);
      case 'compare':
        return this.compare(args, sessionId);
      default:
        throw new Error(`未知工具：${name}`);
    }
  }
}

/** 文件名摘要（日志用，不落盘全路径）。 */
function shortName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** 解析 "x,y" 百分比点（0–100，可省略 %，支持中文逗号/空格分隔）。非法返回 null。 */
function parsePoint(raw: string): { x: number; y: number } | null {
  const s = raw.trim().replace(/%/g, '');
  if (!s) return null;
  const parts = s.split(/[,，\s]+/).map((p) => Number.parseFloat(p));
  if (parts.length !== 2 || parts.some((n) => !Number.isFinite(n))) return null;
  const [x, y] = parts as [number, number];
  if (x < 0 || x > 100 || y < 0 || y > 100) return null;
  return { x, y };
}

/** 小图等比放大到目标最长边（region 局部放大提高可读性）；已达标原样返回。 */
function upscaleTo(img: Electron.NativeImage, side: number): Electron.NativeImage {
  const { width, height } = img.getSize();
  const longest = Math.max(width, height);
  if (!longest || longest >= side) return img;
  const scale = side / longest;
  return img.resize({
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    quality: 'good',
  });
}
