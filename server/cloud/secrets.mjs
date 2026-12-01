import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

/** A salted scrypt hash of a password, as stored on the account. */
export async function hashPassword(password) {
  const salt = randomBytes(16).toString('base64url');
  const hash = (await derive(password, salt, 32, SCRYPT)).toString('base64url');
  return { salt, hash };
}

/** Constant-time check; a missing record still pays the hashing cost. */
export async function checkPassword(password, record) {
  const salt = record?.salt ?? 'voice-suite-missing-account';
  const actual = await derive(password, salt, 32, SCRYPT);
  const expected = Buffer.from(record?.hash ?? '', 'base64url');
  return expected.length === actual.length && timingSafeEqual(actual, expected) && Boolean(record);
}

export function sameSecret(secret, given, expected) {
  const mac = (value) => createHmac('sha256', secret).update(String(value)).digest();
  return timingSafeEqual(mac(given), mac(expected));
}

const keyring = new Map();
function encryptionKey(secret) {
  if (!keyring.has(secret))
    keyring.set(
      secret,
      Buffer.from(hkdfSync('sha256', secret, 'voice-suite-cloud', 'provider-keys-v1', 32)),
    );
  return keyring.get(secret);
}

/** Identifies which provider account created a voice without storing the key in clear. */
export function keyFingerprint(secret, provider, key) {
  return createHmac('sha256', secret)
    .update(`fingerprint:${provider}:${key}`)
    .digest('base64url')
    .slice(0, 22);
}

/**
 * AES-256-GCM sealed provider key. The account and provider are bound as
 * additional data, so a sealed key copied to another account or provider fails.
 */
export function sealKey(secret, actor, provider, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(secret), iv);
  cipher.setAAD(Buffer.from(`${actor}:${provider}`));
  const data = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()]);
  return {
    v: 1,
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    data: data.toString('base64url'),
    hint: key.slice(-4),
    fingerprint: keyFingerprint(secret, provider, key),
    checkedAt: new Date().toISOString(),
  };
}

export function openKey(secret, actor, provider, sealed) {
  if (sealed?.v !== 1) return null;
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      encryptionKey(secret),
      Buffer.from(sealed.iv, 'base64url'),
    );
    decipher.setAAD(Buffer.from(`${actor}:${provider}`));
    decipher.setAuthTag(Buffer.from(sealed.tag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(sealed.data, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return null;
  }
}
