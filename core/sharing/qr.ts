import type { VaultItem } from '@core/vault/types';

export const SHARE_PREFIX = 'LOCKPIN1:';
export const SHARE_TTL_MS = 10 * 60 * 1000;

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_BYTES = 10;
const AAD = new TextEncoder().encode(SHARE_PREFIX);

export interface Share {
  text: string;
  code: string;
  expiresAt: number;
}

type SharedItem = Omit<VaultItem, 'id' | 'attachments' | 'rev' | 'sharedWith' | 'collectionIds' | 'ownerId'>;

interface Envelope {
  v: 1;
  exp: number;
  item: SharedItem;
}

function buf(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

function encodeCode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out.match(/.{4}/g)!.join('-');
}

function decodeCode(code: string): Uint8Array | null {
  const clean = code.toUpperCase().replace(/[\s-]/g, '');
  if (clean.length !== 16) return null;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

async function keyFrom(secret: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', buf(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode('lockpin-share-v1') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export function shareableItem(item: VaultItem): SharedItem {
  const { id: _id, attachments: _a, rev: _r, sharedWith: _s, collectionIds: _c, ownerId: _o, ...rest } = item;
  return rest;
}

export async function createShare(item: VaultItem, now = Date.now()): Promise<Share> {
  const secret = crypto.getRandomValues(new Uint8Array(CODE_BYTES));
  const key = await keyFrom(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const envelope: Envelope = { v: 1, exp: now + SHARE_TTL_MS, item: shareableItem(item) };
  const plain = new TextEncoder().encode(JSON.stringify(envelope));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: buf(iv), additionalData: buf(AAD) }, key, buf(plain)));
  const packed = new Uint8Array(iv.length + ct.length);
  packed.set(iv);
  packed.set(ct, iv.length);
  const code = encodeCode(secret);
  secret.fill(0);
  return { text: SHARE_PREFIX + toBase64Url(packed), code, expiresAt: envelope.exp };
}

export function isShareText(text: string): boolean {
  return text.trim().startsWith(SHARE_PREFIX);
}

export async function openShare(text: string, code: string, now = Date.now()): Promise<Partial<VaultItem>> {
  const trimmed = text.trim();
  if (!isShareText(trimmed)) throw new Error('Não é um compartilhamento do LockPin.');
  const secret = decodeCode(code);
  if (!secret) throw new Error('O código tem 16 letras e números, em 4 grupos.');
  let packed: Uint8Array;
  try {
    packed = fromBase64Url(trimmed.slice(SHARE_PREFIX.length));
  } catch {
    throw new Error('Compartilhamento corrompido.');
  }
  if (packed.length < 12 + 16) throw new Error('Compartilhamento corrompido.');
  const key = await keyFrom(secret);
  secret.fill(0);
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: buf(packed.subarray(0, 12)), additionalData: buf(AAD) },
      key,
      buf(packed.subarray(12)),
    );
  } catch {
    throw new Error('Código incorreto ou compartilhamento alterado.');
  }
  const envelope = JSON.parse(new TextDecoder().decode(plain)) as Envelope;
  if (envelope.v !== 1 || typeof envelope.exp !== 'number' || !envelope.item?.title) {
    throw new Error('Compartilhamento em formato desconhecido.');
  }
  if (now > envelope.exp) throw new Error('Este compartilhamento expirou. Peça um novo.');
  return { ...envelope.item, favorite: false };
}
