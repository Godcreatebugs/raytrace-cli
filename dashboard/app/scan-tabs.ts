export type ScanTab = 'files' | 'alerts' | 'activity';

/** Whether the initial scan page shows its tabs, and which opens first.
 * A sandbox without a scan (every local one: the proxy keeps none) still has
 * the fact engine's activity, so it gets the tabs too, opening on that. */
export function scanTabs({ scan, error }: { scan: unknown | null; error: string | null }): { show: boolean; first: ScanTab | null } {
  if (scan) return { show: true, first: 'files' };
  if (error) return { show: true, first: 'activity' };
  return { show: false, first: null };
}
