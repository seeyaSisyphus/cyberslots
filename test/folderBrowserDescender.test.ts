import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';

describe('FolderBrowserModal 桌面端网格模式文字 descender 下伸部安全守卫', () => {
  const filePath = resolve(__dirname, '../src/renderer/src/components/FolderBrowserModal.tsx');
  const source = readFileSync(filePath, 'utf8');

  it('网格模式文件夹名称必须使用 safe line-height (leading-normal) 与 pb-0.5 底部缓冲，严禁使用 leading-tight 或 leading-none', () => {
    // 提取网格视图中渲染文件夹名称的 DOM 节点类名
    const match = source.match(/<div className="([^"]*line-clamp-2[^"]*)">\s*\{d\.name\}\s*<\/div>/);
    expect(match, '未在 FolderBrowserModal 中匹配到网格文件夹名称节点').toBeTruthy();

    const className = match![1];
    const tokens = className.split(/\s+/);

    // 严禁包含导致 descender 物理截断的紧凑行高
    expect(tokens).not.toContain('leading-tight');
    expect(tokens).not.toContain('leading-none');

    // 必须包含安全行高与底部缓冲，防止西文字符 g/j/p/q/y 下伸部被 line-clamp-2 的 overflow:hidden 切断
    expect(tokens).toContain('leading-normal');
    expect(tokens).toContain('pb-0.5');
  });

  it('网格卡片容器内部行距与下钻按钮布局结构完整', () => {
    expect(source).toContain('viewMode === \'grid\'');
    expect(source).toContain('line-clamp-2 break-all text-[12px] font-medium leading-normal pb-0.5 text-ink');
  });
});
