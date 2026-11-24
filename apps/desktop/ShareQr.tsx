import React, { useCallback, useEffect, useMemo, useState } from 'react';
import qrcode from 'qrcode-generator';
import { Modal } from '@ui/components/organisms';
import { Button } from '@ui/components/atoms';
import type { VaultItem } from '@core/vault/types';
import { createShare } from '@core/sharing/qr';
import type { Share } from '@core/sharing/qr';

const QUIET = 4;

function QrSvg({ text }: { text: string }) {
  const matrix = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = '';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (qr.isDark(r, c)) d += `M${c + QUIET} ${r + QUIET}h1v1h-1z`;
      }
    }
    return { size: n + QUIET * 2, d };
  }, [text]);
  return (
    <svg viewBox={`0 0 ${matrix.size} ${matrix.size}`} width={240} height={240} role="img" aria-label="QR code do compartilhamento"
      style={{ display: 'block', margin: '0 auto', background: '#ffffff', borderRadius: 8, maxWidth: '100%', height: 'auto' }} shapeRendering="crispEdges">
      <path d={matrix.d} fill="#000000" />
    </svg>
  );
}

function remaining(expiresAt: number): string {
  const s = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export const ShareQrDialog: React.FC<{
  open: boolean;
  item: VaultItem | null;
  onClose: () => void;
  onCopy: (text: string, label: string) => void;
}> = ({ open, item, onClose, onCopy }) => {
  const [share, setShare] = useState<Share | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, setTick] = useState(0);

  const generate = useCallback(async () => {
    if (!item) return;
    setError(null);
    setShare(null);
    try {
      const created = await createShare(item);
      const probe = qrcode(0, 'M');
      probe.addData(created.text);
      probe.make();
      setShare(created);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(/overflow/i.test(msg) ? 'Item grande demais para caber num QR. Encurte a nota ou compartilhe pelo texto.' : msg);
      setShare(null);
    }
  }, [item]);

  useEffect(() => {
    if (open) void generate();
    else setShare(null);
  }, [open, generate]);

  useEffect(() => {
    if (!open || !share) return;
    const timer = window.setInterval(() => setTick(t => t + 1), 1000);
    return () => window.clearInterval(timer);
  }, [open, share]);

  const expired = share ? Date.now() > share.expiresAt : false;

  return (
    <Modal open={open} onClose={onClose} title={`Compartilhar "${item?.title ?? ''}"`} size="sm"
      footer={<>
        <Button variant="ghost" onClick={onClose}>Fechar</Button>
        <Button variant="secondary" onClick={() => void generate()}>Gerar outro</Button>
      </>}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {error && <p className="field-error" role="alert" style={{ margin: 0 }}>{error}</p>}
        {share && !expired && <QrSvg text={share.text} />}
        {share && expired && (
          <p style={{ fontSize: 13, color: 'var(--text-2)', margin: 0, textAlign: 'center' }}>Este compartilhamento expirou. Gere outro.</p>
        )}
        {share && !expired && (
          <>
            <div style={{ textAlign: 'center' }}>
              <p className="field-label" style={{ marginBottom: 6 }}>Código</p>
              <p className="mono" style={{ fontSize: 22, letterSpacing: '0.08em', margin: 0, color: 'var(--text)' }}>{share.code}</p>
              <p style={{ fontSize: 12, color: 'var(--text-3)', margin: '6px 0 0' }}>Vale por {remaining(share.expiresAt)}</p>
            </div>
            <p style={{ fontSize: 12, color: 'var(--text-3)', lineHeight: 1.5, margin: 0 }}>
              Quem recebe abre Importar, escolhe "Item compartilhado (LockPin)", lê este QR de uma foto ou print (ou cola o texto) e digita o código.
              Passe o código por outro canal, como voz ou outra mensagem: sem ele o QR não abre. Anexos não são enviados.
            </p>
            <Button variant="secondary" size="sm" onClick={() => onCopy(share.text, 'Texto do compartilhamento')}>Copiar texto</Button>
          </>
        )}
      </div>
    </Modal>
  );
};
