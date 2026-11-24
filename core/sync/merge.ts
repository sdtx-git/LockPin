import type { DeletedItem, VaultData, VaultItem } from '@core/vault/types';
import { compareRev, maxRev, ZERO_REV, HybridClock } from './hlc';
import type { Rev } from './hlc';

export interface Tombstone {
  id: string;
  rev: Rev;
}

type Location = 'active' | 'trash';

interface Entry {
  location: Location;
  item: VaultItem;
  deletedAt?: string;
}

export interface SyncPayload {
  items: VaultItem[];
  trash: DeletedItem[];
  tombstones: Tombstone[];
}

export interface MergeReport {
  received: number;
  movedToTrash: string[];
  erased: string[];
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>)
      .filter(k => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map(k => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function contentOf(item: VaultItem): Omit<VaultItem, 'rev' | 'attachments'> {
  const { rev: _rev, attachments: _attachments, ...content } = item;
  return content;
}

function signature(entry: Entry): string {
  return `${entry.location}|${entry.deletedAt ?? ''}|${stable(contentOf(entry.item))}`;
}

function entriesOf(vault: Pick<VaultData, 'items' | 'trash'>): Map<string, Entry> {
  const map = new Map<string, Entry>();
  for (const item of vault.items) map.set(item.id, { location: 'active', item });
  for (const d of vault.trash ?? []) map.set(d.item.id, { location: 'trash', item: d.item, deletedAt: d.deletedAt });
  return map;
}

function rebuild(entries: Iterable<Entry>, tombstones: Tombstone[]): Pick<VaultData, 'items' | 'trash' | 'tombstones'> {
  const items: VaultItem[] = [];
  const trash: DeletedItem[] = [];
  for (const e of entries) {
    if (e.location === 'active') items.push(e.item);
    else trash.push({ item: e.item, deletedAt: e.deletedAt ?? new Date(e.item.rev?.t ?? 0).toISOString() });
  }
  return { items, trash, tombstones };
}

export function latestRev(vault: Pick<VaultData, 'items' | 'trash' | 'tombstones'>): Rev {
  let rev = ZERO_REV;
  for (const i of vault.items) rev = maxRev(rev, i.rev);
  for (const d of vault.trash ?? []) rev = maxRev(rev, d.item.rev);
  for (const t of vault.tombstones ?? []) rev = maxRev(rev, t.rev);
  return rev;
}

export function stampRevisions(prev: VaultData | null, next: VaultData, clock: HybridClock): VaultData {
  const before = prev ? entriesOf(prev) : new Map<string, Entry>();
  const after = entriesOf(next);
  const tombstones = [...(next.tombstones ?? prev?.tombstones ?? [])];
  const buried = new Set(tombstones.map(t => t.id));
  let changed = false;

  for (const [id, entry] of after) {
    const old = before.get(id);
    if (buried.has(id)) {
      buried.delete(id);
      tombstones.splice(tombstones.findIndex(t => t.id === id), 1);
      changed = true;
    }
    if (old && old.item.rev && compareRev(entry.item.rev, old.item.rev) === 0 && signature(old) === signature(entry)) continue;
    const arrived = entry.item.rev && (old ? compareRev(entry.item.rev, old.item.rev) > 0 : true);
    if (arrived) { clock.observe(entry.item.rev!); continue; }
    entry.item = { ...entry.item, rev: clock.tick() };
    changed = true;
  }

  for (const id of before.keys()) {
    if (!after.has(id) && !buried.has(id)) {
      tombstones.push({ id, rev: clock.tick() });
      buried.add(id);
      changed = true;
    }
  }

  if (!changed && next.tombstones) return next;
  return { ...next, ...rebuild(after.values(), tombstones) };
}

export function toPayload(vault: VaultData): SyncPayload {
  const strip = (item: VaultItem): VaultItem => {
    const { attachments: _attachments, ...rest } = item;
    return rest as VaultItem;
  };
  return {
    items: vault.items.map(strip),
    trash: (vault.trash ?? []).map(d => ({ ...d, item: strip(d.item) })),
    tombstones: vault.tombstones ?? [],
  };
}

export function mergeVault(local: VaultData, remote: SyncPayload, clock: HybridClock): { vault: VaultData; report: MergeReport } {
  const mine = entriesOf(local);
  const theirs = entriesOf(remote);
  const graves = new Map<string, Tombstone>();
  for (const t of [...(local.tombstones ?? []), ...remote.tombstones]) {
    const cur = graves.get(t.id);
    if (!cur || compareRev(t.rev, cur.rev) > 0) graves.set(t.id, t);
  }

  const report: MergeReport = { received: 0, movedToTrash: [], erased: [] };
  const result = new Map<string, Entry>(mine);

  for (const [id, entry] of theirs) {
    clock.observe(entry.item.rev ?? ZERO_REV);
    const cur = mine.get(id);
    if (cur && compareRev(entry.item.rev, cur.item.rev) <= 0) continue;
    const attachments = cur?.item.attachments;
    result.set(id, { ...entry, item: { ...entry.item, ...(attachments ? { attachments } : {}) } });
    report.received++;
    if (cur?.location === 'active' && entry.location === 'trash') report.movedToTrash.push(cur.item.title);
  }

  for (const [id, grave] of graves) {
    clock.observe(grave.rev);
    const cur = result.get(id);
    if (!cur) continue;
    if (compareRev(grave.rev, cur.item.rev) > 0) {
      if (mine.has(id)) report.erased.push(cur.item.title);
      result.delete(id);
    } else {
      graves.delete(id);
    }
  }

  const merged = rebuild(result.values(), [...graves.values()]);
  return { vault: { ...local, ...merged }, report };
}
