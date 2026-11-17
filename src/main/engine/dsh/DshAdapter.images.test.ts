/**
 * dsh 工具结果图片落卡回归 —— 真实链路：原始 wire 帧（v4 一等工具消息）经
 * `normalizeFollowItem` 归一化后直灌适配器，不打桩协议面；图片字节用**真 PNG**
 * 夹具（`codec/fixtures/probe-selftest.png`，omp 真机读出过暗号的样本）按 dsh 的
 * 内容寻址布局（`<DSH_HOME>/attachments/v1/objects/<sha[:2]>/<sha>`）落盘。
 *
 * 事故（本单元修复的缺陷）：`normalizeToolResult` 只拼 `type==='text'` 的块，
 * read_image / 插件工具 / 返回截图的 MCP 工具结果里的 `{type:'image',attachment}`
 * 块被整块丢掉 → 卡上只剩文字，用户看不到图。
 *
 * 字节级纪律：这些用例断言的是 **data URL 的字节内容**（base64 逐字节等于实体），
 * 不是「有个字符串」；日志路径只允许出现元数据（本文件另断言失败留痕走的是
 * attachmentId 前缀 + 原因，不含 base64）。
 *
 * 夹具独立性（防自洽）：实体路径一律用本文件的**字面** `cardImagePath` 拼，不调用被测的
 * `dshAttachmentObjectPath` —— 否则把源码的 `slice(0,2)` 改成 `slice(0,3)` 后整套用例
 * 仍全绿（自洽夹具）；另有断言钉住两者逐字相同。
 */

import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, PermissionMode } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import { normalizeFollowItem } from './protocol';
import { FakeDshHost, dshAdapterSeam } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { compatAudit } from '../compatAudit';
import { DSH_CARD_IMAGE_CACHE_MAX_BYTES, DSH_CARD_IMAGE_MAX_BYTES, DSH_MAX_IMAGE_BYTES, dshAttachmentObjectPath } from '../codec/dshCodec';
import type { ToolUpsertEvent } from '../toolCard';

const PNG = join(dirname(fileURLToPath(import.meta.url)), '..', 'codec', 'fixtures', 'probe-selftest.png');
const PNG_BYTES = readFileSync(PNG);
const PNG_SHA = createHash('sha256').update(PNG_BYTES).digest('hex');
/** 夹具的**真实**尺寸（parseRasterImage 从 IHDR 读出，与引用里的声明同源）。 */
const PNG_WIDTH = 462;
const PNG_HEIGHT = 154;

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * 实体路径的**独立字面**实现（`attachments/v1/objects/<sha 前两位>/<sha>`）。
 * 夹具与读取路径必须各自独立地写出这个名字：读侧要是把 `slice(0,2)` 改坏，落盘侧
 * 若走同一个函数就会跟着一起坏 → 用例全绿但生产全瞎。
 */
function cardImagePath(home: string, sha: string): string {
  return join(home, 'attachments', 'v1', 'objects', sha.slice(0, 2), sha);
}

/** 原始 SessionWireEvent 帧（{type, seq, time, data}）。 */
function wire(type: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

/** 一条图片引用块（形状与引擎落盘的一致：五必填 + 可选 name）。 */
function imageBlock(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'image',
    attachment: {
      attachmentId: `sha256:${PNG_SHA}`,
      mediaType: 'image/png',
      bytes: PNG_BYTES.byteLength,
      width: PNG_WIDTH,
      height: PNG_HEIGHT,
      name: 'shot.png',
      ...over,
    },
  };
}

/** 任意实体的引用块（合成夹具用；形状仍与引擎落盘的五必填一致）。 */
function blockFor(sha: string, byteLength: number): Record<string, unknown> {
  return {
    type: 'image',
    attachment: { attachmentId: `sha256:${sha}`, mediaType: 'image/png', bytes: byteLength, width: 8, height: 8 },
  };
}

/** 一条形状非法（mediaType 不在四型白名单）的图片块 —— protocol 层当场丢弃并留台账。 */
function malformedImageBlock(): Record<string, unknown> {
  return imageBlock({ mediaType: 'image/svg+xml' });
}

/** v4 结果帧：`content` 里 text 信封 + 若干图片块（read_image 的真实形态）。 */
function imageResultFrame(seq: number, callId: string, ...blocks: unknown[]): Record<string, unknown> {
  return wire('tool/result', seq, {
    turn: 1,
    step: 1,
    message: {
      id: `res-${seq}`,
      role: 'tool',
      source: { kind: 'tool', callId },
      toolCallId: callId,
      content: [{ type: 'text', text: `<path>/tmp/shot.png</path>` }, ...blocks],
      isError: false,
    },
  });
}

/**
 * 头部是**真 PNG**（签名 + IHDR 宽高）的合成实体：`parseRasterImage` 只读头部，尾部可
 * 塞任意字节 —— 长度由用例给（用来触发字节预算/台账字节封顶）。seed 保证不同实体 sha 不同。
 */
function makePngBytes(width: number, height: number, total: number, seed: number): Buffer {
  const buf = Buffer.alloc(total);
  PNG_BYTES.copy(buf, 0, 0, 8);
  buf.write('IHDR', 12, 'latin1');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  const pattern = Buffer.alloc(251);
  for (let i = 0; i < pattern.length; i++) pattern[i] = (i * 31 + seed * 7) & 0xff;
  for (let off = 24; off < total; off += pattern.length) {
    pattern.copy(buf, off, 0, Math.min(pattern.length, total - off));
  }
  return buf;
}

/** 同长度的字节篡改（头部保持 PNG ⇒ 单独嗅探仍判 image/png，**只有摘要**能鉴别）。 */
function tamper(bytes: Buffer): Buffer {
  const copy = Buffer.from(bytes);
  const last = copy.length - 1;
  copy.writeUInt8(copy.readUInt8(last) ^ 0xff, last);
  return copy;
}

interface Harness {
  events: EngineEvent[];
  feed: (frame: Record<string, unknown>) => void;
}

const adapters: DshAdapter[] = [];

function makeAdapter(homeOverride?: string): Harness {
  const events: EngineEvent[] = [];
  const adapter = new DshAdapter(
    {
      sessionId: 'app-ses1',
      cwd: '.',
      modelId: 'deepseek-chat',
      permissionMode: 'default' as PermissionMode,
      ...(homeOverride === undefined ? {} : { dshHome: homeOverride }),
    },
    new FakeDshHost(),
    (e) => events.push(e),
  );
  adapters.push(adapter);
  const seam = dshAdapterSeam(adapter);
  return {
    events,
    feed: (frame) => {
      const evt = normalizeFollowItem('ses1', frame);
      if (evt) seam.onEvent(evt);
    },
  };
}

function upserts(events: EngineEvent[]): ToolUpsertEvent[] {
  return events.filter((e): e is ToolUpsertEvent => e.type === 'tool.upsert');
}

/** 一张图的终态卡（收卡帧）。 */
function settledCard(events: EngineEvent[], callId: string): ToolUpsertEvent {
  const card = upserts(events).find((c) => c.toolCallId === callId && c.status !== 'in_progress');
  if (!card) throw new Error(`no settled card for ${callId}`);
  return card;
}

/** 只挑「图片没画出来」的审计记录（detail 唯一口径）。 */
function imageAuditRecords(
  audit: { mock: { calls: unknown[][] } },
): Array<[string, string, string, unknown]> {
  return audit.mock.calls.filter(([, , detail]) => String(detail).includes('images not rendered')) as Array<
    [string, string, string, unknown]
  >;
}

/** data URL 的 base64 段解回字节（判据用字节，不用字符串形态）。 */
function dataUrlBytes(dataUrl: string): Buffer {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl);
  expect(m?.[1]).toBeDefined();
  return Buffer.from(m?.[2] ?? '', 'base64');
}

let home = '';
let prevDshHome: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cs-dsh-card-img-'));
  // 适配器缺省读 `dshHome()`（env DSH_HOME > ~/.dsh）——这里显式注入 home 并同时改
  // env（宿主 spawn 引擎时 `env: spec.env ?? process.env`，两者必须指向同一处）。
  prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
});

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose();
  if (prevDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = prevDshHome;
  rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** 把实体按 dsh 的内容寻址布局（字面路径）落到临时 DSH_HOME（返回实体绝对路径）。 */
function publish(sha: string, bytes: Buffer): string {
  const target = cardImagePath(home, sha);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
  return target;
}

/** 把真 PNG 夹具落盘（返回实体绝对路径）。 */
function publishPng(): string {
  return publish(PNG_SHA, PNG_BYTES);
}

describe('dsh 工具结果图片 → 工具卡 images', () => {
  it('★ 图片引用块 → 卡上 images data URL（字节与实体逐字节相同，类型由字节嗅探）', () => {
    publishPng();
    const h = makeAdapter(home);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(wire('tool/call', 2, { turn: 1, step: 1, callId: 'call-img', name: 'read_image', arguments: '{}' }));
    h.feed(imageResultFrame(3, 'call-img', imageBlock()));

    const card = settledCard(h.events, 'call-img');
    expect(card.status).toBe('completed');
    // 正文照旧（图片不吞文字）
    expect(card.content?.text).toBe('<path>/tmp/shot.png</path>');
    const images = card.content?.images;
    expect(images).toHaveLength(1);
    // 类型取嗅探结果（引用里声明 image/png，字节也是 PNG）
    const m = /^data:([^;]+);base64,(.*)$/s.exec(images![0]!);
    expect(m?.[1]).toBe('image/png');
    // base64 解回来必须与实体**逐字节**相同（不是「有个 data URL」这种恒真判据）
    expect(dataUrlBytes(images![0]!).equals(PNG_BYTES)).toBe(true);
  });

  it('声明 mediaType 与字节不符时以字节为准（不撒谎）', () => {
    publishPng();
    const h = makeAdapter(home);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(imageResultFrame(2, 'call-mismatch', imageBlock({ mediaType: 'image/jpeg' })));

    // 引用声明的 mediaType 仍由 protocol 层白名单收下（image/jpeg 是准入类型）；
    // 卡面 URL 的类型必须取**字节嗅探**结果 —— 写错类型比不画更糟（下游解码器
    // 会按声明解析，PNG 字节挂 jpeg 头就是坏图）。
    const images = settledCard(h.events, 'call-mismatch').content?.images;
    expect(images?.[0]?.startsWith('data:image/png;base64,')).toBe(true);
  });

  it('渲染期不再复核引用里声明的 bytes/width/height（写侧才是硬约束的守卫点）', () => {
    publishPng();
    const h = makeAdapter(home);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    // bytes/尺寸声明错 → 引擎写侧会拒绝（dshCodec 的 imageAttachment 自检）；
    // **读侧**只认实体字节（目录是内容寻址的，文件名即摘要），故照常出图。
    h.feed(imageResultFrame(2, 'call-decl', imageBlock({ bytes: 999, width: 1, height: 1 })));
    expect(settledCard(h.events, 'call-decl').content?.images).toHaveLength(1);
  });

  it('实体路径与 dsh 源码 normalizedImagePath 逐字同构（独立字面断言，防自洽夹具）', () => {
    // 右侧的 `PNG_SHA.slice(0, 2)` 是**用例自己**写的字面口径 —— 源码若把 slice(0,2)
    // 改成 slice(0,3)，本条即红（夹具路径同因分叉而读不到实体，其余用例也一起红）。
    expect(dshAttachmentObjectPath(home, PNG_SHA)).toBe(
      join(home, 'attachments', 'v1', 'objects', PNG_SHA.slice(0, 2), PNG_SHA),
    );
    expect(dshAttachmentObjectPath(home, PNG_SHA)).toBe(cardImagePath(home, PNG_SHA));
  });

  it('★ 实体缺失降级：正控制（实体在 → 出图）后删实体 → 只出文字 + missing 审计', () => {
    const audit = vi.spyOn(compatAudit, 'record');
    // ① 正控制：先把读取路径整条打通（否则「路径写坏」与「实体确实不在」同形，
    //    以前只有后半段断言时，把 ID_PATTERN 改坏也照样绿）。
    publishPng();
    const present = makeAdapter(home);
    present.feed(wire('turn/start', 1, { turn: 1 }));
    present.feed(imageResultFrame(2, 'call-present', imageBlock()));
    expect(dataUrlBytes(settledCard(present.events, 'call-present').content?.images?.[0] ?? '').equals(PNG_BYTES)).toBe(true);

    // ② 坏实体：删掉后换**新适配器代**（同 id 的 ok 结果会被读盘台账缓存，旧代不再重读）。
    rmSync(cardImagePath(home, PNG_SHA));
    const absent = makeAdapter(home);
    absent.feed(wire('turn/start', 1, { turn: 1 }));
    absent.feed(imageResultFrame(2, 'call-missing', imageBlock()));

    const card = settledCard(absent.events, 'call-missing');
    expect(card.content?.text).toBe('<path>/tmp/shot.png</path>');
    expect(card.content?.images).toBeUndefined();
    // 留痕：只记元数据（attachmentId 前缀 + 声明字段 + 原因），**不含字节/base64**
    const [call] = imageAuditRecords(audit);
    expect(call).toBeDefined();
    expect(call?.[1]).toBe('parse-error');
    const raw = JSON.stringify(call?.[3]);
    expect(raw).toContain('missing');
    expect(raw).not.toContain('base64,');
    expect(raw).not.toContain(PNG_BYTES.toString('base64').slice(0, 24));
  });

  it('★ 同代内瞬态 missing 不得固化：实体稍后才写出，第二帧必须出图（失败台账只收确定失败）', () => {
    // 对抗审核 minor 的回归锚点：修复前 `missing`/`read-failed` 也进读盘台账 → 第一帧的
    // 一次竞态会被固化成**整代会话的假 missing**（第二帧命中缓存、永不出图）。修复后
    // 这两类不入缓存，第二帧重读盘即出图。修复前本用例必红（第二帧 images 为 undefined）。
    const audit = vi.spyOn(compatAudit, 'record');
    const h = makeAdapter(home);
    h.feed(wire('turn/start', 1, { turn: 1 }));

    // ① 实体尚未发布（内容寻址的发布时序竞态）→ missing。
    h.feed(imageResultFrame(2, 'call-race-a', imageBlock()));
    expect(settledCard(h.events, 'call-race-a').content?.images).toBeUndefined();
    expect(JSON.stringify(imageAuditRecords(audit))).toContain('missing');

    // ② 实体此刻才写出：同一适配器（同一代）的第二帧必须重读盘并出图。
    publishPng();
    h.feed(imageResultFrame(3, 'call-race-b', imageBlock()));
    const images = settledCard(h.events, 'call-race-b').content?.images;
    expect(images, '瞬态 missing 不得被缓存固化').toHaveLength(1);
    expect(dataUrlBytes(images![0]!).equals(PNG_BYTES)).toBe(true);
  });

  it('★ 「读不到」与「确实没有」二分：路径被文件挡住（ENOTDIR）→ 判 read-failed 而非 missing', () => {
    // 对抗审核 minor 的回归锚点：`statSync` 的 errno 分流（仅 ENOENT → missing）。
    // 修复前一律记 missing，本用例的 read-failed 断言必红。
    const audit = vi.spyOn(compatAudit, 'record');
    publishPng();
    // 把 `objects/<sha 前两位>` 从目录换成**文件** → 更深一层的 statSync 抛 ENOTDIR
    //（不是 ENOENT：路径的中间组件不是目录）→ 属「读不到」而非「确实没有」。
    const shardDir = dirname(cardImagePath(home, PNG_SHA));
    rmSync(shardDir, { recursive: true, force: true });
    writeFileSync(shardDir, 'not a directory');

    const h = makeAdapter(home);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(imageResultFrame(2, 'call-enotdir', imageBlock()));

    expect(settledCard(h.events, 'call-enotdir').content?.images).toBeUndefined();
    const raw = JSON.stringify(imageAuditRecords(audit));
    expect(raw).toContain('read-failed');
    expect(raw).not.toContain('missing');
  });

  it('实体在盘但不是图片字节 → 如实判 not-image 并记账（不冒充有图）', () => {
    // 摘要闸门在嗅探之前：本用例的实体必须**名副其实**（id = 自己字节的 sha），
    // 否则先撞的就是 corrupt —— 这里要鉴别的正是「字节合法但嗅探不出图」。
    const notImage = Buffer.from('此非图也');
    const sha = sha256(notImage);
    publish(sha, notImage);
    const audit = vi.spyOn(compatAudit, 'record');
    const h = makeAdapter(home);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(imageResultFrame(2, 'call-notimg', blockFor(sha, notImage.byteLength)));

    expect(settledCard(h.events, 'call-notimg').content?.images).toBeUndefined();
    expect(JSON.stringify(imageAuditRecords(audit))).toContain('not-image');
  });

  it('实体字节与摘要不符（截断/篡改）→ 判 corrupt 并记账（对齐引擎 readImageFile 的 ATTACHMENT_CORRUPT）', () => {
    // 头部完整（嗅探照常判 png、尺寸声明也对），唯一能鉴别的就是摘要 ——
    // 没有这一步，被篡改/截断的实体会被当图下发。
    publish(PNG_SHA, tamper(PNG_BYTES));
    const audit = vi.spyOn(compatAudit, 'record');
    const h = makeAdapter(home);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(imageResultFrame(2, 'call-corrupt', imageBlock()));

    expect(settledCard(h.events, 'call-corrupt').content?.images).toBeUndefined();
    expect(JSON.stringify(imageAuditRecords(audit))).toContain('corrupt');
  });

  it('单张超 DSH_CARD_IMAGE_MAX_BYTES → 如实丢弃（不截半张）并记账', () => {
    // 头部是真 PNG 签名 + IHDR（能通过嗅探），体积超上限 → 走 too-large 闸门（读盘之前）。
    // 可达性如实说明：真实 dsh 附件过归一路上限（4 MiB）且阶梯穷尽时也只会略超，故这里
    // 用人造实体触发（见 dshCodec 的 DSH_CARD_IMAGE_MAX_BYTES 注释）。
    publish(PNG_SHA, makePngBytes(PNG_WIDTH, PNG_HEIGHT, DSH_CARD_IMAGE_MAX_BYTES + 1, 1));
    const audit = vi.spyOn(compatAudit, 'record');
    const h = makeAdapter(home);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(imageResultFrame(2, 'call-big', imageBlock()));

    expect(settledCard(h.events, 'call-big').content?.images).toBeUndefined();
    expect(JSON.stringify(imageAuditRecords(audit))).toContain('too-large');
  });

  it('恰好等于引擎归一路上限（DSH_MAX_IMAGE_BYTES）的实体照常出图（卡面闸门不误伤引擎目标）', () => {
    // 卡面单张上限 = 3 × DSH_MAX_IMAGE_BYTES，方向必须是「只更宽、不更严」：
    // 引擎归一路上限正好命中时不得掉图。
    const bytes = makePngBytes(9, 9, DSH_MAX_IMAGE_BYTES, 5);
    const sha = sha256(bytes);
    publish(sha, bytes);
    const h = makeAdapter(home);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(imageResultFrame(2, 'call-target', blockFor(sha, bytes.byteLength)));

    const images = settledCard(h.events, 'call-target').content?.images;
    expect(images).toHaveLength(1);
    expect(dataUrlBytes(images![0]!).equals(bytes)).toBe(true);
  });

  it('畸形引用（protocol 层已丢）与读盘失败（id 不是 sha）各走各的账，好图照常出', () => {
    publishPng();
    const audit = vi.spyOn(compatAudit, 'record');
    const h = makeAdapter(home);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(imageResultFrame(2, 'call-mixed',
      // ① 形状合法但 id 不是 `sha256:<64hex>` —— protocol 层只判形状（wire 校验口径），
      //    格式闸门在**读盘那一步**（引用的唯一消费者）：如实判 invalid-id 并记账。
      { type: 'image', attachment: { attachmentId: 'not-a-sha', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } },
      // ② 形状就非法（mediaType 不在四型白名单）—— protocol 层当场丢弃并留台账。
      malformedImageBlock(),
      imageBlock(),
    ));

    const card = settledCard(h.events, 'call-mixed');
    expect(card.content?.images).toHaveLength(1);
    // 两条记录各记各的口径：畸形引用（无条件前置）在前，读盘失败在后。
    const records = imageAuditRecords(audit);
    expect(records.map(([, , detail]) => detail)).toEqual([
      'tool/result images not rendered (1 malformed refs)',
      'tool/result images not rendered (1 unreadable/malformed)',
    ]);
    expect(JSON.stringify(records[0]?.[3])).toContain('malformed');
    expect(JSON.stringify(records[1]?.[3])).toContain('invalid-id');
  });

  it('同一实体只读一次盘（内容寻址 ⇒ 缓存命中，重投帧不重复读）', () => {
    publishPng();
    const h = makeAdapter(home);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(imageResultFrame(2, 'call-c1', imageBlock()));
    h.feed(imageResultFrame(3, 'call-c2', imageBlock()));
    // 第二次（同一 attachmentId）命中内存台账 —— 把实体改成坏字节也不影响它，
    // 这就是「读第二遍」的判据（若每帧重读，第二张卡会因摘要不符而掉图）。
    writeFileSync(cardImagePath(home, PNG_SHA), tamper(PNG_BYTES));
    expect(settledCard(h.events, 'call-c1').content?.images).toHaveLength(1);
    expect(settledCard(h.events, 'call-c2').content?.images).toHaveLength(1);
    // 且两张卡的 URL 完全一致（同一份字节派生）
    expect(settledCard(h.events, 'call-c2').content?.images?.[0])
      .toBe(settledCard(h.events, 'call-c1').content?.images?.[0]);
  });

  it('单条结果内多张不同图按序保留（顺序 = 引用块顺序，不得重排/并块）', () => {
    const a = makePngBytes(11, 11, 4096, 11);
    const b = makePngBytes(12, 12, 4096, 12);
    const c = makePngBytes(13, 13, 4096, 13);
    const [shaA, shaB, shaC] = [sha256(a), sha256(b), sha256(c)];
    publish(shaA, a);
    publish(shaB, b);
    publish(shaC, c);
    const h = makeAdapter(home);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(imageResultFrame(2, 'call-multi',
      blockFor(shaA, a.byteLength), blockFor(shaB, b.byteLength), blockFor(shaC, c.byteLength)));

    const images = settledCard(h.events, 'call-multi').content?.images;
    expect(images).toHaveLength(3);
    expect(dataUrlBytes(images![0]!).equals(a)).toBe(true);
    expect(dataUrlBytes(images![1]!).equals(b)).toBe(true);
    expect(dataUrlBytes(images![2]!).equals(c)).toBe(true);
  });

  it('同一 id 在一条结果里重复出现 → 每个引用块各占一个条目（不去重，条数如实）', () => {
    // 引擎可以把同一张图引用两次（例如两个 read_image 结果被并进同一条结果）；
    // 去重会静默改变卡面条数，故这里**显式钉住**当前口径：引用块数 = 条目数。
    publishPng();
    const h = makeAdapter(home);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(imageResultFrame(2, 'call-dup', imageBlock(), imageBlock()));

    const images = settledCard(h.events, 'call-dup').content?.images;
    expect(images).toHaveLength(2);
    expect(images![0]).toBe(images![1]);
    expect(dataUrlBytes(images![0]!).equals(PNG_BYTES)).toBe(true);
  });

  it('★ 台账按累计载荷字节封顶：超限条目不再缓存（重投帧重读盘，行为仍正确）', () => {
    // 两张满额实体：第一张入账（data URL ≈16MiB），第二张越 32MiB 上限 → 不入账。
    // 判据用「篡改后重投」区分命中/未命中：命中 → 仍出缓存里的原图；未命中 → 重读盘
    // 撞摘要闸门 → corrupt、掉图。旧口径（条目数 < 64 才缓存）下第二张会命中 → 本用例红。
    const a = makePngBytes(21, 21, DSH_CARD_IMAGE_MAX_BYTES, 21);
    const b = makePngBytes(22, 22, DSH_CARD_IMAGE_MAX_BYTES, 22);
    const shaA = sha256(a);
    const shaB = sha256(b);
    publish(shaA, a);
    publish(shaB, b);
    const audit = vi.spyOn(compatAudit, 'record');
    const h = makeAdapter(home);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(imageResultFrame(2, 'call-cap-a', blockFor(shaA, a.byteLength)));
    h.feed(imageResultFrame(3, 'call-cap-b', blockFor(shaB, b.byteLength)));
    const urlA = settledCard(h.events, 'call-cap-a').content?.images?.[0];
    expect(urlA).toBeDefined();
    expect(settledCard(h.events, 'call-cap-b').content?.images).toHaveLength(1);

    // 两张实体都在盘上被篡改（同长、头部完好）。
    writeFileSync(cardImagePath(home, shaA), tamper(a));
    writeFileSync(cardImagePath(home, shaB), tamper(b));
    h.feed(imageResultFrame(4, 'call-cap-a2', blockFor(shaA, a.byteLength)));
    h.feed(imageResultFrame(5, 'call-cap-b2', blockFor(shaB, b.byteLength)));

    // 入账的 A：命中 → 原图照出（缓存是内容寻址的信任点）。
    expect(settledCard(h.events, 'call-cap-a2').content?.images?.[0]).toBe(urlA);
    // 未入账的 B：重读 → 摘要不符 → 掉图 + corrupt 记账。
    expect(settledCard(h.events, 'call-cap-b2').content?.images).toBeUndefined();
    expect(JSON.stringify(imageAuditRecords(audit))).toContain('corrupt');
  });

  it('两个字节上限随共享图片真源**漂移**即红（等值字面量解绑只能靠代码审查）', () => {
    // 契约 202：卡面的单张闸门与台账封顶都必须随引擎归一路上限派生。
    // **能力边界如实声明**（对抗审核 major 收口）：运行时断言只能钉「值随真源变」——
    // 把 `3 * DSH_MAX_IMAGE_BYTES` 解绑成**等值**字面量（12 MiB）时本条仍绿，
    // 那种退化没有运行时判据（已实测：等值解绑 20 passed、13 MiB 值漂移则红）。
    expect(DSH_CARD_IMAGE_MAX_BYTES).toBe(3 * DSH_MAX_IMAGE_BYTES);
    expect(DSH_CARD_IMAGE_CACHE_MAX_BYTES).toBe(8 * DSH_MAX_IMAGE_BYTES);
  });

  it('早退①（回合已终结的迟到结果帧）：图片台账仍无条件记账，不静默蒸发', () => {
    const audit = vi.spyOn(compatAudit, 'record');
    const h = makeAdapter(home);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(wire('turn/end', 2, { turn: 1, reason: 'completed' }));
    h.feed(imageResultFrame(3, 'call-late', malformedImageBlock()));

    // 不落卡（早退），但 dropped 台账必须在早退**之前**出账。
    expect(upserts(h.events).filter((c) => c.toolCallId === 'call-late')).toHaveLength(0);
    const records = imageAuditRecords(audit);
    expect(records.map(([, , detail]) => detail)).toEqual(['tool/result images not rendered (1 malformed refs)']);
    expect(JSON.stringify(records[0]?.[3])).toContain('call-late');
  });

  it('早退②（workflow 工具已被 run-start 认领的结果帧）：图片台账仍无条件记账', () => {
    const audit = vi.spyOn(compatAudit, 'record');
    const h = makeAdapter(home);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(wire('tool/call', 2, {
      turn: 1, step: 1, callId: 'call-wf-img', name: 'workflow',
      arguments: JSON.stringify({ meta: { name: 'wf-img', description: 'd' }, script: 'return 1' }),
    }));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'R-img', name: 'wf-img' }));
    h.feed(imageResultFrame(4, 'call-wf-img', malformedImageBlock()));

    // 结果帧被 workflow 守卫吞掉（终态归 run-end 权威），但台账不能跟着蒸发。
    const records = imageAuditRecords(audit);
    expect(records.map(([, , detail]) => detail)).toEqual(['tool/result images not rendered (1 malformed refs)']);
    expect(JSON.stringify(records[0]?.[3])).toContain('call-wf-img');
  });

  it('早退③（子代理派发回执结算帧）：图片台账仍无条件记账', () => {
    const audit = vi.spyOn(compatAudit, 'record');
    const h = makeAdapter(home);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(wire('tool/call', 2, {
      turn: 1, step: 1, callId: 'call-sub-img', name: 'subagent',
      arguments: JSON.stringify({ description: '干活', prompt: '任务书' }),
    }));
    h.feed(imageResultFrame(3, 'call-sub-img', malformedImageBlock()));
    // 回执帧把正文写成 receipt（见 settleSubagentDispatch），结果里夹的畸形图片块
    // 既不落卡也不该无声无息。
    const records = imageAuditRecords(audit);
    expect(records.map(([, , detail]) => detail)).toEqual(['tool/result images not rendered (1 malformed refs)']);
    expect(JSON.stringify(records[0]?.[3])).toContain('call-sub-img');
  });

  it('未注入 dshHome 时按 dshHome()（env DSH_HOME）读实体（与宿主 spawn 引擎同源）', () => {
    publishPng();
    const h = makeAdapter(); // 不传 dshHome → 走 `dshHome()` 的 env 分支
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(imageResultFrame(2, 'call-envhome', imageBlock()));

    const images = settledCard(h.events, 'call-envhome').content?.images;
    expect(images).toHaveLength(1);
    expect(dataUrlBytes(images![0]!).equals(PNG_BYTES)).toBe(true);
  });

  it('无图片块的结果帧行为逐字不变（不建 images 键、不记账、不读盘）', () => {
    const audit = vi.spyOn(compatAudit, 'record');
    const h = makeAdapter(home);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(wire('tool/result', 2, {
      turn: 1,
      step: 1,
      message: { role: 'tool', toolCallId: 'call-plain', content: [{ type: 'text', text: 'plain' }] },
    }));

    const card = settledCard(h.events, 'call-plain');
    expect(card.content?.text).toBe('plain');
    expect('images' in (card.content ?? {})).toBe(false);
    expect(imageAuditRecords(audit)).toHaveLength(0);
  });
});
