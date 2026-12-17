import { createHmac, timingSafeEqual } from 'node:crypto';

export const DEFAULT_MAX_AGE_SECONDS = 300;
export const MIN_MAX_AGE_SECONDS = 30;
export const MAX_MAX_AGE_SECONDS = 86400;
export const DEFAULT_MAX_FUTURE_SKEW_SECONDS = 30;
export const MAX_INIT_DATA_LENGTH = 4096;

const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const INT_SECONDS_RE = /^\d+$/;
const USERNAME_RE = /^[A-Za-z0-9_]{3,32}$/;

function sanitizeText(value, maxLen = 80) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function parseMaxAgeSeconds(raw, fallback = DEFAULT_MAX_AGE_SECONDS) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < MIN_MAX_AGE_SECONDS || parsed > MAX_MAX_AGE_SECONDS) {
    throw new Error(
      `TELEGRAM_INIT_DATA_MAX_AGE_SEC must be an integer between ${MIN_MAX_AGE_SECONDS} and ${MAX_MAX_AGE_SECONDS}`,
    );
  }
  return parsed;
}

/**
 * Extracts Telegram Mini App raw initData from request headers only.
 * Accepts `Authorization: tma <initData>` or `X-Telegram-Init-Data: <initData>`.
 * Never reads URL query strings so signed credentials are not leaked into access logs.
 */
export function extractInitDataFromRequest(req) {
  const authHeader = req?.headers?.authorization;
  if (typeof authHeader === 'string') {
    const match = authHeader.match(/^tma\s+(.+)$/i);
    if (match) return match[1].trim();
  }
  const directHeader = req?.headers?.['x-telegram-init-data'];
  if (typeof directHeader === 'string' && directHeader.trim()) {
    return directHeader.trim();
  }
  return '';
}

/**
 * Validates Telegram Mini App `initData` per official WebApp HMAC-SHA256 spec:
 *   secret_key = HMAC_SHA256(key="WebAppData", data=botToken)
 *   expected   = HMAC_SHA256(key=secret_key, data=data_check_string)
 * Enforces constant-time comparison, duplicate-parameter rejection, auth_date
 * freshness/future-skew checks, and safe non-bot user identity extraction.
 */
export function validateTelegramInitData(initDataRaw, botToken, options = {}) {
  const {
    nowMs = Date.now(),
    maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS,
    maxFutureSkewSeconds = DEFAULT_MAX_FUTURE_SKEW_SECONDS,
  } = options;

  if (typeof botToken !== 'string' || !botToken.trim()) {
    return { ok: false, code: 'BOT_TOKEN_NOT_CONFIGURED', error: 'Telegram bot token is not configured' };
  }
  if (typeof initDataRaw !== 'string' || !initDataRaw.trim()) {
    return { ok: false, code: 'MISSING_INIT_DATA', error: 'Missing Telegram initData credential' };
  }
  if (initDataRaw.length > MAX_INIT_DATA_LENGTH) {
    return { ok: false, code: 'INIT_DATA_TOO_LARGE', error: 'Telegram initData exceeds maximum allowed length' };
  }

  const params = new URLSearchParams(initDataRaw);
  const entries = new Map();
  for (const [key, value] of params.entries()) {
    if (!key) {
      return { ok: false, code: 'INVALID_INIT_DATA', error: 'Empty parameter key in initData' };
    }
    if (entries.has(key)) {
      return { ok: false, code: 'DUPLICATE_PARAM', error: `Duplicate parameter "${key}" in initData` };
    }
    entries.set(key, value);
  }

  const providedHash = entries.get('hash');
  if (!providedHash || !HEX_SHA256_RE.test(providedHash)) {
    return { ok: false, code: 'INVALID_HASH_FORMAT', error: 'Missing or malformed initData hash' };
  }

  const dataCheckString = Array.from(entries.entries())
    .filter(([key]) => key !== 'hash')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');

  const secretKey = createHmac('sha256', 'WebAppData').update(botToken, 'utf8').digest();
  const expectedDigest = createHmac('sha256', secretKey).update(dataCheckString, 'utf8').digest();
  const providedDigest = Buffer.from(providedHash, 'hex');

  if (expectedDigest.length !== providedDigest.length || !timingSafeEqual(expectedDigest, providedDigest)) {
    return { ok: false, code: 'INVALID_SIGNATURE', error: 'Invalid Telegram initData signature' };
  }

  const authDateRaw = entries.get('auth_date');
  if (!authDateRaw || !INT_SECONDS_RE.test(authDateRaw)) {
    return { ok: false, code: 'INVALID_AUTH_DATE', error: 'Missing or invalid auth_date in initData' };
  }
  const authDate = Number(authDateRaw);
  if (!Number.isSafeInteger(authDate) || authDate <= 0) {
    return { ok: false, code: 'INVALID_AUTH_DATE', error: 'Invalid auth_date timestamp' };
  }

  const nowSeconds = Math.floor(nowMs / 1000);
  if (authDate > nowSeconds + maxFutureSkewSeconds) {
    return { ok: false, code: 'INIT_DATA_FROM_FUTURE', error: 'Telegram initData auth_date is in the future' };
  }
  if (nowSeconds - authDate > maxAgeSeconds) {
    return { ok: false, code: 'INIT_DATA_EXPIRED', error: 'Telegram initData has expired' };
  }

  const userRaw = entries.get('user');
  if (!userRaw) {
    return { ok: false, code: 'MISSING_USER', error: 'Missing user payload in Telegram initData' };
  }

  let userObj;
  try {
    userObj = JSON.parse(userRaw);
  } catch {
    return { ok: false, code: 'INVALID_USER_JSON', error: 'Malformed user JSON in Telegram initData' };
  }

  if (!userObj || typeof userObj !== 'object' || Array.isArray(userObj)) {
    return { ok: false, code: 'INVALID_USER_JSON', error: 'User payload must be a JSON object' };
  }
  if (userObj.is_bot === true) {
    return { ok: false, code: 'BOT_USER_NOT_ALLOWED', error: 'Bot accounts cannot authenticate as Mini App clients' };
  }
  if (!Number.isSafeInteger(userObj.id) || userObj.id <= 0) {
    return { ok: false, code: 'INVALID_USER_ID', error: 'Invalid Telegram user id' };
  }

  const telegramUserId = String(userObj.id);
  const firstName = sanitizeText(userObj.first_name, 40);
  const lastName = sanitizeText(userObj.last_name, 40);
  const displayName = [firstName, lastName].filter(Boolean).join(' ') || `Telegram #${telegramUserId}`;
  const rawUsername = typeof userObj.username === 'string' ? userObj.username.trim() : '';
  const telegramHandle = USERNAME_RE.test(rawUsername) ? `@${rawUsername}` : `tg:${telegramUserId}`;

  return {
    ok: true,
    authDate,
    expiresAt: authDate + maxAgeSeconds,
    queryId: sanitizeText(entries.get('query_id'), 128) || null,
    identity: {
      telegramUserId,
      displayName,
      telegramHandle,
      hasUsername: USERNAME_RE.test(rawUsername),
    },
  };
}

/**
 * Offline test helper to build spec-compliant signed Telegram Mini App initData.
 * Intended strictly for automated tests and local offline verification (never call in auth paths).
 */
export function buildSignedInitData({ user, authDate = Math.floor(Date.now() / 1000), queryId = null, extra = {} }, botToken) {
  if (typeof botToken !== 'string' || !botToken.trim()) {
    throw new Error('botToken is required to sign initData');
  }
  const params = new URLSearchParams();
  if (queryId !== null && queryId !== undefined) {
    params.set('query_id', String(queryId));
  }
  if (user !== undefined) {
    params.set('user', typeof user === 'string' ? user : JSON.stringify(user));
  }
  if (authDate !== undefined && authDate !== null) {
    params.set('auth_date', String(authDate));
  }
  for (const [key, value] of Object.entries(extra)) {
    if (key === 'hash') continue;
    params.set(key, String(value));
  }

  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');

  const secretKey = createHmac('sha256', 'WebAppData').update(botToken, 'utf8').digest();
  const hash = createHmac('sha256', secretKey).update(dataCheckString, 'utf8').digest('hex');
  params.set('hash', hash);
  return params.toString();
}
