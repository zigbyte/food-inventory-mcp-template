import crypto from 'node:crypto';
import http from 'node:http';
import { execFile } from 'node:child_process';
import {
  AUTH_PORT,
  DATA_DIR,
  TOKEN_FILE,
  buildAuthUrl,
  exchangeCodeForTokens,
  isConfigured,
} from './auth-handler.mjs';
import { ensureInitialized } from './sheets-client.mjs';

if (!isConfigured()) {
  console.error(
    `Missing GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET.\nCopy .env.example to ${DATA_DIR}/.env (or ./.env) and fill in your credentials.`
  );
  process.exit(1);
}

const expectedState = crypto.randomBytes(24).toString('hex');

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://localhost:${AUTH_PORT}`);
  } catch {
    res.writeHead(400).end('Bad Request');
    return;
  }

  if (url.pathname !== '/auth/callback') {
    res.writeHead(404).end('Not Found');
    return;
  }

  const returnedState = url.searchParams.get('state');
  if (!returnedState || returnedState !== expectedState) {
    res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Invalid OAuth state parameter.');
    return;
  }

  const error = url.searchParams.get('error');
  if (error) {
    res.writeHead(400, { 'Content-Type': 'text/plain' }).end(`OAuth Error: ${error}`);
    console.error('OAuth Error:', error);
    server.close(() => process.exit(1));
    return;
  }

  const code = url.searchParams.get('code');
  if (!code) {
    res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Missing authorization code');
    return;
  }

  try {
    await exchangeCodeForTokens(code);
    const spreadsheetId = await ensureInitialized();
    const sheetUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}`;

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      `<h2>Food Inventory MCP Authorized!</h2>
       <p>Tokens saved to <code>${TOKEN_FILE}</code> (mode 0600).</p>
       <p>Google Sheet: <a href="${sheetUrl}">${sheetUrl}</a></p>
       <p>You can close this tab now.</p>`
    );

    console.log(`OAuth success! Tokens saved to ${TOKEN_FILE}`);
    console.log(`GOOGLE_SPREADSHEET_ID=${spreadsheetId}`);
    console.log(`Google Sheet ready: ${sheetUrl}`);
    server.close(() => process.exit(0));
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain' }).end(`Auth failed: ${err.message}`);
    console.error('Auth failed:', err.message);
    server.close(() => process.exit(1));
  }
});

server.listen(AUTH_PORT, '127.0.0.1', () => {
  const authUrl = buildAuthUrl(expectedState);
  console.log(`Listening for OAuth callback on http://localhost:${AUTH_PORT}/auth/callback`);
  console.log('Opening browser for Google Sheets consent...');
  execFile('open', [authUrl], () => {
    console.log(`If the browser did not open, visit:\n${authUrl}`);
  });
});
