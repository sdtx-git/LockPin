import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useToast } from '@ui/components/organisms';
import { Button } from '@ui/components/atoms';
import type { VaultData, VaultItem } from '@core/vault/types';
import { appendFolderFiles, createFolder, filesFromNearby, readFolderFiles } from '@core/vault/folders';
import { importItems } from '@core/vault/import';
import type { IncomingOffer } from '@core/sync/client';
import type { LanSync } from './hooks/useLanSync';

const NEW_FOLDER = '__nova__';
const MIN_FOLDER_PWD = 6;
const NEW_FOLDER_COLOR = '#4f98a3';

interface Destination {
  folderId: string | null;
  name: string;
  password: string;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function remaining(until: number): string {
  const s = Math.max(0, Math.ceil((until - Date.now()) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function OfferCard({ offer, vault, onAccept, onDecline }: {
  offer: IncomingOffer;
  vault: VaultData;
  onAccept: (dest: Destination | null) => Promise<void>;
  onDecline: () => void;
}) {
  const folders = vault.folders ?? [];
  const [folderId, setFolderId] = useState(folders[0]?.id ?? NEW_FOLDER);
  const [name, setName] = useState(offer.title);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const isNew = folderId === NEW_FOLDER;

  const accept = async () => {
    setError(null);
    setBusy(true);
    try {
      if (offer.kind === 'item') { await onAccept(null); return; }
      if (isNew) {
        if (!name.trim()) throw new Error('Dê um nome para a pasta nova.');
        if (password.length < MIN_FOLDER_PWD) throw new Error(`A senha da pasta precisa de pelo menos ${MIN_FOLDER_PWD} caracteres.`);
      } else {
        const folder = folders.find(f => f.id === folderId);
        if (!folder) throw new Error('Pasta não encontrada.');
        await readFolderFiles(folder, password).catch(() => { throw new Error('Senha da pasta incorreta.'); });
      }
      await onAccept({ folderId: isNew ? null : folderId, name: name.trim(), password });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <p style={{ margin: 0, fontSize: 13, color: 'var(--text)' }}>
        <strong>{offer.fromName || 'Um aparelho'}</strong> quer enviar{' '}
        {offer.kind === 'files' ? `${offer.count} arquivo(s) de "${offer.title}" (${formatBytes(offer.bytes)})` : `o item "${offer.title}"`}.
      </p>
      <div style={{ textAlign: 'center' }}>
        <p className="field-label" style={{ marginBottom: 4 }}>Código de confirmação</p>
        <p className="mono" style={{ fontSize: 28, letterSpacing: '0.2em', margin: 0, color: 'var(--text)' }}>{offer.sas}</p>
        <p style={{ fontSize: 12, color: 'var(--text-3)', margin: '6px 0 0' }}>Aceite só se o aparelho que envia mostra o mesmo código.</p>
      </div>
      {offer.kind === 'files' && (
        <>
          <div>
            <label className="field-label" htmlFor={`dest-${offer.session}`}>Guardar na pasta segura</label>
            <select id={`dest-${offer.session}`} className="input" value={folderId} onChange={e => setFolderId(e.target.value)}>
              {folders.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
              <option value={NEW_FOLDER}>Nova pasta…</option>
            </select>
          </div>
          {isNew && (
            <div>
              <label className="field-label" htmlFor={`name-${offer.session}`}>Nome da pasta nova</label>
              <input id={`name-${offer.session}`} className="input" value={name} onChange={e => setName(e.target.value)} />
            </div>
          )}
          <div>
            <label className="field-label" htmlFor={`pwd-${offer.session}`}>{isNew ? 'Senha da pasta nova' : 'Senha da pasta'}</label>
            <input id={`pwd-${offer.session}`} type="password" className="input" value={password} onChange={e => setPassword(e.target.value)} />
          </div>
        </>
      )}
      {error && <p className="field-error" role="alert" style={{ margin: 0 }}>{error}</p>}
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <Button variant="ghost" onClick={onDecline} disabled={busy}>Recusar</Button>
        <Button onClick={() => void accept()} loading={busy} disabled={offer.kind === 'files' && !password}>Aceitar</Button>
      </div>
    </div>
  );
}

export function useNearbyInbox(sync: LanSync | null | undefined, vault: VaultData, onVaultChange: (vault: VaultData) => void) {
  const { addToast } = useToast();
  const destinations = useRef(new Map<string, Destination | null>());
  const received = sync?.received;
  const dismissReceived = sync?.dismissReceived;

  useEffect(() => {
    if (!received || !dismissReceived) return;
    for (const data of received) {
      if (!destinations.current.has(data.session)) continue;
      const dest = destinations.current.get(data.session) ?? null;
      destinations.current.delete(data.session);
      dismissReceived(data.session);
      void (async () => {
        try {
          if (!dest) {
            const item = JSON.parse(data.meta) as Partial<VaultItem>;
            onVaultChange(importItems(vault, [item]));
            addToast({ type: 'success', title: `Item "${item.title ?? ''}" recebido` });
            return;
          }
          const files = filesFromNearby(data.meta, data.bodies);
          const folders = vault.folders ?? [];
          if (dest.folderId) {
            const folder = folders.find(f => f.id === dest.folderId);
            if (!folder) throw new Error('A pasta de destino não existe mais.');
            const updated = await appendFolderFiles(folder, dest.password, files);
            onVaultChange({ ...vault, folders: folders.map(f => (f.id === updated.id ? updated : f)) });
            addToast({ type: 'success', title: `${files.length} arquivo(s) guardado(s) em "${folder.name}"` });
          } else {
            const created = await createFolder(dest.name, NEW_FOLDER_COLOR, dest.password, files);
            onVaultChange({ ...vault, folders: [...folders, created] });
            addToast({ type: 'success', title: `${files.length} arquivo(s) guardado(s) na pasta nova "${created.name}"` });
          }
        } catch (err) {
          addToast({ type: 'error', title: 'Não foi possível guardar o que chegou', description: err instanceof Error ? err.message : String(err) });
        }
      })();
    }
  }, [received, vault, onVaultChange, dismissReceived, addToast]);

  return useCallback(async (session: string, dest: Destination | null) => {
    if (!sync) return;
    destinations.current.set(session, dest);
    await sync.answer(session, true);
  }, [sync]);
}

export const NearbyReceivePanel: React.FC<{
  sync: LanSync;
  vault: VaultData;
  onAccept: (session: string, dest: Destination | null) => Promise<void>;
}> = ({ sync, vault, onAccept }) => {
  const [error, setError] = useState<string | null>(null);
  const [, setTick] = useState(0);
  const { setReceive } = sync;

  useEffect(() => {
    setError(null);
    setReceive(true).catch(err => setError(String(err)));
    const timer = window.setInterval(() => setTick(t => t + 1), 1000);
    return () => {
      window.clearInterval(timer);
      void setReceive(false);
    };
  }, [setReceive]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <p style={{ fontSize: 13, color: 'var(--text-2)', lineHeight: 1.5, margin: 0 }}>
        {sync.receivingUntil
          ? <>Visível na rede como <strong>{sync.deviceName || 'este aparelho'}</strong> por {remaining(sync.receivingUntil)}. No outro aparelho, abra um arquivo ou pasta segura e toque em Enviar.</>
          : 'Ligando a recepção…'}
      </p>
      {sync.incoming.length === 0 && sync.receivingUntil && (
        <p style={{ fontSize: 13, color: 'var(--text-3)', margin: 0 }}>Nenhum pedido ainda.</p>
      )}
      {sync.incoming.map(offer => (
        <OfferCard key={offer.session} offer={offer} vault={vault}
          onAccept={dest => onAccept(offer.session, dest)}
          onDecline={() => void sync.answer(offer.session, false)} />
      ))}
      {error && <p className="field-error" role="alert" style={{ margin: 0 }}>{error}</p>}
    </div>
  );
};
