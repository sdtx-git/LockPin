import { describe, it, expect } from 'vitest';
import { HybridClock, compareRev } from './hlc';
import { mergeVault, stampRevisions, toPayload, latestRev } from './merge';
import type { VaultData, VaultItem } from '@core/vault/types';

let wall = 1_000;
const tickWall = () => (wall += 10);

function clock(node: string, vault?: VaultData) {
  return new HybridClock(node, vault ? latestRev(vault) : undefined, () => wall);
}

function item(id: string, extra: Partial<VaultItem> = {}): VaultItem {
  return {
    id, type: 'password', title: id, username: 'u', password: 'p', tags: [], favorite: false,
    ownerId: '', collectionIds: [], sharedWith: [], createdAt: 'c', updatedAt: 'u', ...extra,
  };
}

function vault(items: VaultItem[] = []): VaultData {
  return { items, trash: [], collections: [], organizations: [], auditLogs: [], folders: [], version: 1 };
}

function edit(v: VaultData, id: string, changes: Partial<VaultItem>): VaultData {
  return { ...v, items: v.items.map(i => (i.id === id ? { ...i, ...changes } : i)) };
}

function trash(v: VaultData, id: string): VaultData {
  const it = v.items.find(i => i.id === id)!;
  return { ...v, items: v.items.filter(i => i.id !== id), trash: [...v.trash, { item: it, deletedAt: 'd' }] };
}

function erase(v: VaultData, id: string): VaultData {
  return { ...v, items: v.items.filter(i => i.id !== id), trash: v.trash.filter(d => d.item.id !== id) };
}

function titles(v: VaultData) {
  return { active: v.items.map(i => `${i.id}:${i.title}`).sort(), trash: v.trash.map(d => d.item.id).sort() };
}

describe('relógio lógico híbrido', () => {
  it('avança o contador quando o relógio de parede não anda', () => {
    const c = new HybridClock('a', undefined, () => 500);
    const r1 = c.tick();
    const r2 = c.tick();
    expect(r1).toEqual({ t: 500, c: 0, n: 'a' });
    expect(r2).toEqual({ t: 500, c: 1, n: 'a' });
    expect(compareRev(r2, r1)).toBe(1);
  });

  it('não volta no tempo depois de observar uma revisão do futuro', () => {
    const c = new HybridClock('a', undefined, () => 100);
    c.observe({ t: 900, c: 4, n: 'b' });
    expect(c.tick()).toEqual({ t: 900, c: 5, n: 'a' });
  });

  it('desempata pelo id do aparelho', () => {
    expect(compareRev({ t: 1, c: 0, n: 'a' }, { t: 1, c: 0, n: 'b' })).toBe(-1);
  });
});

describe('carimbo de revisões ao salvar', () => {
  it('dá revisão a itens novos, mantém os inalterados e renova os editados', () => {
    const c = clock('a');
    tickWall();
    const v1 = stampRevisions(null, vault([item('x'), item('y')]), c);
    const revY = v1.items.find(i => i.id === 'y')!.rev;
    tickWall();
    const v2 = stampRevisions(v1, edit(v1, 'x', { title: 'novo' }), c);
    expect(v2.items.find(i => i.id === 'y')!.rev).toEqual(revY);
    expect(compareRev(v2.items.find(i => i.id === 'x')!.rev, v1.items.find(i => i.id === 'x')!.rev)).toBe(1);
  });

  it('ignora a ordem das chaves do JSON', () => {
    const c = clock('a');
    const v1 = stampRevisions(null, vault([item('x')]), c);
    const reordered = { ...v1, items: v1.items.map(i => Object.fromEntries(Object.entries(i).reverse()) as unknown as VaultItem) };
    const v2 = stampRevisions(v1, reordered, c);
    expect(v2.items[0].rev).toEqual(v1.items[0].rev);
  });

  it('mover para a lixeira renova a revisão e apagar de vez cria lápide', () => {
    const c = clock('a');
    const v1 = stampRevisions(null, vault([item('x')]), c);
    tickWall();
    const v2 = stampRevisions(v1, trash(v1, 'x'), c);
    expect(compareRev(v2.trash[0].item.rev, v1.items[0].rev)).toBe(1);
    tickWall();
    const v3 = stampRevisions(v2, erase(v2, 'x'), c);
    expect(v3.tombstones).toHaveLength(1);
    expect(v3.tombstones![0].id).toBe('x');
  });

  it('mantém a revisão de itens que chegaram de outro aparelho', () => {
    const a = clock('a');
    const v1 = stampRevisions(null, vault([item('x')]), a);
    const incoming = item('x', { title: 'remoto', rev: { t: 99_999, c: 0, n: 'b' } });
    const v2 = stampRevisions(v1, { ...v1, items: [incoming, item('z', { rev: { t: 99_999, c: 1, n: 'b' } })] }, a);
    expect(v2.items.find(i => i.id === 'x')!.rev).toEqual({ t: 99_999, c: 0, n: 'b' });
    expect(v2.items.find(i => i.id === 'z')!.rev).toEqual({ t: 99_999, c: 1, n: 'b' });
  });
});

function device(node: string, items: VaultItem[]) {
  const c = clock(node);
  return { c, v: stampRevisions(null, vault(items), c) };
}

function sync(a: { c: HybridClock; v: VaultData }, b: { c: HybridClock; v: VaultData }) {
  const ra = mergeVault(a.v, toPayload(b.v), a.c);
  const rb = mergeVault(b.v, toPayload(a.v), b.c);
  a.v = stampRevisions(a.v, ra.vault, a.c);
  b.v = stampRevisions(b.v, rb.vault, b.c);
  return { a: ra.report, b: rb.report };
}

describe('merge entre aparelhos', () => {
  it('converge e não gera revisões novas ao sincronizar de novo', () => {
    tickWall();
    const a = device('a', [item('x'), item('y')]);
    tickWall();
    const b = device('b', [item('z')]);
    sync(a, b);
    expect(titles(a.v)).toEqual(titles(b.v));
    expect(titles(a.v).active).toEqual(['x:x', 'y:y', 'z:z']);
    const before = JSON.stringify(a.v);
    const again = sync(a, b);
    expect(again.a.received + again.b.received).toBe(0);
    expect(JSON.stringify(a.v)).toBe(before);
  });

  it('a edição mais recente vence, nos dois sentidos', () => {
    tickWall();
    const a = device('a', [item('x')]);
    const b = { c: clock('b'), v: a.v };
    tickWall();
    a.v = stampRevisions(a.v, edit(a.v, 'x', { title: 'A' }), a.c);
    tickWall();
    b.v = stampRevisions(b.v, edit(b.v, 'x', { title: 'B' }), b.c);
    sync(a, b);
    expect(a.v.items[0].title).toBe('B');
    expect(b.v.items[0].title).toBe('B');
  });

  it('avisa quando o outro aparelho mandou um item para a lixeira', () => {
    tickWall();
    const a = device('a', [item('x', { title: 'Banco' })]);
    const b = { c: clock('b'), v: a.v };
    tickWall();
    b.v = stampRevisions(b.v, trash(b.v, 'x'), b.c);
    const r = sync(a, b);
    expect(r.a.movedToTrash).toEqual(['Banco']);
    expect(titles(a.v)).toEqual({ active: [], trash: ['x'] });
  });

  it('exclusão definitiva propaga e é avisada', () => {
    tickWall();
    const a = device('a', [item('x', { title: 'Banco' })]);
    const b = { c: clock('b'), v: a.v };
    tickWall();
    b.v = stampRevisions(b.v, erase(b.v, 'x'), b.c);
    const r = sync(a, b);
    expect(r.a.erased).toEqual(['Banco']);
    expect(a.v.items).toHaveLength(0);
    expect(a.v.tombstones?.map(t => t.id)).toEqual(['x']);
  });

  it('edição posterior à exclusão no outro aparelho mantém o item', () => {
    tickWall();
    const a = device('a', [item('x')]);
    const b = { c: clock('b'), v: a.v };
    tickWall();
    b.v = stampRevisions(b.v, erase(b.v, 'x'), b.c);
    tickWall();
    a.v = stampRevisions(a.v, edit(a.v, 'x', { title: 'editado depois' }), a.c);
    sync(a, b);
    expect(titles(a.v).active).toEqual(['x:editado depois']);
    expect(titles(b.v).active).toEqual(['x:editado depois']);
    expect(b.v.tombstones ?? []).toHaveLength(0);
  });

  it('não envia anexos e preserva os anexos locais', () => {
    tickWall();
    const att = { id: 'f', name: 'a.pdf', mimeType: 'application/pdf', size: 1, createdAt: 'c' };
    const a = device('a', [item('x', { attachments: [att] })]);
    expect(toPayload(a.v).items[0].attachments).toBeUndefined();
    const b = { c: clock('b'), v: a.v };
    tickWall();
    b.v = stampRevisions(b.v, edit(b.v, 'x', { title: 'B', attachments: [] }), b.c);
    sync(a, b);
    expect(a.v.items[0]).toMatchObject({ title: 'B', attachments: [att] });
  });
});
