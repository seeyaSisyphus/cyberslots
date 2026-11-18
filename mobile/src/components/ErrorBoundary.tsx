/**
 * ErrorBoundary — 移动端 PWA 最后一道防线。
 *
 * 页面组件一旦渲染崩溃，不再让 React 卸载整棵应用导致黑屏/白屏，
 * 而是降级为可读的错误卡片，并把错误信息打到 console 供排查。
 */
import { Component, type ReactNode } from 'react';

import { translate } from '../i18n';
import { recordError } from '../log/bootTrace';
import { mlog } from '../log/logger';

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
    // 同时进两处：bootTrace 面包屑（供下次启动分类带出上下文）+ mlog（连上后回传桌面）。
    recordError('boundary', error);
    mlog.error('ui.error', 'component crash boundary hit', {
      message: error.message,
      componentStack: info.componentStack ?? undefined,
    }, error);
  }

  override render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-3 bg-bg px-8 text-center">
          <div className="text-sm font-semibold" style={{ color: 'var(--ink)' }}>
            {translate('pageCrashTitle')}
          </div>
          <pre className="max-h-48 max-w-2xl overflow-auto whitespace-pre-wrap break-all rounded-lg border border-line bg-bg-panel px-4 py-3 font-mono text-[12px] text-ink-soft">
            {this.state.error.message || translate('unknownError')}
          </pre>
          <button
            onClick={() => {
              this.setState({ error: null });
              location.hash = '#home';
            }}
            className="rounded-lg border border-line bg-bg px-4 py-1.5 text-[12px] text-ink-soft"
          >
            {translate('backToHomePage')}
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
