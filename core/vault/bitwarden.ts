import { invoke } from '@tauri-apps/api/core';
import type { VaultData, VaultItem } from './types';
import { totpFromValue, totpItem } from './import';
import type { ImportResult } from './import';

export type BitwardenKdf =
  | { kdfType: 0; kdfIterations: number }
  | { kdfType: 1; kdfIterations: number; kdfMemory: number; kdfParallelism: number };

export interface BitwardenPasswordProtectedFile {
  encrypted: true;
  passwordProtected: true;
  salt: string;
  kdfType: number;
  kdfIterations: number;
  kdfMemory?: number;
  kdfParallelism?: number;
  encKeyValidation_DO_NOT_EDIT: string;
  data: string;
}

interface BitwardenUri { uri: string | null; match: number | null }

interface BitwardenField { name: string | null; value: string | null; type: number }

export interface BitwardenItem {
  id?: string;
  organizationId?: string | null;
  folderId?: string | null;
  type: number;
  reprompt?: number;
  name?: string | null;
  notes?: string | null;
  favorite?: boolean;
  fields?: BitwardenField[] | null;
  login?: {
    uris?: BitwardenUri[] | null;
    username?: string | null;
    password?: string | null;
    totp?: string | null;
  } | null;
  secureNote?: { type: number } | null;
  card?: {
    cardholderName?: string | null;
    brand?: string | null;
    number?: string | null;
    expMonth?: string | null;
    expYear?: string | null;
    code?: string | null;
  } | null;
  identity?: Record<string, string | null | undefined> | null;
  sshKey?: { privateKey?: string; publicKey?: string; keyFingerprint?: string } | null;
  collectionIds?: string[] | null;
  creationDate?: string;
  revisionDate?: string;
  [extra: string]: unknown;
}

export interface BitwardenJson {
  encrypted: false;
  folders: { id: string; name: string }[];
  items: BitwardenItem[];
}

export type Argon2Fn = (password: string, salt: Uint8Array, memoryKiB: number, iterations: number, parallelism: number) => Promise<Uint8Array>;

export const BITWARDEN_EXPORT_KDF: BitwardenKdf = { kdfType: 0, kdfIterations: 600_000 };

const LIMITS = {
  pbkdf2: { min: 5_000, max: 2_000_000 },
  argon2Iterations: { min: 2, max: 10 },
  argon2MemoryMiB: { min: 16, max: 1_024 },
  argon2Parallelism: { min: 1, max: 16 },
};

const TYPE = { login: 1, note: 2, card: 3, identity: 4, sshKey: 5 } as const;

const enc = new TextEncoder();
const dec = new TextDecoder();

export function toBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(out);
}

export function fromBase64(text: string): Uint8Array {
  const raw = atob(text);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function buf(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', buf(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, buf(data)));
}

async function hkdfExpand32(prk: Uint8Array, info: string): Promise<Uint8Array> {
  const infoBytes = enc.encode(info);
  const block = new Uint8Array(infoBytes.length + 1);
  block.set(infoBytes);
  block[infoBytes.length] = 1;
  return hmacSha256(prk, block);
}

const tauriArgon2: Argon2Fn = async (password, salt, memoryKiB, iterations, parallelism) => {
  const out: string = await invoke('argon2_derive_key', {
    password,
    salt: toBase64(salt),
    memCost: memoryKiB,
    timeCost: iterations,
    parallelism,
  });
  return fromBase64(out);
};

function within(value: unknown, { min, max }: { min: number; max: number }): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

export function readKdf(file: Pick<BitwardenPasswordProtectedFile, 'kdfType' | 'kdfIterations' | 'kdfMemory' | 'kdfParallelism'>): BitwardenKdf {
  if (file.kdfType === 0 && within(file.kdfIterations, LIMITS.pbkdf2)) {
    return { kdfType: 0, kdfIterations: file.kdfIterations };
  }
  if (
    file.kdfType === 1 &&
    within(file.kdfIterations, LIMITS.argon2Iterations) &&
    within(file.kdfMemory, LIMITS.argon2MemoryMiB) &&
    within(file.kdfParallelism, LIMITS.argon2Parallelism)
  ) {
    return { kdfType: 1, kdfIterations: file.kdfIterations, kdfMemory: file.kdfMemory, kdfParallelism: file.kdfParallelism };
  }
  throw new Error('Configuração de derivação de chave do arquivo não suportada.');
}

export async function deriveKdfMaterial(password: string, salt: string, kdf: BitwardenKdf, argon2: Argon2Fn = tauriArgon2): Promise<Uint8Array> {
  const saltBytes = enc.encode(salt);
  if (kdf.kdfType === 0) {
    const material = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: buf(saltBytes), iterations: kdf.kdfIterations, hash: 'SHA-256' },
      material,
      256,
    );
    return new Uint8Array(bits);
  }
  const saltHash = new Uint8Array(await crypto.subtle.digest('SHA-256', buf(saltBytes)));
  return argon2(password, saltHash, kdf.kdfMemory * 1024, kdf.kdfIterations, kdf.kdfParallelism);
}

export interface ExportKeys { encKey: Uint8Array; macKey: Uint8Array }

export async function deriveExportKeys(password: string, salt: string, kdf: BitwardenKdf, argon2?: Argon2Fn): Promise<ExportKeys> {
  const material = await deriveKdfMaterial(password, salt, kdf, argon2);
  const keys = { encKey: await hkdfExpand32(material, 'enc'), macKey: await hkdfExpand32(material, 'mac') };
  material.fill(0);
  return keys;
}

export async function encryptEncString(plaintext: Uint8Array, keys: ExportKeys, iv = crypto.getRandomValues(new Uint8Array(16))): Promise<string> {
  const aes = await crypto.subtle.importKey('raw', buf(keys.encKey), 'AES-CBC', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv: buf(iv) }, aes, buf(plaintext)));
  const macInput = new Uint8Array(iv.length + ct.length);
  macInput.set(iv);
  macInput.set(ct, iv.length);
  const mac = await hmacSha256(keys.macKey, macInput);
  return `2.${toBase64(iv)}|${toBase64(ct)}|${toBase64(mac)}`;
}

export async function decryptEncString(encString: string, keys: ExportKeys): Promise<Uint8Array> {
  const match = /^2\.([^|]+)\|([^|]+)\|([^|]+)$/.exec(encString.trim());
  if (!match) throw new Error('Formato de dado cifrado não suportado.');
  const iv = fromBase64(match[1]);
  const ct = fromBase64(match[2]);
  const mac = fromBase64(match[3]);
  if (iv.length !== 16 || mac.length !== 32 || ct.length === 0 || ct.length % 16 !== 0) {
    throw new Error('Dado cifrado corrompido.');
  }
  const macInput = new Uint8Array(iv.length + ct.length);
  macInput.set(iv);
  macInput.set(ct, iv.length);
  const macKey = await crypto.subtle.importKey('raw', buf(keys.macKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  if (!(await crypto.subtle.verify('HMAC', macKey, buf(mac), buf(macInput)))) {
    throw new Error('Senha incorreta ou arquivo alterado.');
  }
  const aes = await crypto.subtle.importKey('raw', buf(keys.encKey), 'AES-CBC', false, ['decrypt']);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: buf(iv) }, aes, buf(ct)));
}

export function isPasswordProtected(doc: unknown): doc is BitwardenPasswordProtectedFile {
  const d = doc as Partial<BitwardenPasswordProtectedFile> | null;
  return !!d && d.encrypted === true && d.passwordProtected === true &&
    typeof d.salt === 'string' && typeof d.encKeyValidation_DO_NOT_EDIT === 'string' && typeof d.data === 'string';
}

export async function encryptBitwardenExport(plainJson: string, password: string, kdf: BitwardenKdf = BITWARDEN_EXPORT_KDF, argon2?: Argon2Fn): Promise<string> {
  if (!password) throw new Error('Defina uma senha para o arquivo.');
  const salt = toBase64(crypto.getRandomValues(new Uint8Array(16)));
  const keys = await deriveExportKeys(password, salt, kdf, argon2);
  const file: BitwardenPasswordProtectedFile = {
    encrypted: true,
    passwordProtected: true,
    salt,
    kdfType: kdf.kdfType,
    kdfIterations: kdf.kdfIterations,
    ...(kdf.kdfType === 1 ? { kdfMemory: kdf.kdfMemory, kdfParallelism: kdf.kdfParallelism } : {}),
    encKeyValidation_DO_NOT_EDIT: await encryptEncString(enc.encode(crypto.randomUUID()), keys),
    data: await encryptEncString(enc.encode(plainJson), keys),
  };
  keys.encKey.fill(0);
  keys.macKey.fill(0);
  return JSON.stringify(file, null, 2);
}

export async function decryptBitwardenExport(file: BitwardenPasswordProtectedFile, password: string, argon2?: Argon2Fn): Promise<string> {
  if (!password.trim()) throw new Error('Informe a senha do arquivo.');
  const keys = await deriveExportKeys(password, file.salt, readKdf(file), argon2);
  try {
    await decryptEncString(file.encKeyValidation_DO_NOT_EDIT, keys).catch(() => {
      throw new Error('Senha do arquivo incorreta.');
    });
    return dec.decode(await decryptEncString(file.data, keys));
  } finally {
    keys.encKey.fill(0);
    keys.macKey.fill(0);
  }
}


function otpauthValue(item: VaultItem): string | null {
  if (!item.totpSeed) return null;
  const opts = item.totpOptions;
  if (!opts || (opts.algorithm === 'SHA1' && opts.digits === 6 && opts.period === 30)) return item.totpSeed;
  const label = encodeURIComponent(item.username || item.title || 'LockPin');
  const issuer = encodeURIComponent(item.title || '');
  return `otpauth://totp/${label}?secret=${item.totpSeed}&issuer=${issuer}&algorithm=${opts.algorithm}&digits=${opts.digits}&period=${opts.period}`;
}

function splitExpiry(expiry: string): { expMonth: string | null; expYear: string | null } {
  const m = /^\s*(\d{1,2})\s*\/\s*(\d{2}|\d{4})\s*$/.exec(expiry || '');
  if (!m) return { expMonth: null, expYear: null };
  return { expMonth: String(Number(m[1])), expYear: m[2].length === 2 ? `20${m[2]}` : m[2] };
}

export interface BitwardenExportSummary { json: BitwardenJson; passkeysAsNotes: number; withAttachments: number }

export function toBitwardenJson(vault: VaultData): BitwardenExportSummary {
  const folderIds = new Map<string, string>();
  const folderFor = (item: VaultItem): string | null => {
    const name = item.tags?.[0];
    if (!name) return null;
    if (!folderIds.has(name)) folderIds.set(name, crypto.randomUUID());
    return folderIds.get(name)!;
  };
  let passkeysAsNotes = 0;
  let withAttachments = 0;

  const items = vault.items.map((item): BitwardenItem => {
    if (item.attachments?.length) withAttachments++;
    const base: BitwardenItem = {
      id: item.id,
      organizationId: null,
      folderId: folderFor(item),
      type: TYPE.login,
      reprompt: 0,
      name: item.title,
      notes: item.note || null,
      favorite: !!item.favorite,
      fields: [],
      collectionIds: null,
      creationDate: item.createdAt,
      revisionDate: item.updatedAt,
    };
    switch (item.type) {
      case 'password':
      case 'totp':
        return {
          ...base,
          type: TYPE.login,
          login: {
            uris: item.url ? [{ uri: item.url, match: null }] : [],
            username: item.username || null,
            password: item.type === 'password' ? item.password || null : null,
            totp: otpauthValue(item),
          },
        };
      case 'note':
        return { ...base, type: TYPE.note, secureNote: { type: 0 } };
      case 'card': {
        const c = item.card;
        return {
          ...base,
          type: TYPE.card,
          card: {
            cardholderName: c?.cardholder || null,
            brand: c?.brand || null,
            number: c?.number?.replace(/\s/g, '') || null,
            ...splitExpiry(c?.expiry ?? ''),
            code: c?.cvc || null,
          },
        };
      }
      case 'identity': {
        const i = item.identity;
        return {
          ...base,
          type: TYPE.identity,
          identity: {
            firstName: i?.firstName || null,
            lastName: i?.lastName || null,
            email: i?.email || null,
            phone: i?.phone || null,
            address1: i?.address || null,
            ssn: i?.document || null,
          },
        };
      }
      case 'passkey': {
        passkeysAsNotes++;
        const p = item.passkey;
        return {
          ...base,
          type: TYPE.note,
          secureNote: { type: 0 },
          fields: [
            { name: 'Credential ID', value: p?.credentialId ?? '', type: 0 },
            { name: 'Chave pública', value: p?.publicKey ?? '', type: 0 },
            { name: 'Provedor', value: p?.provider ?? '', type: 0 },
          ],
        };
      }
    }
  });

  return {
    json: {
      encrypted: false,
      folders: [...folderIds].map(([name, id]) => ({ id, name })),
      items,
    },
    passkeysAsNotes,
    withAttachments,
  };
}


function lines(entries: [string, string | null | undefined][]): string {
  return entries.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n');
}

function joinNote(...parts: (string | null | undefined)[]): string {
  return parts.filter(p => p && p.trim()).join('\n\n');
}

function fieldsText(fields: BitwardenField[] | null | undefined): string {
  const text = lines((fields ?? []).map(f => [f.name || 'Campo', f.value]));
  return text ? `Campos personalizados:\n${text}` : '';
}

function expiryFrom(month?: string | null, year?: string | null): string {
  if (!month && !year) return '';
  return `${(month ?? '').padStart(2, '0')}/${(year ?? '').slice(-2)}`;
}

export function fromBitwardenJson(doc: unknown): ImportResult {
  const d = doc as Partial<BitwardenJson> | null;
  if (!d || !Array.isArray(d.items)) throw new Error('Arquivo não está no formato JSON do Bitwarden.');
  if ((d as { encrypted?: unknown }).encrypted === true) {
    throw new Error('Exportação restrita à conta não pode ser lida fora do Bitwarden. Exporte com a opção "Protegido por senha".');
  }
  const folders = new Map((d.folders ?? []).map(f => [f.id, f.name]));
  const items: Partial<VaultItem>[] = [];
  let skipped = 0;

  for (const bw of d.items) {
    const title = bw.name || 'Sem título';
    const folder = bw.folderId ? folders.get(bw.folderId) : undefined;
    const tags = folder ? [folder] : [];
    const favorite = !!bw.favorite;
    const note = joinNote(bw.notes, fieldsText(bw.fields));

    switch (bw.type) {
      case TYPE.login: {
        const url = bw.login?.uris?.find(u => u.uri)?.uri ?? '';
        const username = bw.login?.username ?? '';
        const password = bw.login?.password ?? '';
        const totp = totpFromValue(bw.login?.totp ?? '');
        if (password || !totp) items.push({ type: 'password', title, url, username, password, note, tags, favorite });
        if (totp) items.push({ ...totpItem({ ...totp, account: totp.account || username }, title), url, tags, favorite, ...(password ? {} : { note }) });
        break;
      }
      case TYPE.note:
        items.push({ type: 'note', title, note, tags, favorite });
        break;
      case TYPE.card: {
        const c = bw.card ?? {};
        items.push({
          type: 'card', title, note, tags, favorite,
          card: {
            number: c.number ?? '',
            expiry: expiryFrom(c.expMonth, c.expYear),
            cvc: c.code ?? '',
            cardholder: c.cardholderName ?? '',
            ...(c.brand ? { brand: c.brand } : {}),
          },
        });
        break;
      }
      case TYPE.identity: {
        const i = bw.identity ?? {};
        const address = [i.address1, i.address2, i.address3, [i.city, i.state].filter(Boolean).join(' - '), i.postalCode, i.country]
          .filter(v => v && String(v).trim()).join(', ');
        items.push({
          type: 'identity', title, tags, favorite,
          note: joinNote(note, lines([['Empresa', i.company], ['Usuário', i.username], ['Passaporte', i.passportNumber], ['CNH', i.licenseNumber]])),
          identity: {
            firstName: [i.firstName, i.middleName].filter(Boolean).join(' '),
            lastName: i.lastName ?? '',
            email: i.email ?? '',
            phone: i.phone ?? '',
            address,
            document: i.ssn ?? '',
          },
        });
        break;
      }
      case TYPE.sshKey: {
        const k = bw.sshKey ?? {};
        items.push({
          type: 'note', title, tags, favorite,
          note: joinNote(lines([['Impressão digital', k.keyFingerprint], ['Chave pública', k.publicKey]]), k.privateKey ? `Chave privada:\n${k.privateKey}` : '', note),
        });
        break;
      }
      default:
        skipped++;
    }
  }
  return { items, skipped };
}

export async function importBitwardenJson(text: string, password: string, argon2?: Argon2Fn): Promise<ImportResult> {
  let doc: unknown;
  try {
    doc = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    throw new Error('Arquivo não é um JSON válido.');
  }
  if (isPasswordProtected(doc)) {
    doc = JSON.parse(await decryptBitwardenExport(doc, password, argon2));
  }
  return fromBitwardenJson(doc);
}

export async function exportBitwardenJson(vault: VaultData, password: string): Promise<{ file: string; passkeysAsNotes: number; withAttachments: number }> {
  const { json, passkeysAsNotes, withAttachments } = toBitwardenJson(vault);
  const file = await encryptBitwardenExport(JSON.stringify(json), password);
  return { file, passkeysAsNotes, withAttachments };
}
