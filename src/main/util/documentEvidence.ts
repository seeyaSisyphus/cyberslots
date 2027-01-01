export interface DocumentNavigationState {
  debugDocumentSeq?: number;
  debugPendingDocumentSeq?: number;
}

export type DocumentScoped<T> = T & { navigationId?: number };

export type SyntheticDocSeqPhase = "begin" | "commit" | "abort";

export interface SyntheticDocumentIdentity {
  documentUrl: string;
  contentHash: string;
}

export function buildSyntheticDocumentIdentity(contentHash: string): SyntheticDocumentIdentity {
  return {
    documentUrl: `html-inject://${contentHash}`,
    contentHash,
  };
}

export function isAboutBlankUrl(url: string | undefined): boolean {
  return typeof url === "string" && /^about:blank$/i.test(url.trim());
}

export function eventNavigationId(tab: DocumentNavigationState): number {
  return tab.debugPendingDocumentSeq ?? tab.debugDocumentSeq ?? 0;
}

export function isPreviousDocument(
  entry: { navigationId?: number },
  currentNavigationId: number | undefined,
): boolean {
  return entry.navigationId !== undefined && currentNavigationId !== undefined && entry.navigationId !== currentNavigationId;
}

export function isCurrentDocumentEntry(
  entry: { navigationId?: number },
  currentNavigationId: number | undefined,
): boolean {
  return !isPreviousDocument(entry, currentNavigationId);
}

export function currentDocumentErrorTexts(
  structured: ReadonlyArray<{ text: string; navigationId?: number }> | undefined,
  legacy: readonly string[],
  currentNavigationId: number | undefined,
): string[] {
  if (!structured?.length) return [...legacy];
  return structured.filter((entry) => isCurrentDocumentEntry(entry, currentNavigationId)).map((entry) => entry.text);
}

export function countCurrentDocumentErrors(
  structured: ReadonlyArray<{ navigationId?: number }> | undefined,
  legacy: readonly unknown[],
  currentNavigationId: number | undefined,
): number {
  if (!structured?.length) return legacy.length;
  return structured.filter((entry) => isCurrentDocumentEntry(entry, currentNavigationId)).length;
}
