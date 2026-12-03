// Only recognize explicit, completed claims with a quoted path. A missing
// observation is not proof that a file was unchanged, so callers should label
// these as unverified rather than false.
export function fileEditClaims(text) {
  if (typeof text !== 'string') return [];
  const claims = [];
  const pattern = /(?:^|[.!?\n]\s*)(?:I\s+|we\s+)?(?:updated|edited|modified|changed)\s+(?:the\s+file\s+)?`([^`\n]+)`/gi;
  for (const match of text.matchAll(pattern)) {
    const path = match[1];
    if (!/^[\w./-]+$/.test(path) || path.startsWith('/') || path.split('/').includes('..') || !path.includes('.')) continue;
    claims.push(path.replace(/^\.\//, ''));
  }
  return [...new Set(claims)];
}

export function checkFileClaims(text, snapshots) {
  const known = snapshots.filter(Boolean);
  // Without any snapshots we have no evidence to compare against.
  if (!known.length) return [];
  const files = new Set(known.flatMap((snapshot) => (snapshot.changes ?? []).map((change) => String(change.path ?? '').replace(/^\.\//, ''))));
  return fileEditClaims(text).filter((path) => !files.has(path)).map((path) => ({ path, observedSnapshots: known.length }));
}
