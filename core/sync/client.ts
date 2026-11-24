import { invoke } from '@tauri-apps/api/core';
import { decryptVault, deserializeVault, encryptVault, serializeVault } from '@core/crypto/encryption';
import type { SyncPayload } from './merge';

export interface PeerInfo {
  id: string;
  name: string;
  publicKey: string;
}

export interface OnlinePeer {
  id: string;
  address: string;
  pairing: boolean;
}

export interface SyncStore {
  id: string;
  name: string;
  privateKey: string;
  publicKey: string;
  peers: PeerInfo[];
}

export async function loadSyncStore(vaultId: string, password: string): Promise<SyncStore | null> {
  const raw = await invoke<string | null>('sync_store_read', { vaultId });
  if (!raw) return null;
  const plain = await decryptVault(deserializeVault(raw), password);
  return JSON.parse(new TextDecoder().decode(plain)) as SyncStore;
}

export async function saveSyncStore(vaultId: string, password: string, store: SyncStore): Promise<void> {
  const data = new TextEncoder().encode(JSON.stringify(store)).buffer;
  await invoke('sync_store_write', { vaultId, data: serializeVault(await encryptVault(data, password)) });
}

export async function createSyncStore(deviceId: string): Promise<SyncStore> {
  const [keys, name] = await Promise.all([
    invoke<{ privateKey: string; publicKey: string }>('sync_keygen'),
    invoke<string>('sync_device_name'),
  ]);
  return { id: deviceId, name, ...keys, peers: [] };
}

export function startSync(store: SyncStore): Promise<number> {
  return invoke<number>('sync_start', {
    identityArg: { id: store.id, name: store.name, privateKey: store.privateKey },
    peers: store.peers,
  });
}

export const stopSync = () => invoke('sync_stop');
export const setSyncPeers = (peers: PeerInfo[]) => invoke('sync_set_peers', { peers });
export const syncNow = () => invoke('sync_now');
export const offerPairing = () => invoke<string>('sync_pair_offer');
export const cancelPairing = () => invoke('sync_pair_cancel');
export const joinPairing = (code: string) => invoke<PeerInfo>('sync_pair_join', { code });

export function publishPayload(payload: SyncPayload): Promise<unknown> {
  return invoke('sync_set_payload', { payload: JSON.stringify(payload) });
}

export function parsePayload(text: string): SyncPayload | null {
  try {
    const p = JSON.parse(text) as Partial<SyncPayload>;
    if (!Array.isArray(p.items) || !Array.isArray(p.trash) || !Array.isArray(p.tombstones)) return null;
    const validItem = (i: unknown) => !!i && typeof (i as { id?: unknown }).id === 'string';
    if (!p.items.every(validItem) || !p.trash.every(d => validItem((d as { item?: unknown })?.item))) return null;
    if (!p.tombstones.every(t => typeof t?.id === 'string' && typeof t?.rev?.t === 'number')) return null;
    return p as SyncPayload;
  } catch {
    return null;
  }
}
