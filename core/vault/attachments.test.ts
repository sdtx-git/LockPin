import { describe, it, expect, vi, beforeEach } from 'vitest';

const invoke = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invoke(...args) }));

const { addAttachment, readAttachmentData } = await import('./storage');
import type { VaultData } from './types';

const vault: VaultData = {
  items: [{
    id: 'item-1', type: 'note', title: 'Nota', tags: [], favorite: false, ownerId: '',
    collectionIds: [], sharedWith: [], createdAt: '', updatedAt: '',
  }],
  trash: [], collections: [], organizations: [], auditLogs: [], folders: [], version: 1,
};

const PLAINTEXT = 'conteúdo secreto do anexo';
const file = () => new File([PLAINTEXT], 'segredo.txt', { type: 'text/plain' });

describe('anexos', () => {
  beforeEach(() => invoke.mockReset());

  it('recusa gravar sem senha mestra e não toca no disco', async () => {
    await expect(addAttachment(vault, 'item-1', file(), '')).rejects.toThrow('Senha mestra ausente');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('recusa ler sem senha mestra e não toca no disco', async () => {
    await expect(readAttachmentData('item-1', 'a', '')).rejects.toThrow('Senha mestra ausente');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('grava só texto cifrado e lê de volta com a senha', async () => {
    let onDisk: number[] = [];
    invoke.mockImplementation(async (cmd: string, args: { data?: number[] }) => {
      if (cmd === 'attachment_write') onDisk = args.data!;
      if (cmd === 'attachment_read') return onDisk;
    });
    const updated = await addAttachment(vault, 'item-1', file(), 'senha-mestra');
    const stored = new TextDecoder().decode(new Uint8Array(onDisk));
    expect(stored).not.toContain('secreto');
    const att = updated.items[0].attachments![0];
    const back = await readAttachmentData('item-1', att.id, 'senha-mestra');
    expect(new TextDecoder().decode(back)).toBe(PLAINTEXT);
  });
});
