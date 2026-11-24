import React, { useEffect, useState } from 'react';
import { Modal } from '@ui/components/organisms';
import { Button } from '@ui/components/atoms';
import type { LanSync } from './hooks/useLanSync';

export interface NearbyPayload {
  kind: 'files' | 'item';
  title: string;
  meta: string;
  bodies: string[];
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export const NearbySendDialog: React.FC<{
  payload: NearbyPayload | null;
  sync: LanSync;
  onClose: () => void;
}> = ({ payload, sync, onClose }) => {
  const [session, setSession] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { startDiscovery } = sync;

  useEffect(() => {
    if (!payload) { setSession(null); setError(null); return; }
    startDiscovery().catch(err => setError(String(err)));
  }, [payload, startDiscovery]);

  if (!payload) return null;

  const status = session ? sync.sends[session] : undefined;
  const targets = sync.online.filter(p => p.receiving);
  const size = payload.bodies.reduce((s, b) => s + Math.floor((b.length * 3) / 4) - (b.match(/=*$/)?.[0].length ?? 0), 0);

  const start = async (address: string) => {
    setError(null);
    try {
      setSession(await sync.send(address, payload.kind, payload.title, payload.meta, payload.bodies));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Modal open onClose={onClose} title="Enviar para aparelho próximo" size="sm"
      footer={<Button variant="ghost" onClick={onClose}>{status?.done ? 'Fechar' : 'Cancelar'}</Button>}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <p style={{ fontSize: 13, color: 'var(--text-2)', lineHeight: 1.5, margin: 0 }}>
          {payload.kind === 'files'
            ? `${payload.bodies.length} arquivo(s) de "${payload.title}", ${formatBytes(size)}.`
            : `Item "${payload.title}", sem anexos.`}
          {' '}Vai direto para o outro aparelho, cifrado, sem nuvem.
        </p>

        {!session && (
          <div>
            <p className="field-label">Aparelhos recebendo nesta rede</p>
            {targets.length === 0 ? (
              <p style={{ fontSize: 13, color: 'var(--text-3)', margin: 0 }}>
                Procurando… No outro aparelho, abra o LockPin e toque em "Receber de aparelho próximo".
              </p>
            ) : (
              <div className="card">
                {targets.map(p => (
                  <div key={p.id} className="card__row" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <p className="list-item__title">{p.name || 'Aparelho sem nome'}</p>
                      <p className="list-item__sub">{p.address.split(':')[0]}</p>
                    </div>
                    <Button size="sm" onClick={() => void start(p.address)}>Enviar</Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {session && !status?.done && (
          <div className="card" style={{ padding: 16, textAlign: 'center' }}>
            {status?.sas ? (
              <>
                <p className="field-label" style={{ marginBottom: 6 }}>Código de confirmação</p>
                <p className="mono" style={{ fontSize: 30, letterSpacing: '0.2em', margin: 0, color: 'var(--text)' }}>{status.sas}</p>
                <p style={{ fontSize: 12, color: 'var(--text-3)', margin: '10px 0 0' }}>
                  O outro aparelho precisa mostrar este mesmo código. Se for diferente, peça para recusar.
                </p>
              </>
            ) : (
              <p style={{ fontSize: 13, color: 'var(--text-2)', margin: 0 }}>Conectando…</p>
            )}
            <p style={{ fontSize: 12, color: 'var(--text-3)', margin: '10px 0 0' }}>Aguardando o outro aparelho aceitar.</p>
          </div>
        )}

        {status?.done && !status.error && (
          <p role="status" style={{ fontSize: 13, color: 'var(--text)', margin: 0 }}>Enviado e recebido no outro aparelho.</p>
        )}
        {(error || status?.error) && (
          <p className="field-error" role="alert" style={{ margin: 0 }}>{error ?? status?.error}</p>
        )}
      </div>
    </Modal>
  );
};
