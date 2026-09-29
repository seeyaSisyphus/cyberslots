/**
 * jumpLockSignal — 定位事务（jump lock）的**跨组件**只读信号。
 *
 * 为什么单独成模块而不是留在 SessionPage：滚动容器的程序化写入方不止 SessionPage
 * 一处，消息流里的子组件（如 MdMermaid 图表异步渲染完成后按高度差补偿视口）也会直接
 * 写 `.session-scroll` 的 scrollTop。Chromium 下任何 scrollTop 赋值都会取消在途
 * smooth scroll —— 定位飞行中被这类写入腰斩，正是「只滑一半」的根因。
 *
 * 若把该标志放在 SessionPage 内导出，MdMermaid 就要反向 import 页面模块：
 * SessionPage → TurnParts/StreamItems → MdBody → MdCodeBlock → MdMermaid，
 * 形成循环依赖。故抽成叶子模块（零依赖），由 SessionPage 单向写入、子组件只读。
 *
 * 约定：只有定位事务的建立/释放能改这个值；任何读取方在 true 期间都不得写 scrollTop。
 */
let jumpLockActive = false;

/** 定位事务是否进行中（飞行 / 抗漂移 hold 均算）。 */
export function isJumpLockActive(): boolean {
  return jumpLockActive;
}

/** 仅供 SessionPage 的定位事务调用（beginJump 置 true、cancelJump 置 false）。 */
export function setJumpLockActive(active: boolean): void {
  jumpLockActive = active;
}
