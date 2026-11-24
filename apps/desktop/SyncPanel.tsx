import React, { useEffect, useState } from 'react';
import { Button } from '@ui/components/atoms';
import { invoke } from '@tauri-apps/api/core';
import type { LanSync } from './hooks/useLanSync';

type Step =
  | { kind: 'idle' }
  | { kind: 'confirm'; next: 'offer' | 'join' | { unpair: string } }
  | { kind: 'offer'; code: string; expires: number }
  | { kind: 'join' };

const OFFER_MS = 120_000;

function since(ts?: number): string {
  if (!ts) return 'ainda não sincronizou';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'sincronizado agora';
  const m = Math.round(s / 60);
  return m < 60 ? `sincronizado há ${m} min` : `sincronizado há ${Math.round(m / 60)} h`;
}

export const SyncPanel: React.FC<{ sync: LanSync; masterPassword: string }> = ({ sync, masterPassword }) => {
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [address, setAddress] = useState('');
  const [localIp, setLocalIp] = useState<string | null>(null);

  useEffect(() => { invoke<string | null>('sync_local_ip').then(setLocalIp).catch(() => setLocalIp(null)); }, []);
  const [, setNow] = useState(0);

  useEffect(() => {
    if (step.kind !== 'offer') return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [step.kind]);

  useEffect(() => {
    if (step.kind === 'offer' && sync.pairedPeer) setStep({ kind: 'idle' });
  }, [sync.pairedPeer, step.kind]);

  const { cancelOffer } = sync;
  useEffect(() => () => { void cancelOffer(); }, [cancelOffer]);

  const confirm = async () => {
    if (step.kind !== 'confirm') return;
    if (password !== masterPassword) { setError('Senha mestra incorreta.'); return; }
    setPassword(''); setError(null);
    const next = step.next;
    if (next === 'join') { setCode(''); setStep({ kind: 'join' }); return; }
    setBusy(true);
    try {
      if (next === 'offer') {
        const offered = await sync.offer();
        setStep({ kind: 'offer', code: offered, expires: Date.now() + OFFER_MS });
      } else {
        await sync.unpair(next.unpair);
        setStep({ kind: 'idle' });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStep({ kind: 'idle' });
    } finally {
      setBusy(false);
    }
  };

  const join = async () => {
    setBusy(true); setError(null);
    try {
      await sync.join(code);
      setStep({ kind: 'idle' });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onlineIds = new Set(sync.online.map(p => p.id));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <p style={{ fontSize: 13, color: 'var(--text-2)', lineHeight: 1.5, margin: 0 }}>
        Sincroniza este vault com seus outros aparelhos na mesma rede. Os dados vão direto de um aparelho para o outro, cifrados de ponta a ponta, sem nuvem. Anexos e pastas seguras não são sincronizados.
      </p>

      {step.kind === 'confirm' && (
        <div>
          <label className="field-label" htmlFor="sync-password">Confirme com a senha mestra</label>
          <input id="sync-password" type="password" className="input" autoFocus value={password}
            onChange={e => setPassword(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void confirm(); }} />
          <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
            <Button variant="ghost" onClick={() => { setStep({ kind: 'idle' }); setPassword(''); setError(null); }}>Cancelar</Button>
            <Button onClick={() => void confirm()} disabled={!password} loading={busy}>Continuar</Button>
          </div>
        </div>
      )}

      {step.kind === 'offer' && (
        <div className="card" style={{ padding: 16, textAlign: 'center' }}>
          <p className="field-label" style={{ marginBottom: 8 }}>Código de pareamento</p>
          <p className="mono" style={{ fontSize: 32, letterSpacing: '0.2em', margin: 0, color: 'var(--text)' }}>{step.code}</p>
          <p style={{ fontSize: 12, color: 'var(--text-3)', margin: '10px 0 0' }}>
            No outro aparelho, abra Sincronizar aparelhos, toque em Digitar código e informe estes números.
            {' '}Vale por {Math.max(0, Math.ceil((step.expires - Date.now()) / 1000))} s.
          </p>
          <div style={{ marginTop: 12 }}>
            <Button variant="ghost" onClick={() => { void sync.cancelOffer(); setStep({ kind: 'idle' }); }}>Cancelar</Button>
          </div>
        </div>
      )}

      {step.kind === 'join' && (
        <div>
          <label className="field-label" htmlFor="sync-code">Código mostrado no outro aparelho</label>
          <input id="sync-code" className="input mono" inputMode="numeric" autoFocus maxLength={6} value={code}
            onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            onKeyDown={e => { if (e.key === 'Enter' && code.length === 6) void join(); }} />
          <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
            <Button variant="ghost" onClick={() => setStep({ kind: 'idle' })} disabled={busy}>Cancelar</Button>
            <Button onClick={() => void join()} disabled={code.length !== 6} loading={busy}>{busy ? 'Procurando aparelho…' : 'Parear'}</Button>
          </div>
        </div>
      )}

      {step.kind === 'idle' && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Button onClick={() => { setError(null); setStep({ kind: 'confirm', next: 'offer' }); }}>Parear novo aparelho</Button>
          <Button variant="secondary" onClick={() => { setError(null); setStep({ kind: 'confirm', next: 'join' }); }}>Digitar código</Button>
          {sync.peers.length > 0 && <Button variant="ghost" onClick={() => void sync.syncNow()}>Sincronizar agora</Button>}
        </div>
      )}

      {(error || sync.lastError) && (
        <p className="field-error" role="alert" style={{ margin: 0 }}>{error ?? sync.lastError}</p>
      )}

      <div>
        <p className="field-label">Aparelhos pareados</p>
        {sync.peers.length === 0 ? (
          <p style={{ fontSize: 13, color: 'var(--text-3)', margin: 0 }}>Nenhum aparelho pareado.</p>
        ) : (
          <div className="card">
            {sync.peers.map(peer => (
              <div key={peer.id} className="card__row" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <p className="list-item__title">{peer.name}</p>
                  <p className="list-item__sub">
                    {onlineIds.has(peer.id) ? 'Na rede' : 'Fora da rede'} · {since(sync.lastSync[peer.id])}
                  </p>
                </div>
                <Button variant="ghost" size="sm" onClick={() => { setError(null); setStep({ kind: 'confirm', next: { unpair: peer.id } }); }}>
                  Desemparelhar
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div>
        <p className="field-label">Endereços manuais</p>
        <p style={{ fontSize: 12, color: 'var(--text-3)', margin: '0 0 8px', lineHeight: 1.5 }}>
          Para redes que bloqueiam a descoberta automática: adicione o IP do outro aparelho.{localIp && <> O IP deste aparelho é <span className="mono">{localIp}</span>.</>}
        </p>
        <div style={{ display: 'flex', gap: 8 }}>
          <input className="input mono" placeholder="192.168.0.10" value={address} aria-label="Endereço IP"
            onChange={e => setAddress(e.target.value.trim())} style={{ flex: 1 }} />
          <Button variant="secondary" disabled={!/^d{1,3}(.d{1,3}){3}$/.test(address)}
            onClick={() => { void sync.setAddresses([...sync.addresses.filter(a => a !== address), address]).then(() => setAddress('')).catch(err => setError(String(err))); }}>
            Adicionar
          </Button>
        </div>
        {sync.addresses.length > 0 && (
          <div className="card" style={{ marginTop: 8 }}>
            {sync.addresses.map(a => (
              <div key={a} className="card__row" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <span className="mono" style={{ flex: 1, fontSize: 13 }}>{a}</span>
                <Button variant="ghost" size="sm" onClick={() => void sync.setAddresses(sync.addresses.filter(x => x !== a))}>Remover</Button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
