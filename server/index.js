import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, '..', 'dist');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';

const MAX_ENVELOPE_BYTES = 2 * 1024 * 1024; // 2 MB max encrypted attachment envelope
const MAX_QUEUE_PER_MAILBOX = 200;
const ENVELOPE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAILBOX_RE = /^[A-Za-z0-9_-]{16,64}$/;

// In-memory blind relay store: NEVER stores plaintext, only opaque AES-256-GCM envelopes.
// Map<mailboxId, Set<WebSocket>>
const clients = new Map();
// Map<mailboxId, Array<{ envelope, expiresAt }>>
const queues = new Map();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
}

function serveStatic(req, res) {
  setSecurityHeaders(res);
  const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (reqUrl.pathname === '/health') {
    let queuedCount = 0;
    for (const q of queues.values()) queuedCount += q.length;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      service: 'aoliao-blind-relay',
      activeMailboxes: clients.size,
      queuedEnvelopes: queuedCount,
      uptimeSeconds: Math.floor(process.uptime()),
    }));
    return;
  }

  if (!fs.existsSync(DIST_DIR)) {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Àoliáo或 Blind Relay activo. Ejecuta "npm run build" para servir la interfaz web.');
    return;
  }

  let safePath = decodeURIComponent(reqUrl.pathname);
  if (safePath === '/') safePath = '/index.html';
  const resolved = path.resolve(DIST_DIR, '.' + safePath);

  // Prevent path traversal
  if (!resolved.startsWith(DIST_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  let filePath = resolved;
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    // SPA fallback only for non-asset routes
    if (!path.extname(safePath)) {
      filePath = path.join(DIST_DIR, 'index.html');
    } else {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const cache = ext === '.html' || safePath === '/sw.js'
    ? 'no-cache'
    : 'public, max-age=31536000, immutable';

  res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': cache });
  fs.createReadStream(filePath).pipe(res);
}

function sendJson(ws, obj) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

function enqueueEnvelope(to, envelope) {
  if (!queues.has(to)) queues.set(to, []);
  const q = queues.get(to);
  if (q.some((item) => item.envelope.id === envelope.id)) return;
  if (q.length >= MAX_QUEUE_PER_MAILBOX) {
    q.shift(); // Drop oldest if mailbox is flooded
  }
  q.push({ envelope, expiresAt: Date.now() + ENVELOPE_TTL_MS });
}

function removeFromQueue(mailboxId, ids) {
  const q = queues.get(mailboxId);
  if (!q) return;
  const idSet = new Set(ids);
  const filtered = q.filter((item) => !idSet.has(item.envelope.id));
  if (filtered.length === 0) queues.delete(mailboxId);
  else queues.set(mailboxId, filtered);
}

function flushQueue(mailboxId, ws) {
  const q = queues.get(mailboxId);
  if (!q || q.length === 0) return;
  const now = Date.now();
  const valid = q.filter((item) => item.expiresAt > now);
  if (valid.length === 0) {
    queues.delete(mailboxId);
    return;
  }
  queues.set(mailboxId, valid);
  for (const item of valid) {
    sendJson(ws, { type: 'envelope', envelope: item.envelope });
  }
}

function notifyPresence(mailboxId, online) {
  const event = JSON.stringify({ type: 'presence', mailboxId, online });
  for (const sockets of clients.values()) {
    for (const s of sockets) {
      if (s.readyState === WebSocket.OPEN && s.watchedMailboxes?.has(mailboxId)) {
        s.send(event);
      }
    }
  }
}

function isValidEnvelope(env) {
  return (
    env &&
    typeof env === 'object' &&
    env.v === 1 &&
    typeof env.id === 'string' && env.id.length >= 6 && env.id.length <= 64 &&
    typeof env.from === 'string' && MAILBOX_RE.test(env.from) &&
    typeof env.to === 'string' && MAILBOX_RE.test(env.to) &&
    typeof env.ts === 'number' &&
    typeof env.iv === 'string' && env.iv.length >= 12 &&
    typeof env.ct === 'string' && env.ct.length >= 8 &&
    typeof env.sig === 'string' && env.sig.length >= 40
  );
}

const server = http.createServer(serveStatic);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_ENVELOPE_BYTES + 4096 });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.mailboxId = null;
  ws.watchedMailboxes = new Set();
  ws.rateWindowStart = Date.now();
  ws.rateCount = 0;

  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    const now = Date.now();
    if (now - ws.rateWindowStart > 10_000) {
      ws.rateWindowStart = now;
      ws.rateCount = 0;
    }
    if (++ws.rateCount > 120) {
      sendJson(ws, { type: 'error', message: 'Límite de tasa excedido temporalmente.' });
      return;
    }

    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }

    if (msg.type === 'register') {
      if (typeof msg.mailboxId !== 'string' || !MAILBOX_RE.test(msg.mailboxId)) {
        sendJson(ws, { type: 'error', message: 'Mailbox ID inválido.' });
        return;
      }
      // Detach previous mailbox if changed
      if (ws.mailboxId && clients.has(ws.mailboxId)) {
        clients.get(ws.mailboxId).delete(ws);
        if (clients.get(ws.mailboxId).size === 0) {
          clients.delete(ws.mailboxId);
          notifyPresence(ws.mailboxId, false);
        }
      }
      ws.mailboxId = msg.mailboxId;
      const wasOnline = clients.has(ws.mailboxId);
      if (!clients.has(ws.mailboxId)) clients.set(ws.mailboxId, new Set());
      clients.get(ws.mailboxId).add(ws);

      sendJson(ws, { type: 'registered', mailboxId: ws.mailboxId });
      flushQueue(ws.mailboxId, ws);
      if (!wasOnline) notifyPresence(ws.mailboxId, true);
      return;
    }

    if (msg.type === 'watch_presence' && Array.isArray(msg.mailboxes)) {
      ws.watchedMailboxes = new Set(msg.mailboxes.filter((m) => typeof m === 'string' && MAILBOX_RE.test(m)));
      const statuses = {};
      for (const id of ws.watchedMailboxes) {
        statuses[id] = clients.has(id) && clients.get(id).size > 0;
      }
      sendJson(ws, { type: 'presence_snapshot', statuses });
      return;
    }

    if (msg.type === 'ack' && ws.mailboxId && Array.isArray(msg.ids)) {
      removeFromQueue(ws.mailboxId, msg.ids.slice(0, 200));
      return;
    }

    if (msg.type === 'relay') {
      const env = msg.envelope;
      if (!ws.mailboxId || !isValidEnvelope(env) || env.from !== ws.mailboxId) {
        sendJson(ws, { type: 'error', message: 'Sobre cifrado rechazado por validación.' });
        return;
      }
      // Store-and-forward: always queue briefly until recipient ACKs receipt,
      // or deliver directly if online sockets exist.
      const recipients = clients.get(env.to);
      let deliveredOnline = false;
      if (recipients && recipients.size > 0) {
        const packet = JSON.stringify({ type: 'envelope', envelope: env });
        for (const target of recipients) {
          if (target.readyState === WebSocket.OPEN) {
            target.send(packet);
            deliveredOnline = true;
          }
        }
      }
      if (!msg.ephemeral && !deliveredOnline) {
        enqueueEnvelope(env.to, env);
      }
      sendJson(ws, {
        type: 'relay_ack',
        id: env.id,
        status: deliveredOnline ? 'delivered' : 'queued',
      });
    }
  });

  ws.on('close', () => {
    if (ws.mailboxId && clients.has(ws.mailboxId)) {
      const set = clients.get(ws.mailboxId);
      set.delete(ws);
      if (set.size === 0) {
        clients.delete(ws.mailboxId);
        notifyPresence(ws.mailboxId, false);
      }
    }
  });
});

// Periodic cleanup of stale sockets and expired queued envelopes
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
  const now = Date.now();
  for (const [id, q] of queues.entries()) {
    const valid = q.filter((item) => item.expiresAt > now);
    if (valid.length === 0) queues.delete(id);
    else queues.set(id, valid);
  }
}, 30_000);

wss.on('close', () => clearInterval(heartbeat));

server.listen(PORT, HOST, () => {
  console.log(`Àoliáo或 Blind Relay escuchando en http://${HOST}:${PORT} (WS: /ws)`);
});
