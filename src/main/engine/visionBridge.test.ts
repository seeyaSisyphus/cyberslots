/**
 * visionBridge 单测：自动转写命中规则、图片/非图片附件分流、note/block 失败策略。
 */

import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defaultVisionSettings } from '@shared/vision';
import type { UnifiedMessage, VisionSettings } from '@shared/types';
import { collectImagePaths, degradeOnDeadline, transcribeForModel, transcribeHistoryImages, type HistoryImageOutcome, type ImageDescriber } from './visionBridge';

function pngPath(): string {
  // 1x1 透明 PNG（合法文件头即可；转写走 fake，不实际解码）。
  const base64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const dir = mkdtempSync(join(tmpdir(), 'vision-bridge-'));
  const p = join(dir, 'shot.png');
  writeFileSync(p, Buffer.from(base64, 'base64'));
  return p;
}

function txtPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vision-bridge-'));
  const p = join(dir, 'notes.txt');
  writeFileSync(p, 'hello', 'utf8');
  return p;
}

function cfg(partial?: Partial<VisionSettings>): VisionSettings {
  return {
    ...defaultVisionSettings(),
    targets: [
      { engine: 'codex', models: ['deepseek-v4-flash'], onError: 'note' },
      { engine: 'claude', models: ['claude-3-5-sonnet'], onError: 'note' },
      { engine: 'omp-rpc', models: ['omp-model'], onError: 'note' },
      { engine: 'dsh', models: ['deepseek-v4-flash'], onError: 'note' },
    ],
    ...partial,
  };
}

const okDescriber: ImageDescriber = {
  async describeImagePath(path) {
    return `描述：${path.split(/[\\/]/).pop()}`;
  },
};

describe('transcribeForModel', () => {
  it('总开关关 = 原样透传（不改 text/attachments）', async () => {
    const png = pngPath();
    const res = await transcribeForModel(cfg({ enabled: false }), 'codex', 'deepseek-v4-flash', '看看这张图', [png], okDescriber);
    expect(res.transcribed).toBe(false);
    expect(res.text).toBe('看看这张图');
    expect(res.attachments).toEqual([png]);
  });

  it('命中引擎+模型且带图片：描述注入文本，图片从附件移除', async () => {
    const png = pngPath();
    const txt = txtPath();
    const res = await transcribeForModel(
      cfg({ enabled: true }),
      'codex',
      'deepseek-v4-flash',
      '看看这张图',
      [png, txt],
      okDescriber,
    );
    expect(res.transcribed).toBe(true);
    expect(res.failed).toBe(0);
    expect(res.text).toContain('【图片 1（shot.png，已由视觉模型转写）】');
    expect(res.text).toContain('描述：shot.png');
    // 图片移除、非图片附件保留
    expect(res.attachments).toEqual([txt]);
  });

  it('引擎未配置 = 原样透传', async () => {
    const png = pngPath();
    const res = await transcribeForModel(cfg({ enabled: true }), 'kimi', 'kimi-k3', 'hi', [png], okDescriber);
    expect(res.transcribed).toBe(false);
    expect(res.attachments).toEqual([png]);
  });

  it('模型名单未命中 = 原样透传', async () => {
    const png = pngPath();
    const c = cfg({
      enabled: true,
      targets: [{ engine: 'codex', models: ['deepseek-v4-flash'], onError: 'note' }],
    });
    const res = await transcribeForModel(c, 'codex', 'gpt-4o', 'hi', [png], okDescriber);
    expect(res.transcribed).toBe(false);
    expect(res.attachments).toEqual([png]);
  });

  it('无图片附件 = 原样透传（即使模型命中）', async () => {
    const txt = txtPath();
    const res = await transcribeForModel(cfg({ enabled: true }), 'codex', 'deepseek-v4-flash', '读一下', [txt], okDescriber);
    expect(res.transcribed).toBe(false);
    expect(res.attachments).toEqual([txt]);
  });

  it('note 策略：部分失败附注提示 + 原图路径，消息照发', async () => {
    const png = pngPath();
    const failing: ImageDescriber = {
      async describeImagePath() {
        throw new Error('API 超时');
      },
    };
    const res = await transcribeForModel(cfg({ enabled: true }), 'codex', 'deepseek-v4-flash', '看图', [png], failing);
    expect(res.transcribed).toBe(true);
    expect(res.failed).toBe(1);
    expect(res.text).toContain('转写失败');
    expect(res.text).toContain('shot.png');
    expect(res.attachments).toBeUndefined();
  });

  it('block 策略：任一失败即抛错阻止发送', async () => {
    const png = pngPath();
    const c = cfg({
      enabled: true,
      targets: [{ engine: 'codex', models: ['deepseek-v4-flash'], onError: 'block' }],
    });
    const failing: ImageDescriber = {
      async describeImagePath() {
        throw new Error('API 超时');
      },
    };
    await expect(transcribeForModel(c, 'codex', 'deepseek-v4-flash', '看图', [png], failing)).rejects.toThrow(
      '视觉转写失败',
    );
  });

  it('onProgress：首帧 0/total，逐图完成递增报满', async () => {
    const dirs = Array.from({ length: 2 }, () => mkdtempSync(join(tmpdir(), 'vision-bridge-')));
    const paths = dirs.map((d, i) => join(d, `p${i}.png`));
    paths.forEach((p) => writeFileSync(p, Buffer.from('png', 'utf8')));
    const seen: Array<[number, number]> = [];
    await transcribeForModel(cfg({ enabled: true }), 'codex', 'deepseek-v4-flash', '看图', paths, okDescriber, (d, t) =>
      seen.push([d, t]),
    );
    expect(seen[0]).toEqual([0, 2]);
    expect(seen[seen.length - 1]).toEqual([2, 2]);
    expect(seen).toHaveLength(3);
  });

  it('onDelta：流式增量按图序透传（收该图累计快照），未传时不影响转写', async () => {
    const dirs = Array.from({ length: 2 }, () => mkdtempSync(join(tmpdir(), 'vision-bridge-')));
    const paths = dirs.map((d, i) => join(d, `p${i}.png`));
    paths.forEach((p) => writeFileSync(p, Buffer.from('png', 'utf8')));
    const streaming: ImageDescriber = {
      async describeImagePath(path, opts) {
        const name = path.split(/[\\/]/).pop()!;
        opts?.onDelta?.(`${name}-1`);
        opts?.onDelta?.(`${name}-12`);
        return `done-${name}`;
      },
    };
    const seen: Array<[number, string]> = [];
    const res = await transcribeForModel(
      cfg({ enabled: true }),
      'codex',
      'deepseek-v4-flash',
      '看图',
      paths,
      streaming,
      undefined,
      (idx, acc) => seen.push([idx, acc]),
    );
    expect(res.transcribed).toBe(true);
    // 两图各自上报累计快照，图序与 attachments 顺序一致
    expect(seen).toContainEqual([0, 'p0.png-1']);
    expect(seen).toContainEqual([0, 'p0.png-12']);
    expect(seen).toContainEqual([1, 'p1.png-1']);
    expect(seen).toContainEqual([1, 'p1.png-12']);
    expect(seen).toHaveLength(4);
    // 不传 onDelta：opts 也不带 onDelta 字段
    let sawOpts: unknown = 'unset';
    const probe: ImageDescriber = {
      async describeImagePath(_path, opts) {
        sawOpts = opts;
        return 'x';
      },
    };
    await transcribeForModel(cfg({ enabled: true }), 'codex', 'deepseek-v4-flash', '看图', [paths[0]!], probe);
    expect(sawOpts).toBeUndefined();
  });
});

describe('degradeOnDeadline', () => {
  it('note：移除白名单图片、保留非图片附件、正文逐图附注、degraded 标记', () => {
    const png = pngPath();
    const txt = txtPath();
    const res = degradeOnDeadline('看看这张图', [png, txt], 'note');
    expect(res.degraded).toBe(true);
    expect(res.transcribed).toBe(false);
    expect(res.failed).toBe(1);
    expect(res.attachments).toEqual([txt]);
    expect(res.text).toContain('看看这张图');
    expect(res.text).toContain('转写超时');
    expect(res.text).toContain('shot.png');
  });

  it('纯图片消息：图片全移除后 attachments 归 undefined', () => {
    const png = pngPath();
    const res = degradeOnDeadline('读图', [png], 'note');
    expect(res.attachments).toBeUndefined();
    expect(res.failed).toBe(1);
  });

  it('无图片附件 = 原样透传（防御：deadline 只在转写在途时触发）', () => {
    const txt = txtPath();
    const res = degradeOnDeadline('hi', [txt], 'note');
    expect(res.degraded).toBeUndefined();
    expect(res.failed).toBe(0);
    expect(res.attachments).toEqual([txt]);
  });

  it('block：抛错阻止发送（与转写失败同策略 —— 上限即未能完成转写）', () => {
    const png = pngPath();
    expect(() => degradeOnDeadline('读图', [png], 'block')).toThrow('阻止发送');
  });

  it('undefined 策略按 note 处理（引擎无名单条目的兜底）', () => {
    const png = pngPath();
    const res = degradeOnDeadline('读图', [png], undefined);
    expect(res.degraded).toBe(true);
    expect(res.attachments).toBeUndefined();
  });
});

describe('transcribeForModel · 并发与问题感知', () => {
  it('多图并发转写（顺序保持），单张失败不拖垮其余', async () => {
    const dirs = Array.from({ length: 3 }, () => mkdtempSync(join(tmpdir(), 'vision-bridge-')));
    const paths = dirs.map((d, i) => join(d, `img${i}.png`));
    paths.forEach((p, i) => writeFileSync(p, Buffer.from('png', 'utf8')));
    let active = 0;
    let peak = 0;
    const recording: ImageDescriber = {
      async describeImagePath(path) {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
        if (path.endsWith('img1.png')) throw new Error('boom');
        return `描述：${path}`;
      },
    };
    const res = await transcribeForModel(
      cfg({ enabled: true }),
      'codex',
      'deepseek-v4-flash',
      '看图',
      paths,
      recording,
    );
    expect(peak).toBe(3); // 并发执行
    expect(res.transcribed).toBe(true);
    expect(res.failed).toBe(1);
    // 顺序保持：图片 1/3 成功，图片 2 失败（输入序）
    expect(res.text).toContain('【图片 1（img0.png，已由视觉模型转写）】');
    expect(res.text).toContain('【图片 2（img1.png，转写失败）】');
    expect(res.text).toContain('【图片 3（img2.png，已由视觉模型转写）】');
  });

  it('query-conditioned：文本含视觉属性关键词 → 改写 prompt 注入用户问题', async () => {
    const png = pngPath();
    let received: string | undefined;
    const recording: ImageDescriber = {
      async describeImagePath(_path, opts) {
        received = opts?.prompt;
        return '描述';
      },
    };
    await transcribeForModel(cfg({ enabled: true }), 'codex', 'deepseek-v4-flash', '这个按钮什么颜色', [png], recording);
    expect(received).toContain('【量化转写指令】');
    expect(received).toContain('【用户问题】这个按钮什么颜色');
    expect(received).toContain('HEX');
  });

  it('queryConditioned=false → 不带 opts.prompt', async () => {
    const png = pngPath();
    let received: { prompt?: string } | undefined;
    const recording: ImageDescriber = {
      async describeImagePath(_path, opts) {
        received = opts;
        return '描述';
      },
    };
    await transcribeForModel(
      cfg({ enabled: true, queryConditioned: false }),
      'codex',
      'deepseek-v4-flash',
      '这个按钮什么颜色',
      [png],
      recording,
    );
    expect(received?.prompt).toBeUndefined();
  });

  it('无关键词 → 不带 opts（走默认 prompt + 指纹缓存）', async () => {
    const png = pngPath();
    let received: { prompt?: string } | undefined;
    const recording: ImageDescriber = {
      async describeImagePath(_path, opts) {
        received = opts;
        return '描述';
      },
    };
    await transcribeForModel(cfg({ enabled: true }), 'codex', 'deepseek-v4-flash', '你好，总结一下', [png], recording);
    expect(received?.prompt).toBeUndefined();
  });
});

describe('transcribeForModel · 取消', () => {
  it('signal 已中止：立即 reject 且不调用 describer', async () => {
    const png = pngPath();
    const ctrl = new AbortController();
    ctrl.abort();
    let calls = 0;
    const svc: ImageDescriber = {
      async describeImagePath() {
        calls++;
        return 'desc';
      },
    };
    await expect(
      transcribeForModel(cfg({ enabled: true }), 'codex', 'deepseek-v4-flash', '看图', [png], svc, undefined, undefined, ctrl.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toBe(0);
  });

  it('signal 透传给 describer；describer 吞掉中止后桥层仍按取消收尾', async () => {
    const png = pngPath();
    const ctrl = new AbortController();
    let received: AbortSignal | undefined;
    const svc: ImageDescriber = {
      async describeImagePath(_path, opts) {
        received = opts?.signal;
        // 模拟不响应 abort 的旧实现：忽略 signal 正常返回。
        await new Promise((r) => setTimeout(r, 10));
        return 'desc';
      },
    };
    const p = transcribeForModel(
      cfg({ enabled: true }),
      'codex',
      'deepseek-v4-flash',
      '看图',
      [png],
      svc,
      undefined,
      undefined,
      ctrl.signal,
    );
    ctrl.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(received).toBe(ctrl.signal);
  });
});

// ------------------------------------------------------------ 历史图片收集

function userMsg(attachments: string[] | undefined, text = 'hi'): UnifiedMessage {
  return { kind: 'user', id: `m-${Math.random()}`, turnId: -1, text, attachments, createdAt: Date.now() };
}

describe('collectImagePaths', () => {
  it('只收集 user 消息的白名单图片，去重且保持首次出现顺序', () => {
    const png1 = pngPath();
    const png2 = pngPath();
    const txt = txtPath();
    const messages: UnifiedMessage[] = [
      userMsg([png1, txt]),
      { kind: 'text', id: 't1', turnId: 1, text: 'ok', streaming: false, createdAt: Date.now() },
      userMsg([png2, png1]), // 重复引用同一张图
      userMsg(undefined),
    ];
    expect(collectImagePaths(messages)).toEqual([png1, png2]);
  });

  it('bmp 等非白名单格式不入转写', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vision-bridge-'));
    const bmp = join(dir, 'shot.bmp');
    writeFileSync(bmp, 'BM');
    expect(collectImagePaths([userMsg([bmp])])).toEqual([]);
  });

  it('无附件 / 空历史 = 空数组', () => {
    expect(collectImagePaths([])).toEqual([]);
    expect(collectImagePaths([userMsg(undefined)])).toEqual([]);
  });
});

// ------------------------------------------------------------ 历史图片批量转写

describe('transcribeHistoryImages', () => {
  it('未命中引擎/模型 = 空 map（零网络，种子维持路径渲染）', async () => {
    const png = pngPath();
    let calls = 0;
    const svc: ImageDescriber = {
      async describeImagePath() {
        calls++;
        return 'desc';
      },
    };
    const res = await transcribeHistoryImages(cfg({ enabled: true }), 'kimi', 'kimi-k3', [png], svc);
    expect(res.size).toBe(0);
    expect(calls).toBe(0);
  });

  it('命中：全部转写为 {ok:true} 描述，顺序保持', async () => {
    const a = pngPath();
    const b = pngPath();
    const svc: ImageDescriber = {
      async describeImagePath(path) {
        return `描述：${path.split(/[\\/]/).pop()}`;
      },
    };
    const res = await transcribeHistoryImages(cfg({ enabled: true }), 'codex', 'deepseek-v4-flash', [a, b], svc);
    expect([...res.keys()]).toEqual([a, b]);
    expect(res.get(a)).toEqual({ ok: true, text: expect.stringContaining('描述：') });
    expect(res.get(b)?.ok).toBe(true);
  });

  it('去重：同一路径在输入里出现多次只转一次', async () => {
    const png = pngPath();
    let calls = 0;
    const svc: ImageDescriber = {
      async describeImagePath() {
        calls++;
        return 'desc';
      },
    };
    const res = await transcribeHistoryImages(cfg({ enabled: true }), 'codex', 'deepseek-v4-flash', [png, png, png], svc);
    expect(calls).toBe(1);
    expect(res.size).toBe(1);
  });

  it('失败降级不抛错：{ok:false} + 原因，其余照常转写', async () => {
    const a = pngPath();
    const b = pngPath();
    const svc: ImageDescriber = {
      async describeImagePath(path) {
        if (path === b) throw new Error('API 超时');
        return 'ok desc';
      },
    };
    const res = await transcribeHistoryImages(cfg({ enabled: true }), 'codex', 'deepseek-v4-flash', [a, b], svc);
    expect(res.get(a)).toEqual({ ok: true, text: 'ok desc' });
    expect(res.get(b)?.ok).toBe(false);
    expect(res.get(b)?.error).toBe('API 超时');
  });

  it('总开关关 = 空 map 零网络', async () => {
    const png = pngPath();
    let calls = 0;
    const svc: ImageDescriber = {
      async describeImagePath() {
        calls++;
        return 'desc';
      },
    };
    const res = await transcribeHistoryImages(cfg({ enabled: false }), 'codex', 'deepseek-v4-flash', [png], svc);
    expect(res.size).toBe(0);
    expect(calls).toBe(0);
  });
});
