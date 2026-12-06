import crypto from 'node:crypto';

function base64UrlEncode(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(str) {
  const padded = str + '='.repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function signPayload(payloadObj, secret) {
  const data = base64UrlEncode(JSON.stringify(payloadObj));
  const sig = base64UrlEncode(crypto.createHmac('sha256', secret).update(data).digest());
  return `${data}.${sig}`;
}

function verifySignedPayload(token, secret) {
  if (!token || !secret || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  if (!data || !sig) return null;
  const expectedSig = base64UrlEncode(crypto.createHmac('sha256', secret).update(data).digest());
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(base64UrlDecode(data).toString('utf8'));
    if (parsed.exp && Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function timingSafeEqualStr(aStr, bStr) {
  const a = crypto.createHash('sha256').update(aStr || '').digest();
  const b = crypto.createHash('sha256').update(bStr || '').digest();
  return crypto.timingSafeEqual(a, b);
}

export function verifyMcpBearerToken(authHeader, mcpAuthToken) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const token = authHeader.slice(7).trim();
  if (!token) return false;
  if (timingSafeEqualStr(token, mcpAuthToken)) return true;
  const verified = verifySignedPayload(token, mcpAuthToken);
  return Boolean(verified && verified.typ === 'mcp_access');
}

export function getPublicOrigin(req, fallbackPort) {
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${fallbackPort}`)
    .split(',')[0]
    .trim();
  return `${proto}://${host}`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function readRawBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseClientCredentials(req, params) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Basic ')) {
    try {
      const decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      if (idx !== -1) {
        return {
          clientId: decodeURIComponent(decoded.slice(0, idx)),
          clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
        };
      }
    } catch {
      // ignore
    }
  }
  return {
    clientId: params.get('client_id') || '',
    clientSecret: params.get('client_secret') || '',
  };
}

export async function handleOAuthRoutes(req, res, url, { mcpAuthToken, fallbackPort }) {
  const origin = getPublicOrigin(req, fallbackPort);

  // 1. RFC 9728 Protected Resource Metadata
  if (
    req.method === 'GET' &&
    (url.pathname === '/.well-known/oauth-protected-resource' ||
      url.pathname === '/.well-known/oauth-protected-resource/mcp')
  ) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ['header'],
      })
    );
    return true;
  }

  // 2. RFC 8414 Authorization Server Metadata
  if (
    req.method === 'GET' &&
    (url.pathname === '/.well-known/oauth-authorization-server' ||
      url.pathname === '/.well-known/openid-configuration')
  ) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
      })
    );
    return true;
  }

  // 3. RFC 7591 Dynamic Client Registration
  if (req.method === 'POST' && url.pathname === '/oauth/register') {
    const raw = await readRawBody(req);
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_client_metadata' }));
      return true;
    }
    const clientId = `mcp-client-${crypto.randomUUID().slice(0, 12)}`;
    const clientSecret = crypto
      .createHmac('sha256', mcpAuthToken)
      .update(`client:${clientId}`)
      .digest('hex');

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_secret_expires_at: 0,
        redirect_uris: Array.isArray(body.redirect_uris) ? body.redirect_uris : [],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'client_secret_post',
      })
    );
    return true;
  }

  // 4. OAuth Authorization Endpoint (GET renders consent form; POST validates passcode & issues code)
  if (url.pathname === '/oauth/authorize') {
    if (req.method === 'GET') {
      const clientId = url.searchParams.get('client_id') || '';
      const redirectUri = url.searchParams.get('redirect_uri') || '';
      const state = url.searchParams.get('state') || '';
      const codeChallenge = url.searchParams.get('code_challenge') || '';
      const codeChallengeMethod = url.searchParams.get('code_challenge_method') || 'S256';

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Authorize Food Inventory MCP</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background:#0f172a; color:#f1f5f9; display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; }
    .card { background:#1e293b; border:1px solid #334155; border-radius:16px; padding:28px; max-width:400px; width:90%; box-shadow:0 20px 50px rgba(0,0,0,.4); }
    h1 { font-size:18px; margin:0 0 8px; }
    p { font-size:13px; color:#94a3b8; margin:0 0 18px; line-height:1.5; }
    label { display:block; font-size:12px; color:#cbd5e1; margin-bottom:6px; font-weight:600; }
    input[type=password] { width:100%; box-sizing:border-box; padding:10px 12px; border-radius:10px; border:1px solid #475569; background:#0f172a; color:#fff; font-size:14px; margin-bottom:16px; }
    button { width:100%; padding:11px; border:0; border-radius:10px; background:#10b981; color:#022c22; font-weight:700; font-size:14px; cursor:pointer; }
    button:hover { background:#34d399; }
  </style>
</head>
<body>
  <form class="card" method="POST" action="/oauth/authorize">
    <h1>Authorize Food Inventory MCP</h1>
    <p>Enter your <code>MCP_AUTH_TOKEN</code> passcode to grant access to your Food Inventory Google Sheet.</p>
    <input type="hidden" name="client_id" value="${escapeHtml(clientId)}" />
    <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}" />
    <input type="hidden" name="state" value="${escapeHtml(state)}" />
    <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}" />
    <input type="hidden" name="code_challenge_method" value="${escapeHtml(codeChallengeMethod)}" />
    <label for="passcode">MCP Auth Token</label>
    <input id="passcode" name="passcode" type="password" required autofocus placeholder="Paste MCP_AUTH_TOKEN" />
    <button type="submit">Approve &amp; Connect</button>
  </form>
</body>
</html>`);
      return true;
    }

    if (req.method === 'POST') {
      const raw = await readRawBody(req);
      const form = new URLSearchParams(raw);
      const passcode = (form.get('passcode') || '').trim();
      const clientId = form.get('client_id') || '';
      const redirectUri = form.get('redirect_uri') || '';
      const state = form.get('state') || '';
      const codeChallenge = form.get('code_challenge') || '';
      const codeChallengeMethod = form.get('code_challenge_method') || 'S256';

      if (!timingSafeEqualStr(passcode, mcpAuthToken)) {
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h3>Invalid MCP_AUTH_TOKEN passcode. Go back and try again.</h3>');
        return true;
      }

      if (!redirectUri) {
        res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Missing redirect_uri');
        return true;
      }

      const code = signPayload(
        {
          typ: 'oauth_code',
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: codeChallenge,
          code_challenge_method: codeChallengeMethod,
          exp: Date.now() + 5 * 60_000,
        },
        mcpAuthToken
      );

      const target = new URL(redirectUri);
      target.searchParams.set('code', code);
      if (state) target.searchParams.set('state', state);
      res.writeHead(302, { Location: target.toString() }).end();
      return true;
    }
  }

  // 5. OAuth Token Endpoint
  if (req.method === 'POST' && url.pathname === '/oauth/token') {
    const raw = await readRawBody(req);
    const params = new URLSearchParams(raw);
    const grantType = params.get('grant_type');
    const { clientId } = parseClientCredentials(req, params);

    if (grantType === 'authorization_code') {
      const code = params.get('code') || '';
      const redirectUri = params.get('redirect_uri') || '';
      const codeVerifier = params.get('code_verifier') || '';

      const codeData = verifySignedPayload(code, mcpAuthToken);
      if (!codeData || codeData.typ !== 'oauth_code') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid or expired code' }));
        return true;
      }
      if (codeData.redirect_uri && redirectUri && codeData.redirect_uri !== redirectUri) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' }));
        return true;
      }
      if (codeData.code_challenge) {
        const computed = base64UrlEncode(crypto.createHash('sha256').update(codeVerifier).digest());
        if (computed !== codeData.code_challenge) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'PKCE verification failed' }));
          return true;
        }
      }

      const accessToken = signPayload(
        { typ: 'mcp_access', client_id: clientId, exp: Date.now() + 3600 * 1000 },
        mcpAuthToken
      );
      const refreshToken = signPayload(
        { typ: 'mcp_refresh', client_id: clientId, exp: Date.now() + 365 * 24 * 3600 * 1000 },
        mcpAuthToken
      );

      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(
        JSON.stringify({
          access_token: accessToken,
          refresh_token: refreshToken,
          token_type: 'Bearer',
          expires_in: 3600,
        })
      );
      return true;
    }

    if (grantType === 'refresh_token') {
      const rt = params.get('refresh_token') || '';
      const rtData = verifySignedPayload(rt, mcpAuthToken);
      if (!rtData || rtData.typ !== 'mcp_refresh') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid refresh_token' }));
        return true;
      }

      const accessToken = signPayload(
        { typ: 'mcp_access', client_id: rtData.client_id || clientId, exp: Date.now() + 3600 * 1000 },
        mcpAuthToken
      );
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(
        JSON.stringify({
          access_token: accessToken,
          refresh_token: rt,
          token_type: 'Bearer',
          expires_in: 3600,
        })
      );
      return true;
    }

    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
    return true;
  }

  return false;
}
