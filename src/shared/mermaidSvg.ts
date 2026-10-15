/**
 * mermaidSvg — mermaid 渲染产物 SVG 的「独立尺寸化 / 灯箱注入」唯一真源（契约 202）。
 *
 * 双端 MdMermaid 原来各抄一份 standaloneSvg（逐字相同）；放大查看（Lightbox）与
 * PNG/SVG 导出都需要同一份归一化逻辑，故下沉到 @shared，两端只保留 import。
 * 本文件零平台依赖、零 import：bgColor 等主题相关取值由调用方算好传入。
 */

/** 归一化根 svg 为独立尺寸（去响应式 width/style，按 viewBox 显式定尺寸），
 *  否则 <img> 按 width=100%/max-width 解析，光栅化尺寸不可控。 */
export function standaloneSvg(svg: string): { text: string; width: number; height: number } {
  const vb = /viewBox="\S+\s+\S+\s+(\S+)\s+(\S+)"/.exec(svg);
  const width = Math.ceil(parseFloat(vb?.[1] ?? '800'));
  const height = Math.ceil(vb ? parseFloat(vb[2] ?? '600') : 600);
  const text = svg.replace(/<svg([^>]*)>/, (_m, attrs: string) => {
    const cleaned = attrs.replace(/\s(width|height)="[^"]*"/g, '').replace(/\sstyle="[^"]*"/g, '');
    return `<svg${cleaned} width="${width}" height="${height}">`;
  });
  return { text, width, height };
}

/**
 * mermaid SVG → 灯箱 <img> 的 data URL。
 * mermaid 输出是透明底：移动端灯箱是黑色遮罩，浅色主题的深色文字直接不可读；
 * 故在根 svg 下先注入一块与卡片一致的底色矩形（--bg-panel，调用方按当前主题
 * 取计算值传入），再整体 encode。rect 紧跟开标签 = 垫在所有图形之下。
 */
export function mermaidLightboxDataUrl(svg: string, bgColor: string): string {
  const { text } = standaloneSvg(svg);
  // 底色来自 CSS 变量计算值，剥掉引号/尖括号防注入断属性。
  const fill = bgColor.replace(/["<>]/g, '').trim() || '#ffffff';
  const withBg = text.replace(/<svg([^>]*)>/, (m) => `${m}<rect width="100%" height="100%" fill="${fill}"/>`);
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(withBg)}`;
}
