import { decryptVault, deserializeVault, encryptVault, serializeVault } from '@core/crypto/encryption';
import { generateId } from '@shared/utils';
import type { VaultFile, VaultFolder } from './types';

export async function readFolderFiles(folder: VaultFolder, password: string): Promise<VaultFile[]> {
  if (!folder.encryptedFiles) return [];
  const plain = await decryptVault(deserializeVault(folder.encryptedFiles), password);
  return JSON.parse(new TextDecoder().decode(plain)) as VaultFile[];
}

export async function encryptFolderFiles(files: VaultFile[], password: string): Promise<string> {
  const data = new TextEncoder().encode(JSON.stringify(files)).buffer;
  return serializeVault(await encryptVault(data, password));
}

export async function appendFolderFiles(folder: VaultFolder, password: string, files: VaultFile[]): Promise<VaultFolder> {
  const existing = await readFolderFiles(folder, password);
  return {
    ...folder,
    encryptedFiles: await encryptFolderFiles([...existing, ...files], password),
    updatedAt: new Date().toISOString(),
  };
}

export async function createFolder(name: string, color: string, password: string, files: VaultFile[] = []): Promise<VaultFolder> {
  const now = new Date().toISOString();
  return { id: generateId(), name: name.trim(), color, encryptedFiles: await encryptFolderFiles(files, password), createdAt: now, updatedAt: now };
}

export interface NearbyFileMeta {
  name: string;
  mimeType: string;
  size: number;
  createdAt: string;
}

export function nearbyFilesMeta(files: VaultFile[]): string {
  return JSON.stringify({ files: files.map(f => ({ name: f.name, mimeType: f.mimeType, size: f.size, createdAt: f.createdAt })) });
}

export function filesFromNearby(meta: string, bodies: string[]): VaultFile[] {
  const parsed = JSON.parse(meta) as { files?: NearbyFileMeta[] };
  if (!Array.isArray(parsed.files) || parsed.files.length !== bodies.length) {
    throw new Error('Envio incompleto: a lista de arquivos não bate com o conteúdo recebido.');
  }
  return parsed.files.map((f, i) => ({
    id: generateId(),
    name: String(f.name || 'arquivo').slice(0, 255),
    mimeType: String(f.mimeType || 'application/octet-stream').slice(0, 255),
    size: Number(f.size) || 0,
    data: bodies[i],
    createdAt: new Date().toISOString(),
  }));
}
