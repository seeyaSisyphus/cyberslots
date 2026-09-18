/**
 * jsdom 未随包提供类型声明（仓内唯一使用点是 `annotationLayer.test.ts`）。
 * 只声明用到的**最小表面**，避免为一处测试引入 `@types/jsdom` 依赖。
 */
declare module 'jsdom' {
  export class JSDOM {
    constructor(html?: string, options?: {
      runScripts?: 'outside-only' | 'dangerously';
      pretendToBeVisual?: boolean;
    });
    readonly window: any;
  }
}
