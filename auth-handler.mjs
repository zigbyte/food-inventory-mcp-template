import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const AUTH_PORT = 3002;
export const REDIRECT_URI = `http://localhost:${AUTH_PORT}/auth/callback`;
export const SCOPES = 'https://www.googleapis.com/auth/spreadsheets';

const DEFAULT_VAULT_DATA_DIR = path.join(os.homedir(), '.local', 'share', 'vault');
const LEGACY_DATA_DIR = path.join(os.homedir(), '.local', 'share', 'food-inventory-mcp');

export const DATA_DIR =
  process.env.VAULT_DATA_DIR ||
  process.env.FOOD_MCP_DATA_DIR ||
  (fs.existsSync(DEFAULT_VAULT_DATA_DIR) || !fs.existsSync(LEGACY_DATA_DIR)
    ? DEFAULT_VAULT_DATA_DIR
    : LEGACY_DATA_DIR);

export const TOKEN_FILE = path.join(DATA_DIR, '.tokens.json');
const SERVICE_ACCOUNT_FILE = path.join(DATA_DIR, 'service-account.json');

const ALLOWED_ENV_PREFIXES = ['GOOGLE_', 'MCP_', 'VAULT_', 'FOOD_MCP_', 'ALLOW_UNAUTHENTICATED_DEV'];
let envLoaded = false;

function isAllowedEnvKey(key) {
  return ALLOWED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function stripInlineComment(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  const commentIdx = trimmed.search(/\s+#/);
  const cleaned = commentIdx === -1 ? trimmed : trimmed.slice(0, commentIdx).trim();
  return cleaned.replace(/^["']|["']$/g, '');
}

function loadEnvFromPath(envPath) {
  try {
    if (!fs.existsSync(envPath)) return;
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      let trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('export ')) {
        trimmed = trimmed.slice(7).trim();
      }
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      if (!isAllowedEnvKey(key)) continue;
      const val = stripInlineComment(trimmed.slice(eqIdx + 1));
      if (!process.env[key]) process.env[key] = val;
    }
  } catch {
    // Ignore TCC/permission errors on CWD .env
  }
}

export function loadEnvFiles() {
  if (envLoaded) return;
  envLoaded = true;
  loadEnvFromPath(path.resolve('.env'));
  loadEnvFromPath(path.join(DATA_DIR, '.env'));
}

export function getCredentials() {
  loadEnvFiles();
  return {
    clientId: process.env.GOOGLE_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID || '',
    refreshToken: process.env.GOOGLE_REFRESH_TOKEN || '',
    serviceAccountJson: process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '',
    mcpAuthToken: process.env.MCP_AUTH_TOKEN || '',
  };
}

let inMemorySaCache = null;
let inMemoryOAuthCache = null;
let saRefreshPromise = null;
let oauthRefreshPromise = null;

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

async function parseJsonResponse(res) {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { error: `HTTP ${res.status}`, error_description: text.slice(0, 200) };
  }
}

function parseServiceAccount(rawJson) {
  let saObj;
  try {
    saObj = JSON.parse(rawJson);
  } catch {
    throw new Error('Invalid GOOGLE_SERVICE_ACCOUNT_JSON: must be valid single-line JSON.');
  }
  if (!saObj?.client_email || !saObj?.private_key) {
    throw new Error('Invalid Service Account JSON: missing client_email or private_key.');
  }
  return {
    ...saObj,
    private_key: String(saObj.private_key).replace(/\\n/g, '\n'),
  };
}

async function getServiceAccountAccessToken(rawJson) {
  if (inMemorySaCache?.access_token && Date.now() < (inMemorySaCache.expiry_date || 0) - 60_000) {
    return inMemorySaCache.access_token;
  }
  if (saRefreshPromise) return saRefreshPromise;

  saRefreshPromise = (async () => {
    try {
      const saObj = parseServiceAccount(rawJson);
      const nowSec = Math.floor(Date.now() / 1000);
      const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
      const payload = base64Url(
        JSON.stringify({
          iss: saObj.client_email,
          scope: SCOPES,
          aud: 'https://oauth2.googleapis.com/token',
          exp: nowSec + 3600,
          iat: nowSec,
        })
      );
      const unsigned = `${header}.${payload}`;
      const signature = crypto
        .createSign('RSA-SHA256')
        .update(unsigned)
        .sign(saObj.private_key, 'base64')
        .replace(/=/g, '')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');

      const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: `${unsigned}.${signature}`,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const data = await parseJsonResponse(res);
      if (!res.ok || !data.access_token) {
        throw new Error(
          data.error_description || data.error || 'Service account token exchange failed'
        );
      }

      inMemorySaCache = {
        access_token: data.access_token,
        expiry_date: Date.now() + (data.expires_in || 3600) * 1000,
      };
      return data.access_token;
    } finally {
      saRefreshPromise = null;
    }
  })();

  return saRefreshPromise;
}

export function isConfigured() {
  const { clientId, clientSecret } = getCredentials();
  return Boolean(
    clientId &&
      clientSecret &&
      !clientId.includes('your-client-id') &&
      !clientSecret.includes('your-client-secret')
  );
}

export function readTokens() {
  try {
    if (!fs.existsSync(TOKEN_FILE)) return null;
    return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
  } catch {
    return null;
  }
}

export function saveTokens(tokens) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(tokens, null, 2), { mode: 0o600 });
}

export function buildAuthUrl(state) {
  const { clientId } = getCredentials();
  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', REDIRECT_URI);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('prompt', 'consent');
  authUrl.searchParams.set('include_granted_scopes', 'true');
  authUrl.searchParams.set('scope', SCOPES);
  if (state) authUrl.searchParams.set('state', state);
  return authUrl.toString();
}

export async function exchangeCodeForTokens(code) {
  const { clientId, clientSecret } = getCredentials();
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: REDIRECT_URI,
      grant_type: 'authorization_code',
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = await parseJsonResponse(tokenRes);
  if (!tokenRes.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || 'Token exchange failed');
  }
  const existing = readTokens() || {};
  const saved = {
    access_token: data.access_token,
    refresh_token: data.refresh_token || existing.refresh_token,
    expiry_date: Date.now() + (data.expires_in || 3600) * 1000,
    scope: data.scope || existing.scope,
  };
  saveTokens(saved);
  return saved;
}

export async function getValidAccessToken() {
  const {
    clientId,
    clientSecret,
    refreshToken: envRefreshToken,
    serviceAccountJson,
  } = getCredentials();

  if (serviceAccountJson) {
    return getServiceAccountAccessToken(serviceAccountJson);
  }
  try {
    if (fs.existsSync(SERVICE_ACCOUNT_FILE)) {
      return getServiceAccountAccessToken(fs.readFileSync(SERVICE_ACCOUNT_FILE, 'utf8'));
    }
  } catch {
    // ignore
  }

  const fileTokens = readTokens();
  const activeRefreshToken = envRefreshToken || fileTokens?.refresh_token;

  if (!activeRefreshToken) {
    throw new Error(
      'Not authenticated. Set GOOGLE_SERVICE_ACCOUNT_JSON (recommended for Cloud Run) or run "npm run auth" locally.'
    );
  }

  const cached = envRefreshToken ? inMemoryOAuthCache : fileTokens;
  if (cached?.access_token && Date.now() < (cached.expiry_date || 0) - 60_000) {
    return cached.access_token;
  }

  if (oauthRefreshPromise) return oauthRefreshPromise;

  oauthRefreshPromise = (async () => {
    try {
      const refreshRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: activeRefreshToken,
          grant_type: 'refresh_token',
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const refreshed = await parseJsonResponse(refreshRes);
      if (!refreshRes.ok || !refreshed.access_token) {
        throw new Error(
          `OAuth refresh failed (${refreshed.error_description || refreshed.error || 'unknown'}). Re-run "npm run auth".`
        );
      }

      const updated = {
        access_token: refreshed.access_token,
        refresh_token: activeRefreshToken,
        expiry_date: Date.now() + (refreshed.expires_in || 3600) * 1000,
      };

      if (envRefreshToken) {
        inMemoryOAuthCache = updated;
      } else {
        try {
          saveTokens(updated);
        } catch {
          inMemoryOAuthCache = updated;
        }
      }
      return updated.access_token;
    } finally {
      oauthRefreshPromise = null;
    }
  })();

  return oauthRefreshPromise;
}
