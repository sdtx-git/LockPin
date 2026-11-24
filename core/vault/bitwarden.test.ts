import { describe, it, expect, vi } from 'vitest';
import { createDecipheriv, createHmac, pbkdf2Sync, timingSafeEqual } from 'node:crypto';
import {
  decryptBitwardenExport,
  deriveKdfMaterial,
  encryptBitwardenExport,
  exportBitwardenJson,
  fromBitwardenJson,
  importBitwardenJson,
  readKdf,
} from './bitwarden';
import type { Argon2Fn, BitwardenPasswordProtectedFile } from './bitwarden';
import { importItems } from './import';
import type { VaultData, VaultItem } from './types';

const BITWARDEN_FIXTURE: BitwardenPasswordProtectedFile = {
  encrypted: true,
  passwordProtected: true,
  salt: 'Oy0xcgVRzxQ+9NpB5GLehw==',
  kdfIterations: 100000,
  kdfType: 0,
  encKeyValidation_DO_NOT_EDIT:
    '2.sZs4Jc1HW9rhABzRRYR/gQ==|8kTDaDxafulnybpWoqVX8RAybhVRTr+dffNjms271Y7amQmIE1VSMwLbk+b2vxZb|IqOo6oXQtmv/Xb/GHDi42XG9c9ILePYtP5qq584VWcg=',
  data: '2.D0AXAf7G/XIwq6EC7A0Suw==|4w+m0wHRo25y1T1Syh5wdAUyF8voqEy54waMEsbnK0Nzee959w54ru5D1NntvxZL4HFqkQLyR6jCFkn5g40f+MGJgihS/wvf4NcJJfLiiFo6MEDOQNBkxw7ZBGuHiKfVuBO5u36JgzQtZ8lyFaduGxFszuF5c+URiE9PDh9jY0//poVgHKwuLZuYFIW+f7h6T+shUWK0ya11lcHn/B/CA2xiI+YiKdNZreJrwN0yslpJ/f+MrOzagvftRjt0GNkwveCtwcYUw/zFvqvibUpKeHcRiXs8SaGoHJ5RTm69FbJ7C5tnLwoVT89Af156uvRAXV7yAC4oPcbU/3TGb6hqYosvi1QNyaqG3M9gxS6+AK0C4yWuNbMLDEr+MWiw0SWLVMKQEkCZ4oM+oTCx52otW3+2V9I8Pv3KmmhkvVvE4wBdweOJeRX53Tf5ySkmpIhCfzj6JMmxO+nmTXIhWnJChr4hPVh+ixv1GQK5thIPTCMXmAtXoTIFUx1KWjS6LjOdi2hKQueVI+XZjf0qnY2vTMxRg0ZsLBA2znQTx+DSEqumORb5T/lV73pWZiCNePSAE2msOm7tep+lm4O/VCViCfXjITAY196syhOK0XnhxJvPALchZY8sYRAfuw6hHoDiVr+JUieRoI7eUrhXBp+D6Py9TL/dS/rHe+C2Zhx+xwx2NfGt+xEp8ZAOOCxgZ0UTeSA/abm0Oz7tJIK1n26acQrgbr7rMeBymAX+5L5OWlwI1hGgEBfj6W0rrbSXf3VMfaFXZ5UsXi1VhzQmU3LyWENoDeImXFQj6zMbUSfcVwLsG5Fg8Ee/kO/wJPfG5BO51+/vFqQj6AkaMEcwg5xNrObHYfQ/DMhIn7YDM2zdzbNTdhnobGkz6YRKFPCgFe3EmIEPEpeh9S3eKE9C7MQsrR8jVSiseR/FipJLsN+W7iOwzeXdwxUFlC/0a98bTKvdrbMgNi6ZVXykHY/t2UyEGpxZGTHoZwhX01kiQrwzC4/+v/676ldxPluO9GY7MtrLveCDsiyBz15u43IGHayDEBNT0rqrOKLYmfzwCWoahRLZQrSmepe/FXqgPqRfyWc/Ro+w3sT9dXUkx3B5xxWgSyABowPV48yBUSJuefhKTpqgzkU+LzhNnWHjnxJzzQ2/|IhlRjnyhIoDM85qHX/bY2zaIU5YaRO/iFVTQDd3uFDo=',
};

const FAST_KDF = { kdfType: 0 as const, kdfIterations: 5000 };

function independentDecrypt(file: BitwardenPasswordProtectedFile, password: string): string {
  const material = pbkdf2Sync(password, Buffer.from(file.salt, 'utf8'), file.kdfIterations, 32, 'sha256');
  const expand = (info: string) => createHmac('sha256', material).update(Buffer.concat([Buffer.from(info), Buffer.from([1])])).digest();
  const encKey = expand('enc');
  const macKey = expand('mac');
  const [type, rest] = file.data.split('.');
  expect(type).toBe('2');
  const [iv, ct, mac] = rest.split('|').map(p => Buffer.from(p, 'base64'));
  const expected = createHmac('sha256', macKey).update(Buffer.concat([iv, ct])).digest();
  expect(timingSafeEqual(expected, mac)).toBe(true);
  const decipher = createDecipheriv('aes-256-cbc', encKey, iv);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

function vaultWith(items: Partial<VaultItem>[]): VaultData {
  const now = '2026-11-24T10:00:00.000Z';
  return {
    items: items.map((i, n) => ({
      id: `item-${n}`, title: `Item ${n}`, type: 'password', tags: [], favorite: false,
      ownerId: '', collectionIds: [], sharedWith: [], createdAt: now, updatedAt: now, ...i,
    }) as VaultItem),
    trash: [], collections: [], organizations: [], auditLogs: [], folders: [], version: 1,
  };
}

describe('derivação de chave (vetores do SDK do Bitwarden)', () => {
  it('PBKDF2-SHA256 usa os bytes UTF-8 do salt', async () => {
    const material = await deriveKdfMaterial('67t9b5g67$%Dh89n', 'test_key', { kdfType: 0, kdfIterations: 10000 });
    expect([...material]).toEqual([
      31, 79, 104, 226, 150, 71, 177, 90, 194, 80, 172, 209, 17, 129, 132, 81, 138, 167,
      69, 167, 254, 149, 2, 27, 39, 197, 64, 42, 22, 195, 86, 75,
    ]);
  });

  it('Argon2id recebe o SHA-256 do salt e a memória em KiB', async () => {
    const argon2 = vi.fn<Argon2Fn>(async () => new Uint8Array(32));
    await deriveKdfMaterial('67t9b5g67$%Dh89n', 'test_key', { kdfType: 1, kdfIterations: 4, kdfMemory: 32, kdfParallelism: 2 }, argon2);
    const [password, salt, memoryKiB, iterations, parallelism] = argon2.mock.calls[0];
    expect(password).toBe('67t9b5g67$%Dh89n');
    expect(Buffer.from(salt).toString('hex')).toBe('92488e1e3eeecdf99f3ed2ce59233efb4b4fb612d5655c0ce9ea52b5a502e655');
    expect([memoryKiB, iterations, parallelism]).toEqual([32 * 1024, 4, 2]);
  });

  it('recusa parâmetros de KDF fora dos limites', () => {
    expect(() => readKdf({ kdfType: 0, kdfIterations: 1_000_000_000 })).toThrow();
    expect(() => readKdf({ kdfType: 0, kdfIterations: 1000 })).toThrow();
    expect(() => readKdf({ kdfType: 1, kdfIterations: 3, kdfMemory: 4096, kdfParallelism: 4 })).toThrow();
    expect(() => readKdf({ kdfType: 7, kdfIterations: 600000 })).toThrow();
    expect(readKdf({ kdfType: 1, kdfIterations: 3, kdfMemory: 64, kdfParallelism: 4 })).toEqual({ kdfType: 1, kdfIterations: 3, kdfMemory: 64, kdfParallelism: 4 });
  });
});

describe('arquivo protegido por senha', () => {
  it('é decifrável por uma implementação independente do formato', async () => {
    const plain = JSON.stringify({ encrypted: false, folders: [], items: [{ type: 2, name: 'ç ã 🔐' }] });
    const file = JSON.parse(await encryptBitwardenExport(plain, 'senha-forte', FAST_KDF));
    expect(file).toMatchObject({ encrypted: true, passwordProtected: true, kdfType: 0, kdfIterations: 5000 });
    expect(independentDecrypt(file, 'senha-forte')).toBe(plain);
    expect(await decryptBitwardenExport(file, 'senha-forte')).toBe(plain);
  });

  it('usa 600.000 iterações de PBKDF2 por padrão, como o Bitwarden', async () => {
    const file = JSON.parse(await encryptBitwardenExport('{}', 'x'));
    expect(file.kdfType).toBe(0);
    expect(file.kdfIterations).toBe(600_000);
    expect(file.kdfMemory).toBeUndefined();
  });

  it('recusa senha errada no arquivo real exportado pelo Bitwarden', async () => {
    await expect(decryptBitwardenExport(BITWARDEN_FIXTURE, 'senha-errada')).rejects.toThrow('Senha do arquivo incorreta.');
  });

  it('detecta alteração no conteúdo cifrado', async () => {
    const file = JSON.parse(await encryptBitwardenExport('{"a":1}', 'senha', FAST_KDF));
    const [head, ct, mac] = file.data.split('|');
    const flipped = Buffer.from(ct, 'base64');
    flipped[0] ^= 1;
    file.data = [head, flipped.toString('base64'), mac].join('|');
    await expect(decryptBitwardenExport(file, 'senha')).rejects.toThrow();
  });

  it('exige senha', async () => {
    await expect(decryptBitwardenExport(BITWARDEN_FIXTURE, '  ')).rejects.toThrow('Informe a senha do arquivo.');
    await expect(encryptBitwardenExport('{}', '')).rejects.toThrow();
  });
});

describe('conversão de itens', () => {
  const vault = vaultWith([
    { type: 'password', title: 'GitHub', url: 'https://github.com', username: 'ana', password: 'p@ss', note: 'nota', tags: ['Trabalho'], favorite: true },
    { type: 'totp', title: 'Banco', username: 'ana', totpSeed: 'JBSWY3DPEHPK3PXP', totpOptions: { algorithm: 'SHA256', digits: 8, period: 60 } },
    { type: 'note', title: 'Wi-Fi', note: 'senha: 123' },
    { type: 'card', title: 'Visa', card: { number: '4111 1111 1111 1111', expiry: '07/29', cvc: '123', cardholder: 'ANA S', brand: 'Visa' } },
    { type: 'identity', title: 'Eu', identity: { firstName: 'Ana', lastName: 'Silva', email: 'a@x.com', phone: '11', address: 'Rua A, 1', document: '123.456.789-00' } },
    { type: 'passkey', title: 'Site', passkey: { credentialId: 'cid', publicKey: 'pk', provider: 'site.com' } },
  ]);

  it('exporta e reimporta todos os tipos sem perder dados', async () => {
    const { file, passkeysAsNotes } = await exportBitwardenJson(vault, 'senha');
    expect(passkeysAsNotes).toBe(1);
    const { items, skipped } = await importBitwardenJson(file, 'senha');
    expect(skipped).toBe(0);
    const imported = importItems(vaultWith([]), items).items;

    const login = imported.find(i => i.title === 'GitHub')!;
    expect(login).toMatchObject({ type: 'password', url: 'https://github.com', username: 'ana', password: 'p@ss', note: 'nota', tags: ['Trabalho'], favorite: true });

    const totp = imported.find(i => i.title === 'Banco')!;
    expect(totp).toMatchObject({ type: 'totp', totpSeed: 'JBSWY3DPEHPK3PXP', totpOptions: { algorithm: 'SHA256', digits: 8, period: 60 } });

    expect(imported.find(i => i.title === 'Wi-Fi')).toMatchObject({ type: 'note', note: 'senha: 123' });
    expect(imported.find(i => i.title === 'Visa')!.card).toEqual({ number: '4111111111111111', expiry: '07/29', cvc: '123', cardholder: 'ANA S', brand: 'Visa' });
    expect(imported.find(i => i.title === 'Eu')!.identity).toEqual({ firstName: 'Ana', lastName: 'Silva', email: 'a@x.com', phone: '11', address: 'Rua A, 1', document: '123.456.789-00' });

    const passkey = imported.find(i => i.title === 'Site')!;
    expect(passkey.type).toBe('note');
    expect(passkey.note).toContain('Credential ID: cid');
  });

  it('importa o JSON sem criptografia do Bitwarden', async () => {
    const json = {
      encrypted: false,
      folders: [{ id: 'f1', name: 'Pessoal' }],
      items: [
        { id: 'x', folderId: 'f1', type: 1, name: 'login', notes: null, favorite: false, fields: [{ name: 'PIN', value: '9999', type: 1 }],
          login: { uris: [{ uri: 'https://example.com', match: 1 }], username: 'username', password: 'password', totp: 'otpauth://totp/Ex:u?secret=JBSWY3DPEHPK3PXP&issuer=Ex' } },
        { type: 5, name: 'Servidor', sshKey: { privateKey: '-----BEGIN-----', publicKey: 'ssh-ed25519 AAA', keyFingerprint: 'SHA256:x' } },
        { type: 6, name: 'Conta bancária' },
      ],
    };
    const { items, skipped } = await importBitwardenJson(JSON.stringify(json), '');
    expect(skipped).toBe(1);
    expect(items[0]).toMatchObject({ type: 'password', title: 'login', url: 'https://example.com', username: 'username', password: 'password', tags: ['Pessoal'] });
    expect(items[0].note).toContain('PIN: 9999');
    expect(items[1]).toMatchObject({ type: 'totp', title: 'login', totpSeed: 'JBSWY3DPEHPK3PXP', tags: ['Pessoal'] });
    expect(items[2]).toMatchObject({ type: 'note', title: 'Servidor' });
    expect(items[2].note).toContain('Chave privada:\n-----BEGIN-----');
  });

  it('explica que a exportação restrita à conta não é suportada', () => {
    expect(() => fromBitwardenJson({ encrypted: true, encKeyValidation_DO_NOT_EDIT: '2.a|b|c', items: [], folders: [] }))
      .toThrow('Protegido por senha');
  });

  it('recusa conteúdo que não é JSON', async () => {
    await expect(importBitwardenJson('name,login_uri', '')).rejects.toThrow('JSON válido');
  });
});
