import { useCallback, useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import type { VaultData } from '@core/vault/types';
import type { HybridClock } from '@core/sync/hlc';
import { mergeVault, toPayload } from '@core/sync/merge';
import {
  cancelPairing, createSyncStore, joinPairing, loadSyncStore, offerPairing, parsePayload,
  publishPayload, saveSyncStore, setSyncPeers, startSync, stopSync, syncNow,
} from '@core/sync/client';
import type { OnlinePeer, PeerInfo, SyncStore } from '@core/sync/client';

type Notify = (t: { type: 'success' | 'error' | 'warning' | 'info'; title: string; description?: string }) => void;

export interface LanSync {
  running: boolean;
  peers: PeerInfo[];
  online: OnlinePeer[];
  lastSync: Record<string, number>;
  lastError: string | null;
  pairedPeer: PeerInfo | null;
  offer: () => Promise<string>;
  cancelOffer: () => Promise<void>;
  join: (code: string) => Promise<PeerInfo>;
  unpair: (peerId: string) => Promise<void>;
  syncNow: () => Promise<void>;
}

interface Options {
  vault: VaultData | null;
  vaultId: string | null;
  password: string | null;
  deviceId: () => string;
  getVault: () => VaultData | null;
  getClock: () => HybridClock | null;
  onRemote: (vault: VaultData) => void;
  notify: Notify;
}

const PUBLISH_DELAY_MS = 800;
const JOIN_WAIT_MS = 12_000;

function listNames(names: string[]): string {
  return names.length > 3 ? `${names.slice(0, 3).join(', ')} e mais ${names.length - 3}` : names.join(', ');
}

export function useLanSync({ vault, vaultId, password, deviceId, getVault, getClock, onRemote, notify }: Options): LanSync {
  const [running, setRunning] = useState(false);
  const [peers, setPeers] = useState<PeerInfo[]>([]);
  const [online, setOnline] = useState<OnlinePeer[]>([]);
  const [lastSync, setLastSync] = useState<Record<string, number>>({});
  const [lastError, setLastError] = useState<string | null>(null);
  const [pairedPeer, setPairedPeer] = useState<PeerInfo | null>(null);
  const storeRef = useRef<SyncStore | null>(null);
  const runningRef = useRef(false);
  const session = useRef({ vaultId, password });
  const cb = useRef({ deviceId, getVault, getClock, onRemote, notify });
  cb.current = { deviceId, getVault, getClock, onRemote, notify };
  session.current = { vaultId, password };

  const publish = useCallback(async () => {
    const current = cb.current.getVault();
    if (!runningRef.current || !current) return;
    await publishPayload(toPayload(current));
  }, []);

  const persist = useCallback(async (store: SyncStore) => {
    const { vaultId: id, password: pwd } = session.current;
    if (!id || !pwd) throw new Error('Cofre bloqueado');
    await saveSyncStore(id, pwd, store);
    storeRef.current = store;
    setPeers(store.peers);
    if (runningRef.current) await setSyncPeers(store.peers);
  }, []);

  const ensureRunning = useCallback(async () => {
    const { vaultId: id, password: pwd } = session.current;
    if (!id || !pwd) throw new Error('Cofre bloqueado');
    if (!storeRef.current) {
      const store = await createSyncStore(cb.current.deviceId());
      await saveSyncStore(id, pwd, store);
      storeRef.current = store;
    }
    if (!runningRef.current) {
      await startSync(storeRef.current);
      runningRef.current = true;
      setRunning(true);
      await publish();
    }
  }, [publish]);

  const addPeer = useCallback(async (peer: PeerInfo) => {
    const store = storeRef.current;
    if (!store) return;
    await persist({ ...store, peers: [...store.peers.filter(p => p.id !== peer.id), peer] });
  }, [persist]);

  useEffect(() => {
    if (!vaultId || !password) return;
    let cancelled = false;
    loadSyncStore(vaultId, password)
      .then(async store => {
        if (cancelled || !store) return;
        storeRef.current = store;
        setPeers(store.peers);
        if (store.peers.length === 0) return;
        await startSync(store);
        runningRef.current = true;
        setRunning(true);
        await publish();
      })
      .catch(err => cb.current.notify({ type: 'error', title: 'Sincronização não iniciou', description: String(err) }));
    return () => {
      cancelled = true;
      storeRef.current = null;
      if (runningRef.current) void stopSync();
      runningRef.current = false;
      setRunning(false);
      setPeers([]);
      setOnline([]);
      setPairedPeer(null);
    };
  }, [vaultId, password, publish]);

  useEffect(() => {
    if (!running || !vault) return;
    const timer = window.setTimeout(() => {
      void publish().then(() => syncNow()).catch(err => setLastError(String(err)));
    }, PUBLISH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [vault, running, publish]);

  useEffect(() => {
    const unlisten = [
      listen<{ peerId: string; peerName: string; payload: string }>('sync://payload', ({ payload: e }) => {
        const local = cb.current.getVault();
        const clock = cb.current.getClock();
        const remote = parsePayload(e.payload);
        if (!local || !clock) return;
        if (!remote) {
          setLastError(`Dados inválidos recebidos de ${e.peerName}`);
          return;
        }
        const { vault: merged, report } = mergeVault(local, remote, clock);
        setLastSync(prev => ({ ...prev, [e.peerId]: Date.now() }));
        setLastError(null);
        const gravesChanged = (merged.tombstones?.length ?? 0) !== (local.tombstones?.length ?? 0);
        if (report.received === 0 && !gravesChanged) return;
        cb.current.onRemote(merged);
        if (report.erased.length) {
          cb.current.notify({ type: 'warning', title: `${report.erased.length} item(ns) apagado(s) em ${e.peerName}`, description: listNames(report.erased) });
        }
        if (report.movedToTrash.length) {
          cb.current.notify({ type: 'warning', title: `${report.movedToTrash.length} item(ns) enviado(s) à lixeira em ${e.peerName}`, description: listNames(report.movedToTrash) });
        }
      }),
      listen<PeerInfo>('sync://paired', ({ payload: peer }) => {
        setPairedPeer(peer);
        void addPeer(peer).then(() => cb.current.notify({ type: 'success', title: `Pareado com ${peer.name}` }));
      }),
      listen<string>('sync://pair-failed', ({ payload: reason }) => setLastError(`Pareamento falhou: ${reason}`)),
      listen<OnlinePeer[]>('sync://online', ({ payload: list }) => setOnline(list)),
      listen<{ peerId: string; reason: string }>('sync://error', ({ payload: e }) => setLastError(e.reason)),
    ];
    return () => { unlisten.forEach(p => void p.then(fn => fn())); };
  }, [addPeer]);

  const offer = useCallback(async () => {
    await ensureRunning();
    setPairedPeer(null);
    return offerPairing();
  }, [ensureRunning]);

  const cancelOffer = useCallback(async () => {
    if (runningRef.current) await cancelPairing();
  }, []);

  const join = useCallback(async (code: string) => {
    await ensureRunning();
    const deadline = Date.now() + JOIN_WAIT_MS;
    for (;;) {
      try {
        const peer = await joinPairing(code);
        await addPeer(peer);
        return peer;
      } catch (err) {
        const msg = String(err);
        if (!msg.includes('nenhum aparelho') || Date.now() > deadline) throw new Error(msg);
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  }, [ensureRunning, addPeer]);

  const unpair = useCallback(async (peerId: string) => {
    const store = storeRef.current;
    if (!store) return;
    await persist({ ...store, peers: store.peers.filter(p => p.id !== peerId) });
  }, [persist]);

  const now = useCallback(async () => {
    await publish();
    await syncNow();
  }, [publish]);

  return { running, peers, online, lastSync, lastError, pairedPeer, offer, cancelOffer, join, unpair, syncNow: now };
}
