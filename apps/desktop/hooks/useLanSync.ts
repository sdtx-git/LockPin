import { useCallback, useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import type { VaultData } from '@core/vault/types';
import type { HybridClock } from '@core/sync/hlc';
import { mergeVault, toPayload } from '@core/sync/merge';
import {
  answerNearby, cancelPairing, createSyncStore, deviceName as currentDeviceName, joinPairing, loadSyncStore, offerPairing, parsePayload,
  publishPayload, saveSyncStore, sendNearby, setManualAddresses, setReceiving, setSyncPeers, startSync, stopSync, syncNow,
} from '@core/sync/client';
import type { IncomingOffer, NearbyReceived, NearbySendEvent, OnlinePeer, PeerInfo, SyncStore } from '@core/sync/client';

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
  deviceName: string;
  addresses: string[];
  receivingUntil: number | null;
  incoming: IncomingOffer[];
  received: NearbyReceived[];
  sends: Record<string, NearbySendEvent>;
  startDiscovery: () => Promise<void>;
  setReceive: (enabled: boolean) => Promise<void>;
  answer: (session: string, accept: boolean) => Promise<void>;
  send: (address: string, kind: 'files' | 'item', title: string, meta: string, bodies: string[]) => Promise<string>;
  dismissReceived: (session: string) => void;
  setAddresses: (addresses: string[]) => Promise<void>;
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
const RECEIVE_MS = 10 * 60 * 1000;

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
  const [deviceName, setDeviceName] = useState('');
  const [addresses, setAddressList] = useState<string[]>([]);
  const [receivingUntil, setReceivingUntil] = useState<number | null>(null);
  const [incoming, setIncoming] = useState<IncomingOffer[]>([]);
  const [received, setReceived] = useState<NearbyReceived[]>([]);
  const [sends, setSends] = useState<Record<string, NearbySendEvent>>({});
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
    setAddressList(store.addresses ?? []);
    if (runningRef.current) {
      await setSyncPeers(store.peers);
      await setManualAddresses(store.addresses ?? []);
    }
  }, []);

  const launch = useCallback(async (store: SyncStore) => {
    await startSync(store);
    runningRef.current = true;
    setRunning(true);
    await setManualAddresses(store.addresses ?? []);
    await publish();
  }, [publish]);

  const ensureRunning = useCallback(async () => {
    const { vaultId: id, password: pwd } = session.current;
    if (!id || !pwd) throw new Error('Cofre bloqueado');
    if (!storeRef.current) {
      const store = await createSyncStore(cb.current.deviceId());
      await saveSyncStore(id, pwd, store);
      storeRef.current = store;
      setDeviceName(store.name);
    }
    if (!runningRef.current) await launch(storeRef.current);
  }, [launch]);

  const addPeer = useCallback(async (peer: PeerInfo) => {
    const store = storeRef.current;
    if (!store) return;
    await persist({ ...store, peers: [...store.peers.filter(p => p.id !== peer.id), peer] });
  }, [persist]);

  useEffect(() => {
    if (!vaultId || !password) return;
    let cancelled = false;
    loadSyncStore(vaultId, password)
      .then(async saved => {
        if (cancelled || !saved) return;
        const name = await currentDeviceName();
        const store = name && name !== saved.name ? { ...saved, name } : saved;
        if (store !== saved) await saveSyncStore(vaultId, password, store);
        if (cancelled) return;
        storeRef.current = store;
        setPeers(store.peers);
        setDeviceName(store.name);
        setAddressList(store.addresses ?? []);
        if (store.peers.length === 0) return;
        await launch(store);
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
      setReceivingUntil(null);
      setIncoming([]);
      setReceived([]);
      setSends({});
    };
  }, [vaultId, password, launch]);

  useEffect(() => {
    if (!receivingUntil) return;
    const timer = window.setTimeout(() => { setReceivingUntil(null); setIncoming([]); }, Math.max(0, receivingUntil - Date.now()));
    return () => window.clearTimeout(timer);
  }, [receivingUntil]);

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
      listen<IncomingOffer>('nearby://incoming', ({ payload: offer }) => setIncoming(prev => [...prev.filter(o => o.session !== offer.session), offer])),
      listen<NearbyReceived>('nearby://received', ({ payload: data }) => {
        setIncoming(prev => prev.filter(o => o.session !== data.session));
        setReceived(prev => [...prev, data]);
      }),
      listen<NearbySendEvent>('nearby://send', ({ payload: e }) => setSends(prev => ({
        ...prev,
        [e.session]: { ...e, sas: e.sas ?? prev[e.session]?.sas ?? null },
      }))),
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

  const setReceive = useCallback(async (enabled: boolean) => {
    if (enabled) await ensureRunning();
    if (!runningRef.current) return;
    await setReceiving(enabled);
    setReceivingUntil(enabled ? Date.now() + RECEIVE_MS : null);
    if (!enabled) setIncoming([]);
  }, [ensureRunning]);

  const answer = useCallback(async (sessionId: string, accept: boolean) => {
    await answerNearby(sessionId, accept);
    if (!accept) setIncoming(prev => prev.filter(o => o.session !== sessionId));
  }, []);

  const send = useCallback(async (address: string, kind: 'files' | 'item', title: string, meta: string, bodies: string[]) => {
    await ensureRunning();
    const id = await sendNearby(address, kind, title, meta, bodies);
    setSends(prev => ({ ...prev, [id]: prev[id] ?? { session: id, sas: null, done: false, error: null } }));
    return id;
  }, [ensureRunning]);

  const dismissReceived = useCallback((sessionId: string) => {
    setReceived(prev => prev.filter(r => r.session !== sessionId));
  }, []);

  const setAddresses = useCallback(async (list: string[]) => {
    await ensureRunning();
    const store = storeRef.current;
    if (!store) return;
    await setManualAddresses(list);
    await persist({ ...store, addresses: list });
  }, [ensureRunning, persist]);

  return {
    running, peers, online, lastSync, lastError, pairedPeer, offer, cancelOffer, join, unpair, syncNow: now,
    deviceName, addresses, receivingUntil, incoming, received, sends,
    startDiscovery: ensureRunning, setReceive, answer, send, dismissReceived, setAddresses,
  };
}
