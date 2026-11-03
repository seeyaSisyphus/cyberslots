/** 全局搜索的临时返场身份；只在当前运行期保留，重开原会话时可恢复组件现场。 */
let returnSessionId: string | null = null;

export function retainSearchReturn(sessionId: string): void {
  returnSessionId = sessionId;
}

export function clearSearchReturn(): void {
  returnSessionId = null;
}

export function canRestoreSearchReturn(sessionId: string | null): boolean {
  return returnSessionId !== null && returnSessionId === sessionId;
}
