import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { createApp } from '../src/server/http';
import {
  createAtRestCipher,
  createAtRestCipherFromEnv,
  isEncryptedValue,
  parseEncryptionKey,
  resolveEncryptionKey,
} from '../src/server/lib/crypto-at-rest';
import { Integrations } from '../src/server/services/integrations-service';
import { IntegrationsStore, type ConnectionRecord } from '../src/server/storage/integrations-store';

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`),
    ),
  );
const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

function makeConnection(overrides: Partial<ConnectionRecord> = {}): ConnectionRecord {
  return {
    id: overrides.id ?? 'conn-1',
    kind: overrides.kind ?? 'sonarr',
    name: overrides.name ?? 'Main Sonarr',
    baseUrl: overrides.baseUrl ?? 'http://sonarr:8989',
    apiKey: overrides.apiKey ?? 'super-secret-api-key',
    enabled: overrides.enabled ?? true,
    checkedAt: overrides.checkedAt ?? 1_700_000_000_000,
    status: overrides.status ?? 'connected',
    detail: overrides.detail ?? 'Connected',
  };
}

/** Flips one bit of the decoded bytes, so the result is always canonical base64url. */
function flipLastBit(value: string): string {
  const bytes = Buffer.from(value, 'base64url');
  bytes[bytes.length - 1]! ^= 1;
  return bytes.toString('base64url');
}

it('resolves optional ENCRYPTION_KEY / ENCRYPTION_KEY_FILE and rejects malformed configurations', () => {
  expect(resolveEncryptionKey({})).toBeNull();
  expect(resolveEncryptionKey({ ENCRYPTION_KEY: '', ENCRYPTION_KEY_FILE: '' })).toBeNull();
  expect(createAtRestCipherFromEnv({})).toBeNull();

  const rawKey = randomBytes(32);
  const base64Key = rawKey.toString('base64');
  const hexLower = rawKey.toString('hex');
  const hexUpper = hexLower.toUpperCase();

  expect(parseEncryptionKey(base64Key)).toEqual(rawKey);
  expect(parseEncryptionKey(hexLower)).toEqual(rawKey);
  expect(parseEncryptionKey(hexUpper)).toEqual(rawKey);
  expect(resolveEncryptionKey({ ENCRYPTION_KEY: base64Key })).toEqual(rawKey);
  expect(resolveEncryptionKey({ ENCRYPTION_KEY: hexLower })).toEqual(rawKey);

  const dir = mkdtempSync(join(tmpdir(), 'match-enc-keyfile-'));
  try {
    const keyFile = join(dir, 'encryption.key');
    writeFileSync(keyFile, `${base64Key}\n`, 'utf8');
    expect(resolveEncryptionKey({ ENCRYPTION_KEY_FILE: keyFile })).toEqual(rawKey);

    expect(() =>
      resolveEncryptionKey({ ENCRYPTION_KEY: base64Key, ENCRYPTION_KEY_FILE: keyFile }),
    ).toThrow('Configure only one');

    const emptyFile = join(dir, 'empty.key');
    writeFileSync(emptyFile, '   \n', 'utf8');
    expect(() => resolveEncryptionKey({ ENCRYPTION_KEY_FILE: emptyFile })).toThrow('empty');
    expect(() => resolveEncryptionKey({ ENCRYPTION_KEY_FILE: join(dir, 'missing.key') })).toThrow(
      'ENCRYPTION_KEY_FILE',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  for (const invalid of [
    '   ',
    'short',
    'a'.repeat(63),
    'a'.repeat(65),
    'g'.repeat(64),
    randomBytes(16).toString('base64'),
    randomBytes(31).toString('base64'),
    randomBytes(33).toString('base64'),
    // Non-canonical trailing padding bits in 32-byte base64 (last data char must end in 00 bits)
    'A'.repeat(42) + 'B=',
    ` ${base64Key}`,
    `${hexLower} `,
  ]) {
    expect(() => parseEncryptionKey(invalid)).toThrow('malformed');
  }
});

it('encrypts and decrypts round-trip with versioned enc:v1 format and random 12-byte IVs', () => {
  const cipher = createAtRestCipher(randomBytes(32));

  for (const sample of ['test-key-123', '', 'yata_秘密_🔑', 'x'.repeat(1024)]) {
    const encryptedA = cipher.encrypt(sample);
    const encryptedB = cipher.encrypt(sample);

    expect(isEncryptedValue(encryptedA)).toBe(true);
    expect(isEncryptedValue(sample)).toBe(false);
    expect(encryptedA).toMatch(/^enc:v1:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]*$/);
    if (sample) expect(encryptedA).not.toContain(sample);
    expect(encryptedA).not.toBe(encryptedB);

    expect(cipher.decrypt(encryptedA)).toBe(sample);
    expect(cipher.decrypt(encryptedB)).toBe(sample);
  }
});

it('detects tampering, malformed payloads, and wrong-key decryption failures', () => {
  const keyA = randomBytes(32);
  const keyB = randomBytes(32);
  const cipherA = createAtRestCipher(keyA);
  const cipherB = createAtRestCipher(keyB);

  const encrypted = cipherA.encrypt('sensitive-integration-token');
  const [, , ivPart, tagPart, ctPart] = encrypted.split(':') as [
    string,
    string,
    string,
    string,
    string,
  ];

  // Tamper with IV, tag, and ciphertext respectively
  expect(() => cipherA.decrypt(`enc:v1:${flipLastBit(ivPart)}:${tagPart}:${ctPart}`)).toThrow(
    'Failed to decrypt',
  );
  expect(() => cipherA.decrypt(`enc:v1:${ivPart}:${flipLastBit(tagPart)}:${ctPart}`)).toThrow(
    'Failed to decrypt',
  );
  expect(() => cipherA.decrypt(`enc:v1:${ivPart}:${tagPart}:${flipLastBit(ctPart)}`)).toThrow(
    'Failed to decrypt',
  );

  // Wrong key fails cleanly without exposing key material
  let wrongKeyError = '';
  try {
    cipherB.decrypt(encrypted);
  } catch (error) {
    wrongKeyError = error instanceof Error ? error.message : String(error);
  }
  expect(wrongKeyError).toContain('Failed to decrypt');
  expect(wrongKeyError).not.toContain(keyA.toString('hex'));
  expect(wrongKeyError).not.toContain(keyB.toString('hex'));

  // Malformed enc:v1 payloads
  for (const malformed of [
    'plaintext',
    'enc:v1:only:three:parts',
    'enc:v1:iv:tag:ct:extra',
    `enc:v1:short:${tagPart}:${ctPart}`,
    `enc:v1:${ivPart}:short:${ctPart}`,
    `enc:v1:${ivPart}!:${tagPart}:${ctPart}`,
  ]) {
    expect(() => cipherA.decrypt(malformed)).toThrow();
  }
});

it('encrypts on write, decrypts on read, and preserves plaintext compatibility in IntegrationsStore', () => {
  const dir = mkdtempSync(join(tmpdir(), 'match-enc-store-'));
  const dbPath = join(dir, 'match.sqlite');
  const key = randomBytes(32);
  const cipher = createAtRestCipher(key);

  try {
    // Unset: plaintext behavior preserved
    const plainStore = new IntegrationsStore(dbPath);
    plainStore.save(makeConnection({ id: 'plain-1', apiKey: 'plain-secret-1' }));
    expect(plainStore.get('plain-1').apiKey).toBe('plain-secret-1');
    plainStore.close();

    const rawAfterPlain = new DatabaseSync(dbPath);
    expect(
      (rawAfterPlain.prepare('SELECT api_key FROM integrations WHERE id = ?').get('plain-1') as any)
        .api_key,
    ).toBe('plain-secret-1');
    rawAfterPlain.close();

    // Enabled: migrates existing plaintext rows on startup (idempotently) and encrypts new writes
    const encStore = new IntegrationsStore(dbPath, cipher);
    encStore.save(
      makeConnection({ id: 'enc-2', name: 'Radarr', kind: 'radarr', apiKey: 'enc-secret-2' }),
    );
    expect(encStore.get('plain-1').apiKey).toBe('plain-secret-1');
    expect(encStore.get('enc-2').apiKey).toBe('enc-secret-2');
    expect(encStore.list().map((c) => c.hasApiKey)).toEqual([true, true]);
    expect(JSON.stringify(encStore.list())).not.toContain('plain-secret-1');
    expect(JSON.stringify(encStore.list())).not.toContain('enc-secret-2');
    expect(JSON.stringify(encStore.list())).not.toContain('enc:v1:');
    encStore.close();

    const rawAfterEnc = new DatabaseSync(dbPath);
    const storedRows = rawAfterEnc
      .prepare('SELECT id, api_key FROM integrations ORDER BY id')
      .all() as Array<{ id: string; api_key: string }>;
    rawAfterEnc.close();
    expect(storedRows).toHaveLength(2);
    for (const row of storedRows) {
      expect(isEncryptedValue(row.api_key)).toBe(true);
      expect(row.api_key).not.toContain('secret');
    }

    // Re-opening with same key is idempotent (already encrypted rows are not re-encrypted)
    const reopened = new IntegrationsStore(dbPath, cipher);
    expect(reopened.get('plain-1').apiKey).toBe('plain-secret-1');
    expect(reopened.get('enc-2').apiKey).toBe('enc-secret-2');
    reopened.close();

    const rawAfterReopen = new DatabaseSync(dbPath);
    const rowsAfterReopen = rawAfterReopen
      .prepare('SELECT id, api_key FROM integrations ORDER BY id')
      .all() as Array<{ id: string; api_key: string }>;
    rawAfterReopen.close();
    expect(rowsAfterReopen).toEqual(storedRows);

    // Wrong key fails when reading encrypted rows
    const wrongCipher = createAtRestCipher(randomBytes(32));
    const wrongStore = new IntegrationsStore(dbPath, wrongCipher);
    expect(() => wrongStore.get('enc-2')).toThrow('Failed to decrypt');
    expect(() => wrongStore.list()).toThrow('Failed to decrypt');
    wrongStore.close();

    // Unset key refuses enc:v1: rows with a clear error explaining ENCRYPTION_KEY is required
    const unsetStore = new IntegrationsStore(dbPath);
    expect(() => unsetStore.get('enc-2')).toThrow('ENCRYPTION_KEY is not configured');
    expect(() => unsetStore.list()).toThrow('ENCRYPTION_KEY is not configured');
    unsetStore.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('fails fast on invalid ENCRYPTION_KEY and surfaces encryptionAtRest status without exposing the key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'match-enc-http-'));
  const origin = 'http://localhost:5178';
  const keyHex = randomBytes(32).toString('hex');
  const keyFile = join(dir, 'enc.key');
  writeFileSync(keyFile, `${randomBytes(32).toString('base64')}\n`, 'utf8');

  expect(() =>
    createApp({ APP_ORIGIN: origin, ENCRYPTION_KEY: 'not-a-valid-key' }, dir, dir),
  ).toThrow('ENCRYPTION_KEY is malformed');
  expect(() =>
    createApp(
      { APP_ORIGIN: origin, ENCRYPTION_KEY: keyHex, ENCRYPTION_KEY_FILE: keyFile },
      dir,
      dir,
    ),
  ).toThrow('Configure only one');

  const receivedKeys: string[] = [];
  const upstream = createServer((req, res) => {
    receivedKeys.push(String(req.headers['x-api-key']));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ appName: 'Sonarr', version: '4.0.1' }));
  });
  const target = await listen(upstream);

  const encryptedDataDir = join(dir, 'encrypted-data');
  const plainDataDir = join(dir, 'plain-data');

  const serverPlain = createApp({ APP_ORIGIN: origin }, plainDataDir, dir);
  const plainBase = await listen(serverPlain);

  const serverEnc = createApp(
    { APP_ORIGIN: origin, ENCRYPTION_KEY_FILE: keyFile },
    encryptedDataDir,
    dir,
  );
  const encBase = await listen(serverEnc);

  try {
    // Plaintext server reports encryptionAtRest: 'plaintext'
    const plainSetup = await fetch(plainBase + '/api/auth/setup', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'test-password' }),
    });
    const plainCookie = plainSetup.headers.get('set-cookie')!.split(';')[0]!;
    const plainInfo = await (
      await fetch(plainBase + '/api/match/info', { headers: { Cookie: plainCookie } })
    ).json();
    expect(plainInfo.encryptionAtRest).toBe('plaintext');

    // Encrypted server reports encryptionAtRest: 'enabled' and never leaks the key
    const encSetup = await fetch(encBase + '/api/auth/setup', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'test-password' }),
    });
    const encState = await encSetup.json();
    const encCookie = encSetup.headers.get('set-cookie')!.split(';')[0]!;
    const encInfoText = await (
      await fetch(encBase + '/api/match/info', { headers: { Cookie: encCookie } })
    ).text();
    const encInfo = JSON.parse(encInfoText);
    expect(encInfo.encryptionAtRest).toBe('enabled');
    expect(encInfoText).not.toContain(keyFile);

    // Save an integration via HTTP API and verify encrypted storage + blank-key edit retention
    const saveRes = await fetch(encBase + '/api/match/integrations', {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        Cookie: encCookie,
        'X-CSRF-Token': encState.csrf,
      },
      body: JSON.stringify({
        action: 'save',
        kind: 'sonarr',
        name: 'Main',
        baseUrl: target,
        apiKey: 'http-secret-api-key',
      }),
    });
    expect(saveRes.status).toBe(200);
    const savedBody = await saveRes.json();
    expect(savedBody.connection.hasApiKey).toBe(true);
    expect(JSON.stringify(savedBody)).not.toContain('http-secret-api-key');

    const rawDb = new DatabaseSync(join(encryptedDataDir, 'match.sqlite'));
    const rawApiKey = (
      rawDb
        .prepare('SELECT api_key FROM integrations WHERE id = ?')
        .get(savedBody.connection.id) as {
        api_key: string;
      }
    ).api_key;
    rawDb.close();
    expect(isEncryptedValue(rawApiKey)).toBe(true);
    expect(rawApiKey).not.toContain('http-secret-api-key');

    // Re-test saved connection to confirm decryption works end-to-end
    const testRes = await fetch(encBase + '/api/match/integrations', {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        Cookie: encCookie,
        'X-CSRF-Token': encState.csrf,
      },
      body: JSON.stringify({ action: 'test', id: savedBody.connection.id }),
    });
    expect(testRes.status).toBe(200);
    expect(receivedKeys).toEqual(['http-secret-api-key', 'http-secret-api-key']);
  } finally {
    await close(serverPlain);
    await serverPlain.drain();
    await close(serverEnc);
    await serverEnc.drain();
    await close(upstream);
    rmSync(dir, { recursive: true, force: true });
  }
});

it('retains encrypted keys across blank-key edits in Integrations service', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'match-enc-service-'));
  const checked: string[] = [];
  const cipher = createAtRestCipher(randomBytes(32));
  const service = new Integrations(
    dir,
    async (row) => {
      checked.push(row.apiKey);
      return 'Connected';
    },
    async () => [],
    { cipher },
  );
  try {
    const created = (await service.execute({
      action: 'save',
      kind: 'sonarr',
      name: 'HD',
      baseUrl: 'http://sonarr:8989',
      apiKey: 'service-secret-key',
    })) as { connection: { id: string } };
    await service.execute({
      action: 'save',
      id: created.connection.id,
      name: 'HD Updated',
      apiKey: '',
    });
    expect(checked).toEqual(['service-secret-key', 'service-secret-key']);
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
