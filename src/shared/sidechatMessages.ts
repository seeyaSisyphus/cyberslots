export function hasSubstantiveSidechatMessages(
  messages: ReadonlyArray<{ readonly kind: string; readonly entries?: ReadonlyArray<unknown> }>,
): boolean {
  return messages.some(
    (m) => m.kind !== 'system' && (m.kind !== 'plan' || (Array.isArray(m.entries) && m.entries.length > 0)),
  );
}

export function sidechatPromoteFingerprint(
  messages: ReadonlyArray<{
    readonly kind: string;
    readonly id?: string;
    readonly turnId?: number;
    readonly text?: string;
    readonly streaming?: boolean;
    readonly status?: string;
    readonly entries?: ReadonlyArray<unknown>;
  }>,
): string {
  const substantive = messages.filter(
    (m) => m.kind !== 'system' && (m.kind !== 'plan' || (Array.isArray(m.entries) && m.entries.length > 0)),
  );
  if (substantive.length === 0) return '0';
  const last = substantive[substantive.length - 1]!;
  let hash = 0x811c9dc5;
  const mix = (s: string): void => {
    for (let i = 0; i < s.length; i += 1) {
      hash ^= s.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
  };
  for (const m of substantive) {
    mix(
      `${m.kind}:${m.id ?? ''}:${m.turnId ?? ''}:${m.status ?? ''}:${m.streaming ? 1 : 0}:${m.entries?.length ?? 0}:${m.text?.length ?? 0}:${m.text ?? ''}|`,
    );
  }
  return `${substantive.length}:${last.id ?? ''}:${(hash >>> 0).toString(16)}`;
}
