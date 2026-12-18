import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';
import QRCode from 'qrcode';
import { withRedis } from './redis.js';
import { getSecurityKeyPrefix, hashSecurityKey } from './securityStore.js';

// Stage 5 TOTP MFA storage and verification.
// - Secrets are stored only encrypted with AES-256-GCM using MFA_ENCRYPTION_KEY.
// - Recovery codes are random and stored only as SHA-256 hashes.
// - Challenges, enrollment attempts and epochs are stored in Redis; there is no
//   in-memory fallback. Redis errors propagate and callers fail closed with 503.
// - Secrets, TOTP codes and recovery codes are never logged.

export class MfaUnavailableError extends Error {
  constructor(message = 'MFA service is unavailable') {
    super(message);
    this.name = 'MfaUnavailableError';
  }
}

const TOTP_PERIOD_SECONDS = 30;
const TOTP_DIGITS = 6;
const TOTP_WINDOW = 1;
const ENCRYPTION_AAD = Buffer.from('nexa-mfa-secret-v1');
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function readEnvInt(name: string, fallback: number, min: number, max: number): number {
  const rawText = (process.env[name] || '').trim();
  if (!rawText) return fallback;
  const raw = Number(rawText);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

export function getMfaEncryptionKey(): Buffer | null {
  const raw = (process.env.MFA_ENCRYPTION_KEY || '').trim();
  if (!raw) return null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  try {
    const buffer = Buffer.from(raw, 'base64');
    if (buffer.length === 32) return buffer;
  } catch {
    return null;
  }
  return null;
}

export function isMfaEncryptionConfigured(): boolean {
  return getMfaEncryptionKey() !== null;
}

function requireEncryptionKey(): Buffer {
  const key = getMfaEncryptionKey();
  if (!key) throw new MfaUnavailableError('MFA encryption key is not configured');
  return key;
}

export function encryptMfaSecret(secret: string): string {
  const key = requireEncryptionKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(ENCRYPTION_AAD);
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

export function decryptMfaSecret(encoded: string): string {
  const key = requireEncryptionKey();
  const parts = encoded.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new MfaUnavailableError();
  try {
    const iv = Buffer.from(parts[1] ?? '', 'base64');
    const tag = Buffer.from(parts[2] ?? '', 'base64');
    const ciphertext = Buffer.from(parts[3] ?? '', 'base64');
    if (iv.length !== 12 || tag.length !== 16) throw new Error('invalid encrypted secret');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(ENCRYPTION_AAD);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new MfaUnavailableError();
  }
}

// ===== TOTP (RFC 6238, SHA-1, 6 digits, 30 s) =====

function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

function base32Decode(input: string): Buffer {
  const cleaned = input.toUpperCase().replace(/=+$/g, '').replace(/[^A-Z2-7]/g, '');
  if (!cleaned) throw new MfaUnavailableError();
  let bits = 0;
  let value = 0;
  const output: number[] = [];
  for (const char of cleaned) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new MfaUnavailableError();
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function generateTotpCode(secret: string, timestamp = Date.now()): string {
  const counter = Math.floor(timestamp / 1000 / TOTP_PERIOD_SECONDS);
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', base32Decode(secret)).update(counterBuffer).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

// Returns the matching TOTP time-step counter (or null) so callers can enforce
// single-use of each code with consumeTotpStep.
function findMatchingTotpStep(secret: string, code: string, timestamp = Date.now()): number | null {
  const normalized = code.trim();
  if (!/^\d{6}$/.test(normalized)) return null;
  const candidate = Buffer.from(normalized);
  const currentStep = Math.floor(timestamp / 1000 / TOTP_PERIOD_SECONDS);
  for (let offset = -TOTP_WINDOW; offset <= TOTP_WINDOW; offset += 1) {
    const step = currentStep + offset;
    const expected = Buffer.from(generateTotpCode(secret, step * TOTP_PERIOD_SECONDS * 1000));
    if (expected.length === candidate.length && timingSafeEqual(expected, candidate)) {
      return step;
    }
  }
  return null;
}

export function verifyTotpCode(secret: string, code: string, timestamp = Date.now()): boolean {
  return findMatchingTotpStep(secret, code, timestamp) !== null;
}

// Replay protection: only a time-step strictly newer than the last consumed step
// for this secret is accepted. The marker outlives the full acceptance window of
// the last accepted step so an old code cannot be replayed after it expires.
const TOTP_LAST_STEP_TTL_MS = 5 * 60_000;
const CONSUME_TOTP_STEP_SCRIPT = `
local last = tonumber(redis.call('GET', KEYS[1]) or '-1')
if last == nil then last = -1 end
local step = tonumber(ARGV[1])
if step <= last then
  return 0
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 1
`;

async function consumeTotpStep(email: string, secret: string, step: number): Promise<boolean> {
  const key = `${getSecurityKeyPrefix()}mfa:laststep:${emailHash(email)}:${hashSecurityKey(secret)}`;
  const raw = await withRedis((redis) =>
    redis.eval(CONSUME_TOTP_STEP_SCRIPT, 1, key, String(step), String(TOTP_LAST_STEP_TTL_MS)),
  );
  return Number(raw) === 1;
}

// ===== Recovery codes =====

export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function hashRecoveryCode(code: string): string {
  return createHash('sha256').update(normalizeRecoveryCode(code)).digest('hex');
}

function generateRecoveryCode(): string {
  let chars = '';
  for (let index = 0; index < 12; index += 1) {
    chars += RECOVERY_ALPHABET[randomInt(0, RECOVERY_ALPHABET.length)];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

export function generateRecoveryCodes(count = 10): { plain: string[]; hashes: string[] } {
  const plain = new Set<string>();
  while (plain.size < count) plain.add(generateRecoveryCode());
  const list = [...plain];
  return { plain: list, hashes: list.map(hashRecoveryCode) };
}

// ===== Redis keys and records =====

function emailHash(email: string): string {
  return hashSecurityKey(email.trim().toLowerCase());
}

function adminMfaKey(email: string): string {
  return `${getSecurityKeyPrefix()}mfa:admin:${emailHash(email)}`;
}

function pendingKey(email: string): string {
  return `${getSecurityKeyPrefix()}mfa:pending:${emailHash(email)}`;
}

function enrollTriesKey(email: string): string {
  return `${getSecurityKeyPrefix()}mfa:enroll-tries:${emailHash(email)}`;
}

function epochKey(email: string): string {
  return `${getSecurityKeyPrefix()}mfa:epoch:${emailHash(email)}`;
}

function challengeKey(tokenHash: string): string {
  return `${getSecurityKeyPrefix()}mfa:challenge:${tokenHash}`;
}

function challengeTriesKey(tokenHash: string): string {
  return `${getSecurityKeyPrefix()}mfa:challenge-tries:${tokenHash}`;
}

export interface MfaRecord {
  enabled: boolean;
  secretEncrypted: string;
  recoveryCodes: string[];
  enrolledAt: number;
  updatedAt: number;
}

interface MfaPending {
  secretEncrypted: string;
  expiresAt: number;
}

async function readMfaRecord(email: string): Promise<MfaRecord | null> {
  const raw = await withRedis((redis) => redis.get(adminMfaKey(email)));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.enabled !== 'boolean' ||
      typeof parsed.secretEncrypted !== 'string' ||
      !Array.isArray(parsed.recoveryCodes) ||
      !parsed.recoveryCodes.every((item) => typeof item === 'string') ||
      typeof parsed.enrolledAt !== 'number' ||
      typeof parsed.updatedAt !== 'number'
    ) {
      throw new Error('invalid mfa record');
    }
    return {
      enabled: parsed.enabled,
      secretEncrypted: parsed.secretEncrypted,
      recoveryCodes: parsed.recoveryCodes as string[],
      enrolledAt: parsed.enrolledAt,
      updatedAt: parsed.updatedAt,
    };
  } catch {
    throw new MfaUnavailableError('MFA data is invalid');
  }
}

export async function isMfaEnabled(email: string): Promise<boolean> {
  const record = await readMfaRecord(email);
  return Boolean(record?.enabled);
}

export async function getMfaStatus(email: string): Promise<{
  enabled: boolean;
  recoveryCodesRemaining: number;
  mfaConfigured: boolean;
}> {
  const record = await readMfaRecord(email);
  return {
    enabled: Boolean(record?.enabled),
    recoveryCodesRemaining: record?.enabled ? record.recoveryCodes.length : 0,
    mfaConfigured: isMfaEncryptionConfigured(),
  };
}

const INCR_EPOCH_SCRIPT = `return redis.call('INCR', KEYS[1])`;

export async function getMfaEpoch(email: string): Promise<number> {
  const raw = await withRedis((redis) => redis.get(epochKey(email)));
  if (raw === null) return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) throw new MfaUnavailableError('MFA epoch is invalid');
  return parsed;
}

export async function incrementMfaEpoch(email: string): Promise<number> {
  const raw = await withRedis((redis) => redis.eval(INCR_EPOCH_SCRIPT, 1, epochKey(email)));
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) throw new MfaUnavailableError('MFA epoch is invalid');
  return parsed;
}

// ===== Enrollment =====

function enrollmentTtlMs(): number {
  return readEnvInt('MFA_ENROLLMENT_TTL_MINUTES', 10, 1, 60) * 60_000;
}

function maxMfaAttempts(): number {
  return readEnvInt('MFA_MAX_ATTEMPTS', 5, 1, 20);
}

export type EnrollmentStartResult =
  | { status: 'started'; otpauthUrl: string; qrCodeDataUrl: string; expiresInSeconds: number }
  | { status: 'already_enabled' };

export async function startMfaEnrollment(email: string): Promise<EnrollmentStartResult> {
  if (await isMfaEnabled(email)) return { status: 'already_enabled' };
  requireEncryptionKey();
  const normalizedEmail = email.trim().toLowerCase();
  const secret = generateTotpSecret();
  const secretEncrypted = encryptMfaSecret(secret);
  const ttlMs = enrollmentTtlMs();
  const now = Date.now();
  const pending = JSON.stringify({ secretEncrypted, expiresAt: now + ttlMs } satisfies MfaPending);
  const issuer = (process.env.MFA_ISSUER || 'NEXA Smart Home').trim() || 'NEXA Smart Home';
  const label = encodeURIComponent(`${issuer}:${normalizedEmail}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  const otpauthUrl = `otpauth://totp/${label}?${params.toString()}`;
  const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl, {
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 256,
  });
  await withRedis(async (redis) => {
    await redis.set(pendingKey(normalizedEmail), pending, 'PX', ttlMs);
    await redis.del(enrollTriesKey(normalizedEmail));
  });
  return {
    status: 'started',
    otpauthUrl,
    qrCodeDataUrl,
    expiresInSeconds: Math.floor(ttlMs / 1000),
  };
}

const RECORD_ENROLL_FAILURE_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
if current >= tonumber(ARGV[2]) then
  redis.call('DEL', KEYS[2])
  return {current, 1}
end
return {current, 0}
`;

const CONSUME_ENROLL_CONFIRM_SCRIPT = `
local pending = redis.call('GET', KEYS[1])
if not pending then
  return 0
end
redis.call('DEL', KEYS[1])
redis.call('DEL', KEYS[3])
redis.call('SET', KEYS[2], ARGV[1])
return 1
`;

export type EnrollmentConfirmResult =
  | { status: 'confirmed'; recoveryCodes: string[]; mfaEpoch: number }
  | { status: 'not_pending' }
  | { status: 'invalid' }
  | { status: 'locked' };

export async function confirmMfaEnrollment(email: string, code: string): Promise<EnrollmentConfirmResult> {
  const normalizedEmail = email.trim().toLowerCase();
  const pendingRaw = await withRedis((redis) => redis.get(pendingKey(normalizedEmail)));
  if (!pendingRaw) return { status: 'not_pending' };
  let pending: MfaPending;
  try {
    const parsed = JSON.parse(pendingRaw) as Record<string, unknown>;
    if (typeof parsed.secretEncrypted !== 'string' || typeof parsed.expiresAt !== 'number') {
      throw new Error('invalid pending enrollment');
    }
    pending = { secretEncrypted: parsed.secretEncrypted, expiresAt: parsed.expiresAt };
  } catch {
    await withRedis((redis) => redis.del(pendingKey(normalizedEmail)));
    return { status: 'not_pending' };
  }
  if (pending.expiresAt <= Date.now()) {
    await withRedis((redis) => redis.del(pendingKey(normalizedEmail)));
    return { status: 'not_pending' };
  }
  requireEncryptionKey();
  const secret = decryptMfaSecret(pending.secretEncrypted);
  const matchedStep = findMatchingTotpStep(secret, code);
  const stepAccepted = matchedStep !== null && (await consumeTotpStep(normalizedEmail, secret, matchedStep));
  if (!stepAccepted) {
    const ttl = Math.max(1000, pending.expiresAt - Date.now());
    const raw = await withRedis((redis) =>
      redis.eval(
        RECORD_ENROLL_FAILURE_SCRIPT,
        2,
        enrollTriesKey(normalizedEmail),
        pendingKey(normalizedEmail),
        String(ttl),
        String(maxMfaAttempts()),
      ),
    );
    const locked = Array.isArray(raw) && Number(raw[1]) === 1;
    return { status: locked ? 'locked' : 'invalid' };
  }

  const recovery = generateRecoveryCodes();
  const now = Date.now();
  const record: MfaRecord = {
    enabled: true,
    secretEncrypted: pending.secretEncrypted,
    recoveryCodes: recovery.hashes,
    enrolledAt: now,
    updatedAt: now,
  };
  const consumed = await withRedis((redis) =>
    redis.eval(
      CONSUME_ENROLL_CONFIRM_SCRIPT,
      3,
      pendingKey(normalizedEmail),
      adminMfaKey(normalizedEmail),
      enrollTriesKey(normalizedEmail),
      JSON.stringify(record),
    ),
  );
  if (Number(consumed) !== 1) return { status: 'not_pending' };
  const mfaEpoch = await incrementMfaEpoch(normalizedEmail);
  return { status: 'confirmed', recoveryCodes: recovery.plain, mfaEpoch };
}

// ===== Login MFA challenge =====

function challengeTtlMs(): number {
  return readEnvInt('MFA_CHALLENGE_TTL_MINUTES', 5, 1, 30) * 60_000;
}

export async function createMfaChallenge(email: string): Promise<{
  mfaToken: string;
  expiresInSeconds: number;
}> {
  const normalizedEmail = email.trim().toLowerCase();
  const mfaToken = randomBytes(32).toString('base64url');
  const tokenHash = hashSecurityKey(mfaToken);
  const ttlMs = challengeTtlMs();
  const now = Date.now();
  const record = JSON.stringify({
    email: normalizedEmail,
    createdAt: now,
    expiresAt: now + ttlMs,
  });
  await withRedis((redis) => redis.set(challengeKey(tokenHash), record, 'PX', ttlMs));
  return { mfaToken, expiresInSeconds: Math.floor(ttlMs / 1000) };
}

const RECORD_CHALLENGE_FAILURE_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
if current >= tonumber(ARGV[2]) then
  redis.call('DEL', KEYS[2])
  redis.call('DEL', KEYS[1])
  return {current, 1}
end
return {current, 0}
`;

const CONSUME_CHALLENGE_SCRIPT = `
local value = redis.call('GET', KEYS[1])
if value then
  redis.call('DEL', KEYS[1])
  redis.call('DEL', KEYS[2])
  return value
end
return nil
`;

const CONSUME_RECOVERY_SCRIPT = `
local challengeMode = ARGV[3] == 'challenge'
if challengeMode and redis.call('EXISTS', KEYS[1]) == 0 then
  return cjson.encode({status='expired'})
end
local raw = redis.call('GET', KEYS[2])
if not raw then
  return cjson.encode({status='invalid'})
end
local rec = cjson.decode(raw)
local hashes = rec['recoveryCodes']
if not hashes then
  return cjson.encode({status='invalid'})
end
local found = 0
for i = 1, #hashes do
  if hashes[i] == ARGV[1] then
    table.remove(hashes, i)
    found = 1
    break
  end
end
if found == 0 then
  return cjson.encode({status='not_found'})
end
rec['recoveryCodes'] = hashes
rec['updatedAt'] = tonumber(ARGV[2])
redis.call('SET', KEYS[2], cjson.encode(rec))
if challengeMode then
  redis.call('DEL', KEYS[1])
  redis.call('DEL', KEYS[3])
end
return cjson.encode({status='ok', remaining=#hashes})
`;

export type MfaLoginResult =
  | {
      status: 'ok';
      email: string;
      method: 'totp' | 'recovery_code';
      mfaEpoch: number;
      recoveryCodesRemaining: number;
    }
  | { status: 'failed'; email?: string; attempts: number; locked: boolean }
  | { status: 'invalid' }
  | { status: 'locked' };

async function getChallenge(tokenHash: string): Promise<{ email: string; expiresAt: number } | null> {
  const raw = await withRedis((redis) => redis.get(challengeKey(tokenHash)));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.email !== 'string' || typeof parsed.expiresAt !== 'number') return null;
    return { email: parsed.email, expiresAt: parsed.expiresAt };
  } catch {
    return null;
  }
}

async function recordChallengeFailure(
  tokenHash: string,
  email: string,
  expiresAt: number,
): Promise<{ attempts: number; locked: boolean }> {
  const ttl = Math.max(1000, expiresAt - Date.now());
  const raw = await withRedis((redis) =>
    redis.eval(
      RECORD_CHALLENGE_FAILURE_SCRIPT,
      2,
      challengeTriesKey(tokenHash),
      challengeKey(tokenHash),
      String(ttl),
      String(maxMfaAttempts()),
    ),
  );
  const attempts = Array.isArray(raw) ? Number(raw[0]) || 0 : 0;
  const locked = Array.isArray(raw) && Number(raw[1]) === 1;
  void email;
  return { attempts, locked };
}

export async function verifyMfaLogin(mfaToken: string, code: string): Promise<MfaLoginResult> {
  const tokenHash = hashSecurityKey(mfaToken);
  const challenge = await getChallenge(tokenHash);
  if (!challenge) return { status: 'invalid' };
  if (challenge.expiresAt <= Date.now()) {
    await withRedis((redis) => redis.del(challengeKey(tokenHash)));
    return { status: 'invalid' };
  }
  requireEncryptionKey();
  const record = await readMfaRecord(challenge.email);
  if (!record?.enabled) {
    await withRedis((redis) => redis.del(challengeKey(tokenHash)));
    return { status: 'invalid' };
  }
  const secret = decryptMfaSecret(record.secretEncrypted);
  const normalizedCode = code.trim();

  if (/^\d{6}$/.test(normalizedCode)) {
    const matchedStep = findMatchingTotpStep(secret, normalizedCode);
    const stepAccepted = matchedStep !== null && (await consumeTotpStep(challenge.email, secret, matchedStep));
    if (!stepAccepted) {
      const failure = await recordChallengeFailure(tokenHash, challenge.email, challenge.expiresAt);
      return { status: 'failed', email: challenge.email, ...failure };
    }
    const consumed = await withRedis((redis) =>
      redis.eval(
        CONSUME_CHALLENGE_SCRIPT,
        2,
        challengeKey(tokenHash),
        challengeTriesKey(tokenHash),
      ),
    );
    if (typeof consumed !== 'string' || !consumed) {
      return { status: 'invalid' };
    }
    const mfaEpoch = await getMfaEpoch(challenge.email);
    return {
      status: 'ok',
      email: challenge.email,
      method: 'totp',
      mfaEpoch,
      recoveryCodesRemaining: record.recoveryCodes.length,
    };
  }

  const recoveryHash = hashRecoveryCode(normalizedCode);
  const raw = await withRedis((redis) =>
    redis.eval(
      CONSUME_RECOVERY_SCRIPT,
      3,
      challengeKey(tokenHash),
      adminMfaKey(challenge.email),
      challengeTriesKey(tokenHash),
      recoveryHash,
      String(Date.now()),
      'challenge',
    ),
  );
  let parsed: Record<string, unknown> | null = null;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }
  if (parsed?.status === 'ok') {
    const mfaEpoch = await getMfaEpoch(challenge.email);
    return {
      status: 'ok',
      email: challenge.email,
      method: 'recovery_code',
      mfaEpoch,
      recoveryCodesRemaining: Number(parsed.remaining) || 0,
    };
  }
  if (parsed?.status === 'expired' || parsed?.status === 'invalid') {
    return { status: 'invalid' };
  }
  const failure = await recordChallengeFailure(tokenHash, challenge.email, challenge.expiresAt);
  return { status: 'failed', email: challenge.email, ...failure };
}

// ===== MFA disable =====

export type MfaDisableVerifyResult =
  | { status: 'ok'; method: 'totp' | 'recovery_code'; recoveryCodesRemaining: number }
  | { status: 'invalid' | 'not_enabled' };

export async function verifyMfaForDisable(email: string, code: string): Promise<MfaDisableVerifyResult> {
  const normalizedEmail = email.trim().toLowerCase();
  const record = await readMfaRecord(normalizedEmail);
  if (!record?.enabled) return { status: 'not_enabled' };
  requireEncryptionKey();
  const secret = decryptMfaSecret(record.secretEncrypted);
  const normalizedCode = code.trim();
  if (/^\d{6}$/.test(normalizedCode)) {
    const matchedStep = findMatchingTotpStep(secret, normalizedCode);
    const stepAccepted = matchedStep !== null && (await consumeTotpStep(normalizedEmail, secret, matchedStep));
    if (!stepAccepted) return { status: 'invalid' };
    return { status: 'ok', method: 'totp', recoveryCodesRemaining: record.recoveryCodes.length };
  }
  const recoveryHash = hashRecoveryCode(normalizedCode);
  const raw = await withRedis((redis) =>
    redis.eval(
      CONSUME_RECOVERY_SCRIPT,
      3,
      adminMfaKey(normalizedEmail),
      adminMfaKey(normalizedEmail),
      adminMfaKey(normalizedEmail),
      recoveryHash,
      String(Date.now()),
      'direct',
    ),
  );
  let parsed: Record<string, unknown> | null = null;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }
  if (parsed?.status === 'ok') {
    return {
      status: 'ok',
      method: 'recovery_code',
      recoveryCodesRemaining: Number(parsed.remaining) || 0,
    };
  }
  return { status: 'invalid' };
}

const DISABLE_MFA_SCRIPT = `
local epoch = redis.call('INCR', KEYS[4])
redis.call('DEL', KEYS[1], KEYS[2], KEYS[3])
return epoch
`;

export async function disableMfaForEmail(email: string): Promise<number> {
  const normalizedEmail = email.trim().toLowerCase();
  const raw = await withRedis((redis) =>
    redis.eval(
      DISABLE_MFA_SCRIPT,
      4,
      adminMfaKey(normalizedEmail),
      pendingKey(normalizedEmail),
      enrollTriesKey(normalizedEmail),
      epochKey(normalizedEmail),
    ),
  );
  const epoch = Number(raw);
  if (!Number.isFinite(epoch) || epoch < 0) throw new MfaUnavailableError('MFA epoch is invalid');
  return epoch;
}
