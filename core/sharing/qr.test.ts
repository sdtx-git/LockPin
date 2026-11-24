import { describe, it, expect } from 'vitest';
import { createShare, openShare, isShareText, SHARE_PREFIX, SHARE_TTL_MS } from './qr';
import type { VaultItem } from '@core/vault/types';

const item: VaultItem = {
  id: 'segredo-interno', type: 'password', title: 'Banco', url: 'https://banco.exemplo', username: 'ana',
  password: 'S3nh@!', note: 'nota', tags: ['Pessoal'], favorite: true, ownerId: 'me', collectionIds: ['c'],
  sharedWith: [{ userId: 'x@y', permissions: 'read', grantedAt: 'g' }], createdAt: 'c', updatedAt: 'u',
  rev: { t: 1, c: 0, n: 'a' },
  attachments: [{ id: 'f', name: 'a.pdf', mimeType: 'application/pdf', size: 1, createdAt: 'c' }],
};

describe('compartilhamento por QR', () => {
  it('ida e volta com o código', async () => {
    const share = await createShare(item, 1_000);
    expect(share.text.startsWith(SHARE_PREFIX)).toBe(true);
    expect(share.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(share.code).not.toMatch(/[01IO]/);
    expect(share.expiresAt).toBe(1_000 + SHARE_TTL_MS);
    const got = await openShare(share.text, share.code, 2_000);
    expect(got).toMatchObject({ type: 'password', title: 'Banco', url: 'https://banco.exemplo', username: 'ana', password: 'S3nh@!', note: 'nota', tags: ['Pessoal'] });
  });

  it('não leva id, anexos, revisão nem a lista antiga de compartilhamentos', async () => {
    const share = await createShare(item, 1_000);
    const got = await openShare(share.text, share.code, 1_000);
    for (const key of ['id', 'attachments', 'rev', 'sharedWith', 'collectionIds', 'ownerId']) {
      expect(got).not.toHaveProperty(key);
    }
    expect(got.favorite).toBe(false);
  });

  it('o texto não revela o conteúdo', async () => {
    const share = await createShare(item);
    expect(share.text).not.toContain('Banco');
    const b64 = share.text.slice(SHARE_PREFIX.length).replace(/-/g, '+').replace(/_/g, '/');
    expect(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))).not.toContain('S3nh@!');
  });

  it('aceita o código em minúsculas, sem hífens e com espaços', async () => {
    const share = await createShare(item, 1_000);
    const loose = ` ${share.code.toLowerCase().replace(/-/g, ' ')} `;
    await expect(openShare(share.text, loose, 1_000)).resolves.toMatchObject({ title: 'Banco' });
  });

  it('recusa código errado, formato inválido e conteúdo alterado', async () => {
    const share = await createShare(item, 1_000);
    const other = await createShare(item, 1_000);
    await expect(openShare(share.text, other.code, 1_000)).rejects.toThrow('Código incorreto');
    await expect(openShare(share.text, 'ABCD-EFGH', 1_000)).rejects.toThrow('16 letras');
    await expect(openShare(share.text, '0000-0000-0000-0000', 1_000)).rejects.toThrow('16 letras');
    const body = share.text.slice(SHARE_PREFIX.length);
    const flipped = SHARE_PREFIX + body.slice(0, 30) + (body[30] === 'A' ? 'B' : 'A') + body.slice(31);
    await expect(openShare(flipped, share.code, 1_000)).rejects.toThrow('Código incorreto ou compartilhamento alterado');
    await expect(openShare('texto qualquer', share.code, 1_000)).rejects.toThrow('Não é um compartilhamento');
  });

  it('expira depois de 10 minutos', async () => {
    const share = await createShare(item, 1_000);
    await expect(openShare(share.text, share.code, 1_000 + SHARE_TTL_MS + 1)).rejects.toThrow('expirou');
  });

  it('reconhece o texto de compartilhamento', async () => {
    const share = await createShare(item);
    expect(isShareText(`  ${share.text}\n`)).toBe(true);
    expect(isShareText('otpauth://totp/x')).toBe(false);
  });
});
