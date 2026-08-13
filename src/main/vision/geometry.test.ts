/**
 * vision geometry 纯函数单测：分块网格、位置名、region 解析与像素换算。
 */

import { describe, expect, it } from 'vitest';
import {
  blockGrid,
  blockPositionName,
  blockPromptPrefix,
  MAX_BLOCK_CELLS,
  parseRegion,
  regionToPixels,
} from './geometry';

describe('blockGrid', () => {
  it('小图不分块（1×1 → null）', () => {
    expect(blockGrid(800, 600, 1024)).toBeNull();
    expect(blockGrid(1024, 1024, 1024)).toBeNull();
    expect(blockGrid(500, 2000, 1024)).not.toBeNull(); // 长图仍分
  });

  it('正方形大图按边长等分（2048 → 2×2）', () => {
    expect(blockGrid(2048, 2048, 1024)).toEqual({ cols: 2, rows: 2 });
  });

  it('横向图纵向不浪费（2:1 → 2×1）', () => {
    expect(blockGrid(2048, 1024, 1024)).toEqual({ cols: 2, rows: 1 });
  });

  it('超长截图仅纵向切（1000×5000 → 1×5）', () => {
    expect(blockGrid(1000, 5000, 1024)).toEqual({ cols: 1, rows: 5 });
  });

  it('块数封顶 MAX_BLOCK_CELLS（不超 9）', () => {
    const g = blockGrid(5000, 5000, 1024)!;
    expect(g.cols * g.rows).toBeLessThanOrEqual(MAX_BLOCK_CELLS);
    const g2 = blockGrid(3000, 3000, 1024)!;
    expect(g2.cols * g2.rows).toBeLessThanOrEqual(MAX_BLOCK_CELLS);
  });

  it('非法输入返回 null', () => {
    expect(blockGrid(0, 100, 100)).toBeNull();
    expect(blockGrid(100, 0, 100)).toBeNull();
    expect(blockGrid(-5, 100, 100)).toBeNull();
    expect(blockGrid(100, 100, 0)).toBeNull();
  });
});

describe('blockPositionName / blockPromptPrefix', () => {
  it('2×2 四角命名', () => {
    expect(blockPositionName(0, 0, 2, 2)).toBe('左上');
    expect(blockPositionName(1, 0, 2, 2)).toBe('右上');
    expect(blockPositionName(0, 1, 2, 2)).toBe('左下');
    expect(blockPositionName(1, 1, 2, 2)).toBe('右下');
  });

  it('2×1 只有左右', () => {
    expect(blockPositionName(0, 0, 2, 1)).toBe('左');
    expect(blockPositionName(1, 0, 2, 1)).toBe('右');
  });

  it('1×3 只有上中下', () => {
    expect(blockPositionName(0, 0, 1, 3)).toBe('上');
    expect(blockPositionName(0, 1, 1, 3)).toBe('中');
    expect(blockPositionName(0, 2, 1, 3)).toBe('下');
  });

  it('prompt 前缀含位置与坐标', () => {
    const p = blockPromptPrefix(1, 2, 2);
    expect(p).toContain('2/4');
    expect(p).toContain('右上');
    expect(p).toContain('行1/2，列2/2');
  });
});

describe('parseRegion', () => {
  it('解析百分比坐标（可省 %，容忍分隔符）', () => {
    expect(parseRegion('40,20,30,50')).toEqual({ x: 40, y: 20, w: 30, h: 50 });
    expect(parseRegion('40%,20%,30%,50%')).toEqual({ x: 40, y: 20, w: 30, h: 50 });
    expect(parseRegion('40, 20;30,50')).toBeNull(); // 非法分隔符
  });

  it('越界自动截断到图内', () => {
    const r = parseRegion('80,80,30,50')!;
    expect(r.x).toBe(80);
    expect(r.w).toBeLessThanOrEqual(20); // x+w 截断到 100
    const r2 = parseRegion('-10,120,20,30')!;
    expect(r2.x).toBe(0);
    expect(r2.y).toBe(100);
  });

  it('缺省 / 非法 / 非正尺寸返回 null', () => {
    expect(parseRegion('')).toBeNull();
    expect(parseRegion('   ')).toBeNull();
    expect(parseRegion('1,2,3')).toBeNull();
    expect(parseRegion('a,b,c,d')).toBeNull();
    expect(parseRegion('10,10,0,20')).toBeNull();
    expect(parseRegion('10,10,20,0')).toBeNull();
  });
});

describe('regionToPixels', () => {
  it('百分比换算像素并 clip', () => {
    expect(regionToPixels({ x: 50, y: 0, w: 50, h: 100 }, 1000, 800)).toEqual({
      x: 500,
      y: 0,
      width: 500,
      height: 800,
    });
    const clipped = regionToPixels({ x: 95, y: 0, w: 50, h: 100 }, 1000, 800);
    expect(clipped.width).toBe(50); // 1000-950
  });
});
