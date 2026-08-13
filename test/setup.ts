/**
 * vitest 全局 setup：渲染层组件测试（react-dom act）需要该标志，
 * 否则 react-dom/client 的 act(...) 每次调用都打
 * "The current testing environment is not configured to support act(...)"。
 * node 环境下 main 进程纯函数测试不受影响（不调用 act）。
 */
// @ts-expect-error React 18 全局标志未入 @types/react 类型
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
