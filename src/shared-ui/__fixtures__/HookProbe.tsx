/**
 * HookProbe — shared-ui React 单例探针（仅测试用，不参与生产构建）。
 *
 * 为什么需要它：shared-ui 位于仓库根，桌面与手机端各自持有一份 react/react-dom
 * 副本。若构建或测试解析出两份 React，本组件的 `useState` 会拿到另一份 React 的
 * dispatcher（为 null），点击时抛 invalid hook call 或计数不递增。移动端
 * `sharedUiReactSingleton.test.tsx` 用 `mobile/node_modules/react-dom/client` 渲染
 * 本组件并点击断言递增，从而证明 `resolve.dedupe` 接线真的生效（契约 202）。
 */
import { useState } from 'react';

export function HookProbe(): JSX.Element {
  const [count, setCount] = useState(0);
  return (
    <button type="button" data-testid="hook-probe" onClick={() => setCount((n) => n + 1)}>
      {count}
    </button>
  );
}
