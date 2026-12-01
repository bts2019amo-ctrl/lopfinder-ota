const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const { pipeline } = require('stream');
const { promisify } = require('util');
const querystring = require('querystring');

const PORT = process.env.PORT || 3000;
const ADMIN_PASS = 'joaoneto13';
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const LINK_TTL_MS = 30 * 60 * 1000;

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const UPLOADS = path.join(ROOT, 'uploads');
const PLISTS = path.join(ROOT, 'plists');
const DATA = path.join(ROOT, 'data');
const APPS_FILE = path.join(DATA, 'apps.json');
const TOKENS_FILE = path.join(DATA, 'tokens.json');

[UPLOADS, PLISTS, DATA, PUBLIC].forEach(d => fs.mkdirSync(d, { recursive: true }));
if (!fs.existsSync(APPS_FILE)) fs.writeFileSync(APPS_FILE, '[]');
if (!fs.existsSync(TOKENS_FILE)) fs.writeFileSync(TOKENS_FILE, '{}');

const ADMIN_HASH = crypto.createHash('sha256').update(ADMIN_PASS + 'lopfinder').digest('hex');

function uuid() {
  return crypto.randomBytes(16).toString('hex');
}

function readApps() {
  try { return JSON.parse(fs.readFileSync(APPS_FILE, 'utf8')); } catch { return []; }
}
function writeApps(a) { fs.writeFileSync(APPS_FILE, JSON.stringify(a, null, 2)); }
function readTokens() {
  try { return JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8')); } catch { return {}; }
}
function writeTokens(t) { fs.writeFileSync(TOKENS_FILE, JSON.stringify(t, null, 2)); }

function cleanExpired() {
  const tokens = readTokens();
  const now = Date.now();
  let ch = false;
  for (const [k, v] of Object.entries(tokens)) {
    if (v.expires < now) {
      delete tokens[k];
      ch = true;
      const f = path.join(PLISTS, k + '.plist');
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  }
  if (ch) writeTokens(tokens);
}

function makePlist({ name, bundleId, version, ipaUrl }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>items</key>
  <array>
    <dict>
      <key>assets</key>
      <array>
        <dict>
          <key>kind</key>
          <string>software-package</string>
          <key>url</key>
          <string>${ipaUrl}</string>
        </dict>
      </array>
      <key>metadata</key>
      <dict>
        <key>bundle-identifier</key>
        <string>${bundleId || 'com.lopfinder.app'}</string>
        <key>bundle-version</key>
        <string>${version || '1.0'}</string>
        <key>kind</key>
        <string>software</string>
        <key>title</key>
        <string>${(name || 'Lopfinder App').replace(/[<>&]/g, '')}</string>
      </dict>
    </dict>
  </array>
</dict>
</plist>`;
}

function parseCookies(h) {
  const out = {};
  (h || '').split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

function isAdmin(req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies.admin_token || req.headers['x-admin-token'];
  return token && token === ADMIN_HASH;
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, x-admin-token',
    'Access-Control-Allow-Credentials': 'true'
  });
  res.end(body);
}

function sendFile(res, filePath, contentType) {
  if (!fs.existsSync(filePath)) {
    res.writeHead(404); res.end('Not found'); return;
  }
  const stat = fs.statSync(filePath);
  res.writeHead(200, {
    'Content-Type': contentType || 'application/octet-stream',
    'Content-Length': stat.size
  });
  fs.createReadStream(filePath).pipe(res);
}

function mime(p) {
  if (p.endsWith('.html')) return 'text/html; charset=utf-8';
  if (p.endsWith('.js')) return 'application/javascript';
  if (p.endsWith('.css')) return 'text/css';
  if (p.endsWith('.png')) return 'image/png';
  if (p.endsWith('.json')) return 'application/json';
  return 'application/octet-stream';
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseMultipart(buf, boundary) {
  const parts = [];
  const sep = Buffer.from('--' + boundary);
  let start = buf.indexOf(sep) + sep.length;
  while (start < buf.length) {
    if (buf[start] === 0x2d && buf[start + 1] === 0x2d) break; // --
    if (buf[start] === 0x0d && buf[start + 1] === 0x0a) start += 2;
    const next = buf.indexOf(sep, start);
    if (next < 0) break;
    let part = buf.slice(start, next - 2); // strip \r\n
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd < 0) { start = next + sep.length; continue; }
    const header = part.slice(0, headerEnd).toString();
    const body = part.slice(headerEnd + 4);
    const nameMatch = /name="([^"]+)"/.exec(header);
    const fileMatch = /filename="([^"]+)"/.exec(header);
    parts.push({
      name: nameMatch ? nameMatch[1] : '',
      filename: fileMatch ? fileMatch[1] : null,
      data: body
    });
    start = next + sep.length;
  }
  return parts;
}

const server = http.createServer(async (req, res) => {
  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-admin-token',
      'Access-Control-Allow-Credentials': 'true'
    });
    return res.end();
  }

  const u = new URL(req.url, BASE_URL);
  const pathname = u.pathname;

  try {
    // API: login
    if (pathname === '/api/admin/login' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      if (body.password === ADMIN_PASS) {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': `admin_token=${ADMIN_HASH}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 86400}`,
          'Access-Control-Allow-Origin': '*'
        });
        return res.end(JSON.stringify({ ok: true, token: ADMIN_HASH }));
      }
      return sendJson(res, 401, { error: 'Senha incorreta' });
    }

    if (pathname === '/api/admin/logout' && req.method === 'POST') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': 'admin_token=; Path=/; Max-Age=0'
      });
      return res.end(JSON.stringify({ ok: true }));
    }

    if (pathname === '/api/admin/me') {
      if (!isAdmin(req)) return sendJson(res, 401, { error: 'Unauthorized' });
      return sendJson(res, 200, { ok: true });
    }

    // list public apps
    if (pathname === '/api/apps' && req.method === 'GET') {
      const apps = readApps().filter(a => a.active !== false).map(a => ({
        id: a.id, name: a.name, bundleId: a.bundleId, version: a.version,
        size: a.size, createdAt: a.createdAt, downloads: a.downloads || 0
      }));
      return sendJson(res, 200, apps);
    }

    // admin list
    if (pathname === '/api/admin/apps' && req.method === 'GET') {
      if (!isAdmin(req)) return sendJson(res, 401, { error: 'Unauthorized' });
      return sendJson(res, 200, readApps());
    }

    // upload
    if (pathname === '/api/admin/upload' && req.method === 'POST') {
      if (!isAdmin(req)) return sendJson(res, 401, { error: 'Unauthorized' });
      const ctype = req.headers['content-type'] || '';
      const m = /boundary=(.+)$/.exec(ctype);
      if (!m) return sendJson(res, 400, { error: 'multipart required' });
      const buf = await readBody(req);
      const parts = parseMultipart(buf, m[1].trim());
      const filePart = parts.find(p => p.filename && p.filename.toLowerCase().endsWith('.ipa'));
      if (!filePart) return sendJson(res, 400, { error: 'Nenhum IPA enviado' });
      const fields = {};
      parts.filter(p => !p.filename).forEach(p => { fields[p.name] = p.data.toString().trim(); });

      const safe = filePart.filename.replace(/[^a-zA-Z0-9._\-\s]/g, '_');
      const filename = Date.now() + '_' + safe;
      fs.writeFileSync(path.join(UPLOADS, filename), filePart.data);

      const id = uuid();
      const apps = readApps();
      const app = {
        id,
        name: fields.name || filePart.filename.replace(/\.ipa$/i, ''),
        bundleId: fields.bundleId || 'com.lopfinder.app',
        version: fields.version || '1.0',
        filename,
        size: filePart.data.length,
        createdAt: new Date().toISOString(),
        downloads: 0,
        active: true
      };
      apps.unshift(app);
      writeApps(apps);
      return sendJson(res, 200, { ok: true, app });
    }

    // delete
    if (pathname.startsWith('/api/admin/apps/') && req.method === 'DELETE') {
      if (!isAdmin(req)) return sendJson(res, 401, { error: 'Unauthorized' });
      const id = pathname.split('/').pop();
      let apps = readApps();
      const app = apps.find(a => a.id === id);
      if (!app) return sendJson(res, 404, { error: 'App não encontrado' });
      const f = path.join(UPLOADS, app.filename);
      if (fs.existsSync(f)) fs.unlinkSync(f);
      apps = apps.filter(a => a.id !== id);
      writeApps(apps);
      return sendJson(res, 200, { ok: true });
    }

    // create temporary OTA install link
    if (pathname.startsWith('/api/install/') && req.method === 'POST') {
      cleanExpired();
      const id = pathname.split('/').pop();
      const apps = readApps();
      const appInfo = apps.find(a => a.id === id && a.active !== false);
      if (!appInfo) return sendJson(res, 404, { error: 'App não encontrado' });

      const token = uuid().slice(0, 16);
      const expires = Date.now() + LINK_TTL_MS;
      const ipaUrl = `${BASE_URL}/ipa/${token}`;
      const plist = makePlist({
        name: appInfo.name,
        bundleId: appInfo.bundleId,
        version: appInfo.version,
        ipaUrl
      });
      fs.writeFileSync(path.join(PLISTS, token + '.plist'), plist);
      const tokens = readTokens();
      tokens[token] = { appId: appInfo.id, filename: appInfo.filename, expires };
      writeTokens(tokens);
      appInfo.downloads = (appInfo.downloads || 0) + 1;
      writeApps(apps);

      const installUrl = `itms-services://?action=download-manifest&url=${encodeURIComponent(BASE_URL + '/plist/' + token)}`;
      return sendJson(res, 200, {
        ok: true,
        installUrl,
        expiresIn: Math.floor(LINK_TTL_MS / 1000),
        name: appInfo.name
      });
    }

    // serve plist
    if (pathname.startsWith('/plist/')) {
      cleanExpired();
      const token = pathname.split('/').pop();
      const tokens = readTokens();
      const t = tokens[token];
      if (!t || t.expires < Date.now()) {
        res.writeHead(410); return res.end('Link expirado');
      }
      const f = path.join(PLISTS, token + '.plist');
      return sendFile(res, f, 'application/xml');
    }

    // serve IPA via token
    if (pathname.startsWith('/ipa/')) {
      cleanExpired();
      const token = pathname.split('/').pop();
      const tokens = readTokens();
      const t = tokens[token];
      if (!t || t.expires < Date.now()) {
        res.writeHead(410); return res.end('Link expirado');
      }
      const f = path.join(UPLOADS, t.filename);
      if (!fs.existsSync(f)) { res.writeHead(404); return res.end('IPA not found'); }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="' + path.basename(t.filename) + '"',
        'Content-Length': fs.statSync(f).size
      });
      return fs.createReadStream(f).pipe(res);
    }

    // static / pages
    let filePath = path.join(PUBLIC, pathname === '/' ? 'index.html' : pathname);
    if (pathname === '/admin') filePath = path.join(PUBLIC, 'admin.html');
    if (pathname === '/install') filePath = path.join(PUBLIC, 'install.html');
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      return sendFile(res, filePath, mime(filePath));
    }

    res.writeHead(404); res.end('Not found');
  } catch (err) {
    console.error(err);
    sendJson(res, 500, { error: 'Server error' });
  }
});

server.listen(PORT, () => {
  console.log(`Lopfinder OTA → ${BASE_URL}`);
  console.log(`Admin → ${BASE_URL}/admin  |  senha: ${ADMIN_PASS}`);
  console.log(`Install → ${BASE_URL}/install`);
});
