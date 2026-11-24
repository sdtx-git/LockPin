import { describe, it, expect } from 'vitest';
import { appendFolderFiles, createFolder, filesFromNearby, nearbyFilesMeta, readFolderFiles } from './folders';
import type { VaultFile } from './types';

const file = (name: string, data: string): VaultFile => ({ id: name, name, mimeType: 'text/plain', size: data.length, data, createdAt: 'c' });

describe('arquivos de pasta segura', () => {
  it('acrescenta arquivos a uma pasta sem perder os existentes', async () => {
    const folder = await createFolder(' Documentos ', '#4f98a3', 'senha-da-pasta', [file('a.txt', 'YQ==')]);
    expect(folder.name).toBe('Documentos');
    const updated = await appendFolderFiles(folder, 'senha-da-pasta', [file('b.txt', 'Yg==')]);
    expect(updated.id).toBe(folder.id);
    expect((await readFolderFiles(updated, 'senha-da-pasta')).map(f => f.name)).toEqual(['a.txt', 'b.txt']);
  });

  it('recusa a senha errada da pasta', async () => {
    const folder = await createFolder('X', '#000', 'certa', []);
    await expect(appendFolderFiles(folder, 'errada', [])).rejects.toThrow();
  });

  it('remonta os arquivos recebidos de outro aparelho', () => {
    const meta = nearbyFilesMeta([file('relatorio.pdf', 'UERG'), file('foto.png', 'UE5H')]);
    const files = filesFromNearby(meta, ['UERG', 'UE5H']);
    expect(files.map(f => [f.name, f.data])).toEqual([['relatorio.pdf', 'UERG'], ['foto.png', 'UE5H']]);
    expect(new Set(files.map(f => f.id)).size).toBe(2);
    expect(() => filesFromNearby(meta, ['UERG'])).toThrow('Envio incompleto');
  });
});
