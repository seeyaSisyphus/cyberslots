/**
 * ErrorBoundary — 移动端 PWA 最后一道防线。
 *
 * 页面组件一旦渲染崩溃，不再让 React 卸载整棵应用导致黑屏/白屏，
 * 而是降级为可读的错误卡片，并把错误信息打到 console 供排查。
 */
import { Component, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export default class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidCatch(error: Error, info: { componentStack?: string | null }): void {
    // PWA 没有桌面 rlog，先至少留到浏览器 console / 远程调试。
    console.error('[mobile:ui.error] component crash boundary hit', {
      message: error.message,
      stack: error.stack,
      componentStack: info.componentStack ?? undefined,
    });
  }

  override render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-3 bg-bg px-8 text-center">
          <div className="text-sm font-semibold" style={{ color: 'var(--ink)' }}>
            页面显示异常
          </div>
          <pre className="max-h-48 max-w-2xl overflow-auto whitespace-pre-wrap break-all rounded-lg border border-line bg-bg-panel px-4 py-3 font-mono text-[12px] text-ink-soft">
            {this.state.error.message || '未知错误'}
          </pre>
          <button
            onClick={() => {
              this.setState({ error: null });
              location.hash = '#home';
            }}
            className="rounded-lg border border-line bg-bg px-4 py-1.5 text-[12px] text-ink-soft"
          >
            返回首页
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
