import { describe, expect, it } from 'vitest';
import {
  alignment,
  bboxToPixels,
  compressedSize,
  distance,
  imageToScreenScale,
  mapCenterToScreen,
  mapCompressedToOriginal,
  parseBboxJson,
} from './measure';

describe('parseBboxJson', () => {
  it('角点格式 [x0,y0,x1,y1]（0-1000）', () => {
    const el = parseBboxJson('{"elements":[{"label":"btn","bbox":[100,200,300,400]}]}');
    expect(el).not.toBeNull();
    expect(el![0]).toEqual({ label: 'btn', bbox: { x: 100, y: 200, w: 200, h: 200 } });
  });

  it('0-1 系自动 ×1000', () => {
    const el = parseBboxJson('{"elements":[{"label":"btn","bbox":[0.1,0.2,0.3,0.4]}]}');
    expect(el![0]!.bbox).toEqual({ x: 100, y: 200, w: 200, h: 200 });
  });

  it('markdown 围栏剥离', () => {
    const el = parseBboxJson('```json\n{"elements":[{"label":"a","bbox":[0,0,100,100]}]}\n```');
    expect(el![0]!.label).toBe('a');
  });

  it('对象形态 {x,y,width,height}', () => {
    const el = parseBboxJson('{"elements":[{"label":"a","bbox":{"x":10,"y":20,"width":30,"height":40}}]}');
    expect(el![0]!.bbox).toEqual({ x: 10, y:20, w:30, h:40 });
  });

  it('对象形态 {x,y,w,h}', () => {
    const el = parseBboxJson('{"elements":[{"label":"a","bbox":{"x":1,"y":2,"w":3,"h":4}}]}');
    expect(el![0]!.bbox).toEqual({ x: 1, y:2, w:3, h:4 });
  });

  it('非 JSON / 无 elements 返回 null', () => {
    expect(parseBboxJson('好的，这是描述文字')).toBeNull();
    expect(parseBboxJson('')).toBeNull();
    expect(parseBboxJson('{"foo":1}')).toBeNull();
  });

  it('部分非法元素丢弃，保留合法', () => {
    const el = parseBboxJson(
      '{"elements":[{"label":"ok","bbox":[0,0,100,100]},{"label":"bad","bbox":[0,0,0,0]}]}',
    );
    expect(el!.length).toBe(1);
    expect(el![0]!.label).toBe('ok');
  });

  it('多余文本前缀也能定位 JSON', () => {
    const el = parseBboxJson('好的，识别结果如下：{"elements":[{"label":"a","bbox":[10,10,50,50]}]}');
    expect(el![0]!.label).toBe('a');
  });
});

describe('bboxToPixels / mapCompressedToOriginal', () => {
  it('0-1000 → 像素四舍五入', () => {
    expect(bboxToPixels({ x: 250, y: 500, w: 500, h: 250 }, 1000, 1000)).toEqual({
      x: 250, y: 500, width: 500, height: 250,
    });
  });

  it('clip 到图内', () => {
    const r = bboxToPixels({ x: 900, y: 900, w: 500, h: 500 }, 1000, 1000);
    expect(r.width).toBe(100);
    expect(r.height).toBe(100);
  });

  it('等比投影回原始图', () => {
    const r = mapCompressedToOriginal({ x: 100, y: 50, width: 200, height: 100 }, 1024, 512, 2048, 1024);
    expect(r).toEqual({ x: 200, y: 100, width: 400, height: 200 });
  });
});

describe('distance', () => {
  it('水平相邻的 horizontalGap', () => {
    const r = distance(
      { x: 0, y: 0, width: 100, height: 50 },
      { x: 150, y: 0, width: 100, height: 50 },
    );
    expect(r.horizontalGap).toBe(50);
    expect(r.verticalGap).toBeNull(); // 垂直重叠
    expect(r.dx).toBe(150); // b 中心 200 − a 中心 50
    expect(r.dy).toBe(0);
    expect(r.euclidean).toBe(150);
  });

  it('重叠时 gap 为 null', () => {
    const r = distance(
      { x: 0, y: 0, width: 100, height: 50 },
      { x: 50, y: 0, width: 100, height: 50 },
    );
    expect(r.horizontalGap).toBeNull();
  });
});

describe('alignment', () => {
  it('完全重叠 = center/middle', () => {
    const r = alignment({ x: 0, y: 0, width: 100, height: 100 }, { x: 0, y: 0, width: 100, height: 100 });
    expect(r.h).toBe('center');
    expect(r.v).toBe('middle');
  });

  it('左对齐（宽度不同、垂直错开）', () => {
    const r = alignment({ x: 0, y: 0, width: 100, height: 100 }, { x: 0, y: 200, width: 200, height: 100 });
    expect(r.h).toBe('left');
    expect(r.v).toBe('none');
  });

  it('偏移超阈值 = none', () => {
    const r = alignment({ x: 0, y: 0, width: 100, height: 100 }, { x: 50, y: 0, width: 100, height: 100 }, 2);
    expect(r.h).toBe('none');
  });
});

describe('compressedSize（镜像 maybeCompress）', () => {
  it('≤maxSide 原样', () => {
    expect(compressedSize(2048, 1024, 2048)).toEqual({ w: 2048, h: 1024 });
  });
  it('超出等比缩放', () => {
    expect(compressedSize(4000, 2000, 2048)).toEqual({ w: 2048, h: 1024 });
  });
});

describe('imageToScreenScale / mapCenterToScreen', () => {
  it('同宽高比返回正确 scale', () => {
    expect(imageToScreenScale(1920, 1080, 2560, 1440)).toEqual({ scaleX: 2560 / 1920, scaleY: 1440 / 1080 });
  });
  it('宽高比不匹配返回 null', () => {
    expect(imageToScreenScale(1920, 1080, 1000, 1000)).toBeNull();
  });
  it('mapCenterToScreen 四舍五入', () => {
    expect(mapCenterToScreen({ x: 100, y: 200 }, { scaleX: 2, scaleY: 3 })).toEqual({ x: 200, y: 600 });
  });
});
