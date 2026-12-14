/** The owner's list of what the additional users did, cut into visits. */
export interface Activity { id: string; memberId: string; member: string; kind: string; label: string; group: 'access' | 'views' | 'changes'; lines: string[]; txnId: string | null; device: string | null; at: string }
export interface Visit { key: string; memberId: string; member: string; devices: string[]; from: string; to: string; items: Activity[] }

const GAP_MS = 30 * 60_000;

/** `items`: newest first. A visit ends when its user does nothing for half an hour. Two users at once are two visits. */
export function visitsOf(items: Activity[]): Visit[] {
  const out: Visit[] = [];
  const current = new Map<string, Visit>();
  for (const a of items) {
    let v = current.get(a.memberId);
    if (!v || Date.parse(v.from) - Date.parse(a.at) > GAP_MS) {
      v = { key: a.id, memberId: a.memberId, member: a.member, devices: [], from: a.at, to: a.at, items: [] };
      current.set(a.memberId, v);
      out.push(v);
    }
    v.from = a.at;
    v.items.push(a);
    if (a.device && !v.devices.includes(a.device)) v.devices.push(a.device);
  }
  return out;
}
