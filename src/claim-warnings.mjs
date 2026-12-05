/** Preserve claim warnings in exports without treating missing evidence as proof. */
export function claimWarnings(trace) {
  const flags = (trace.claimFlags ?? []).filter((flag) => typeof flag?.summary === 'string')
    .map((flag) => ({ kind: flag.kind, summary: flag.summary, exchange_id: flag.exchange_id ?? null, output_index: flag.output_index ?? null }));
  const files = (trace.events ?? []).flatMap((event) => (event.fileClaims ?? []).map((claim) => ({
    kind: 'file', summary: `Claimed an edit to ${claim.path}, but no matching change was recorded.`,
    exchange_id: event.exchange_id ?? null, output_index: event.output_index ?? null,
  })));
  return [...flags, ...files];
}
