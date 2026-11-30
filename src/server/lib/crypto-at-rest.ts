import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const ENCRYPTED_VALUE_PREFIX = 'enc:v1:';

const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;
const KEY_LENGTH_BYTES = 32;
const HEX_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;
const BASE64_KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

export interface AtRestCipher {
  encrypt(plaintext: string): string;
  decrypt(value: string): string;
}

export function isEncryptedValue(value: string): boolean {
  return value.startsWith(ENCRYPTED_VALUE_PREFIX);
}

/**
 * Parses a 32-byte encryption key from 64 hex characters or canonical 32-byte base64.
 * Fails fast with a clear error when key material is malformed.
 */
export function parseEncryptionKey(rawKey: string): Buffer {
  if (HEX_KEY_PATTERN.test(rawKey)) {
    return Buffer.from(rawKey, 'hex');
  }
  if (BASE64_KEY_PATTERN.test(rawKey)) {
    const key = Buffer.from(rawKey, 'base64');
    if (key.length === KEY_LENGTH_BYTES && key.toString('base64') === rawKey) {
      return key;
    }
  }
  throw new Error(
    'ENCRYPTION_KEY is malformed: expected a 32-byte base64 string or 64-character hex string.',
  );
}

/**
 * Resolves the optional encryption key from ENCRYPTION_KEY or ENCRYPTION_KEY_FILE.
 * Returns null when neither is set; throws if both are configured or key material is invalid.
 */
export function resolveEncryptionKey(env: Record<string, string | undefined>): Buffer | null {
  const inline = env.ENCRYPTION_KEY;
  const filePath = env.ENCRYPTION_KEY_FILE;
  const hasInline = inline !== undefined && inline !== '';
  const hasFile = filePath !== undefined && filePath !== '';

  if (hasInline && hasFile) {
    throw new Error('Configure only one of ENCRYPTION_KEY or ENCRYPTION_KEY_FILE.');
  }
  if (!hasInline && !hasFile) {
    return null;
  }

  let rawKey: string;
  if (hasFile) {
    try {
      rawKey = readFileSync(filePath, 'utf8').trim();
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? ` (${error.code})`
          : '';
      throw new Error(`Could not read ENCRYPTION_KEY_FILE${code}.`);
    }
    if (!rawKey) {
      throw new Error(
        'ENCRYPTION_KEY_FILE is empty: expected a 32-byte base64 string or 64-character hex string.',
      );
    }
  } else {
    rawKey = inline!;
  }

  return parseEncryptionKey(rawKey);
}

export function createAtRestCipher(key: Buffer): AtRestCipher {
  if (key.length !== KEY_LENGTH_BYTES) {
    throw new Error(`Encryption key must be ${KEY_LENGTH_BYTES} bytes.`);
  }
  const keyCopy = Buffer.from(key);

  return {
    encrypt(plaintext: string): string {
      const iv = randomBytes(IV_LENGTH_BYTES);
      const cipher = createCipheriv('aes-256-gcm', keyCopy, iv, {
        authTagLength: AUTH_TAG_LENGTH_BYTES,
      });
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `${ENCRYPTED_VALUE_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${ciphertext.toString('base64url')}`;
    },

    decrypt(value: string): string {
      if (!isEncryptedValue(value)) {
        throw new Error('Value is not in enc:v1 format.');
      }
      const parts = value.split(':');
      if (parts.length !== 5) {
        throw new Error('Malformed encrypted value.');
      }
      const [, , ivPart, tagPart, ciphertextPart] = parts as [
        string,
        string,
        string,
        string,
        string,
      ];
      if (
        !ivPart ||
        !tagPart ||
        !BASE64URL_PATTERN.test(ivPart) ||
        !BASE64URL_PATTERN.test(tagPart) ||
        !BASE64URL_PATTERN.test(ciphertextPart)
      ) {
        throw new Error('Malformed encrypted value.');
      }

      const iv = Buffer.from(ivPart, 'base64url');
      const tag = Buffer.from(tagPart, 'base64url');
      const ciphertext = Buffer.from(ciphertextPart, 'base64url');

      if (
        iv.length !== IV_LENGTH_BYTES ||
        tag.length !== AUTH_TAG_LENGTH_BYTES ||
        iv.toString('base64url') !== ivPart ||
        tag.toString('base64url') !== tagPart ||
        ciphertext.toString('base64url') !== ciphertextPart
      ) {
        throw new Error('Malformed encrypted value.');
      }

      try {
        const decipher = createDecipheriv('aes-256-gcm', keyCopy, iv, {
          authTagLength: AUTH_TAG_LENGTH_BYTES,
        });
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      } catch {
        throw new Error('Failed to decrypt value: wrong ENCRYPTION_KEY or corrupted ciphertext.');
      }
    },
  };
}

export function createAtRestCipherFromEnv(
  env: Record<string, string | undefined>,
): AtRestCipher | null {
  const key = resolveEncryptionKey(env);
  return key ? createAtRestCipher(key) : null;
}
