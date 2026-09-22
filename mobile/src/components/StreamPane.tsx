import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { renderItemHeadId, renderItemKey } from '../pages/messageWindow';
import { BackToBottom } from './BackToBottom';
import { RenderItemNode, type buildRenderItems, type StreamRenderContext } from './StreamItems';

/** 赛马与子代理共用的只读消息阅读区；数据获取和审批由调用方负责。 */
export function StreamPane({
  items, ctx, scrollKey, initialPosition = 'bottom', before, after, empty,
  className = 'min-h-0 flex-1', style,
  showBackToBottom = true,
}: {
  items: ReturnType<typeof buildRenderItems>;
  ctx: StreamRenderContext;
  scrollKey: string;
  initialPosition?: 'top' | 'bottom';
  before?: ReactNode;
  /** 流末尾附加块（随内容滚动，不占常驻空间）：子代理「结果摘要」等收尾段。 */
  after?: ReactNode;
  empty?: ReactNode;
  className?: string;
  style?: CSSProperties;
  /** 是否启用回到底部悬浮圆钮（默认 true；内嵌限高卡片传 false 避免双重悬浮按钮混淆）。 */
  showBackToBottom?: boolean;
}): JSX.Element {
  const bodyRef = useRef<HTMLDivElement>(null);
  const pinRef = useRef(initialPosition === 'bottom');
  const keyRef = useRef<string>();
  const [atBottom, setAtBottom] = useState(true);
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    if (keyRef.current !== scrollKey) {
      keyRef.current = scrollKey;
      pinRef.current = initialPosition === 'bottom';
      el.scrollTop = pinRef.current ? el.scrollHeight : 0;
    } else if (pinRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 48);
  }, [items, scrollKey, initialPosition]);
  return (
    <div className={`relative flex flex-col ${className}`} style={style}>
      <div
        ref={bodyRef}
        data-stream-pane
        className="scroll-quiet min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-4 py-3"
        onScroll={(e) => {
          const el = e.currentTarget;
          const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          // 位置事实驱动：到底即恢复跟随、离底即解除 —— 惯性滚动、拖滚动条、
          // wheel 一次到底等所有通道统一由 onScroll 收敛，无预判缺口。
          pinRef.current = bottom;
          setAtBottom(bottom);
        }}
      >
        {before}
        {items.length ? (
          <div key={scrollKey} className="space-y-2 text-[13px]" style={{ overflowWrap: 'anywhere' }}>
            {items.map((it) => {
              const key = renderItemKey(it);
              return <div key={key} data-msg-id={renderItemHeadId(it) ?? key}><RenderItemNode it={it} ctx={ctx} /></div>;
            })}
          </div>
        ) : empty}
        {after}
      </div>
      {showBackToBottom && (
        <BackToBottom show={!atBottom && items.length > 0} onClick={() => {
          const el = bodyRef.current;
          if (!el) return;
          pinRef.current = true;
          el.scrollTop = el.scrollHeight;
          setAtBottom(true);
        }} />
      )}
    </div>
  );
}
