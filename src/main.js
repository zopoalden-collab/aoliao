import './styles.css';
import {
  generateIdentity,
  deriveSharedKey,
  computeSafetyNumber,
  createInviteUri,
  parseAndVerifyInvite,
  encryptEnvelope,
  decryptEnvelope,
  createSignedHello,
  encryptWithPassphrase,
  decryptWithPassphrase,
  hashPin,
  verifyPin,
  randomId,
} from './crypto/e2ee.js';
import { renderQrCanvas, downloadQrCard, scanVideoFrame, scanImageFile } from './qr/qr.js';
import { store, defaultRelayWsUrl, PUBLIC_APP_URL, RELEASES_URL } from './state/store.js';
import { TransportClient } from './net/transport.js';
import { icons } from './ui/icons.js';
import {
  esc,
  toast,
  avatarColor,
  initials,
  formatTime,
  formatDayLabel,
  formatDuration,
  formatTtl,
  playSoftChime,
  compressImageFile,
  copyText,
  shareText,
  downloadJsonFile,
} from './ui/helpers.js';

// ============================================================================
// Application State
// ============================================================================

const state = {
  identity: store.getIdentity(),
  contacts: store.getContacts(), // [{ mailboxId, displayName, bio, ecdhPub, ecdsaPub, vaultCode, verified, ttl, isEcho, echoPriv?, lastReadTs, unread }]
  messagesMap: store.getMessagesMap(), // { [mailboxId]: [msg] }
  settings: store.getSettings(),
  pinRecord: store.getPin(),
  locked: Boolean(store.getPin()),
  pinBuffer: '',

  activeContactId: null,
  searchQuery: '',
  drawerOpen: false,
  connStatus: 'connecting', // 'online' | 'connecting' | 'local'
  presence: {}, // { [mailboxId]: boolean }
  typing: {}, // { [mailboxId]: timestamp }
  replyTo: null, // { id, senderName, preview }

  // Ephemeral crypto cache (non-serializable CryptoKey objects)
  sharedKeys: new Map(),
  safetyNumbers: new Map(),
  seenEnvelopeIds: new Set(),

  // Modals
  modal: null, // null | 'my-qr' | 'scan-qr' | 'settings' | 'lightbox' | 'confirm-wipe'
  scanTab: 'camera', // 'camera' | 'upload' | 'paste'
  pendingContact: null, // verified parsed invite waiting confirmation
  pendingSafety: null,
  lightboxSrc: '',

  // Recording state
  recorder: null,
  recordChunks: [],
  recordTimer: null,
  recordSeconds: 0,
  recordingActive: false,

  // Active camera scanner
  scanStream: null,
  scanRaf: null,
};

let transport = null;
let typingDebounce = null;
let lastTypingSentAt = 0;

const root = document.getElementById('root');

// ============================================================================
// Crypto Key Helpers
// ============================================================================

async function getSharedKey(contact) {
  if (state.sharedKeys.has(contact.mailboxId)) return state.sharedKeys.get(contact.mailboxId);
  const key = await deriveSharedKey(state.identity, contact.ecdhPub, contact.ecdsaPub);
  state.sharedKeys.set(contact.mailboxId, key);
  return key;
}

async function getSafety(contact) {
  if (state.safetyNumbers.has(contact.mailboxId)) return state.safetyNumbers.get(contact.mailboxId);
  const safety = await computeSafetyNumber(state.identity, contact.ecdhPub, contact.ecdsaPub);
  state.safetyNumbers.set(contact.mailboxId, safety);
  return safety;
}

function getEffectiveRelayUrl() {
  return (state.settings.relayUrl || '').trim() || defaultRelayWsUrl();
}

function saveContacts() {
  store.setContacts(state.contacts);
}

function saveMessages() {
  store.setMessagesMap(state.messagesMap);
}

function getMessages(mailboxId) {
  return state.messagesMap[mailboxId] || [];
}

function applyTheme() {
  document.documentElement.setAttribute('data-theme', state.settings.theme === 'light' ? 'light' : 'dark');
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', state.settings.theme === 'light' ? '#f3eee4' : '#0a0a09');
}

// ============================================================================
// Transport Initialization & Incoming Envelopes
// ============================================================================

function initTransport() {
  if (transport) transport.destroy();
  if (!state.identity) return;

  transport = new TransportClient({
    mailboxId: state.identity.mailboxId,
    relayUrl: getEffectiveRelayUrl(),
    onEnvelope: (env) => handleIncomingEnvelope(env),
    onRelayAck: (id, status) => handleRelayAck(id, status),
    onStatusChange: (mode) => {
      state.connStatus = mode;
      updateConnectionUi();
    },
    onPresence: (mailboxId, online) => {
      state.presence[mailboxId] = online;
      if (state.activeContactId === mailboxId) renderChatHeader();
      renderContactList();
    },
  });

  transport.start();
  watchAllContacts();
}

function watchAllContacts() {
  if (!transport) return;
  const ids = state.contacts.filter((c) => !c.isEcho).map((c) => c.mailboxId);
  transport.watchPresence(ids);
}

function updateConnectionUi() {
  const dot = document.getElementById('conn-dot');
  const text = document.getElementById('conn-text');
  if (!dot || !text) return;
  dot.className = `status-dot ${state.connStatus === 'online' ? 'online' : state.connStatus === 'connecting' ? 'connecting' : ''}`;
  text.textContent =
    state.connStatus === 'online'
      ? 'Relay cifrado activo'
      : state.connStatus === 'connecting'
      ? 'Conectando…'
      : 'Canal local · E2EE';
}

function handleRelayAck(id, status) {
  let changed = false;
  for (const list of Object.values(state.messagesMap)) {
    const msg = list.find((m) => m.id === id);
    if (msg && msg.status !== 'read') {
      msg.status = status === 'delivered' ? 'delivered' : 'sent';
      changed = true;
    }
  }
  if (changed) {
    saveMessages();
    renderMessageStream();
  }
}

async function handleIncomingEnvelope(env) {
  if (!env || env.to !== state.identity?.mailboxId) return;
  if (state.seenEnvelopeIds.has(env.id)) return;
  state.seenEnvelopeIds.add(env.id);

  let contact = state.contacts.find((c) => c.mailboxId === env.from);

  // First-time signed hello packet when a peer scanned our QR
  if (!contact && env.helloPub?.k && env.helloPub?.s) {
    try {
      const derivedKey = await deriveSharedKey(state.identity, env.helloPub.k, env.helloPub.s);
      const inner = await decryptEnvelope(derivedKey, env.helloPub.s, env);
      if (inner?.type === 'hello' && inner.ecdhPub === env.helloPub.k && inner.ecdsaPub === env.helloPub.s) {
        contact = {
          mailboxId: env.from,
          displayName: String(inner.displayName || 'Nuevo contacto').slice(0, 40),
          bio: String(inner.bio || '').slice(0, 90),
          ecdhPub: inner.ecdhPub,
          ecdsaPub: inner.ecdsaPub,
          vaultCode: inner.vaultCode || '',
          verified: false,
          ttl: 0,
          unread: 0,
          addedAt: Date.now(),
        };
        state.contacts.unshift(contact);
        state.sharedKeys.set(contact.mailboxId, derivedKey);
        saveContacts();
        watchAllContacts();
        toast(`${contact.displayName} te agregó por QR`);
        renderContactList();
      }
      return;
    } catch {
      return; // Invalid hello signature — silently drop
    }
  }

  if (!contact) return;

  let payload;
  try {
    const sharedKey = await getSharedKey(contact);
    payload = await decryptEnvelope(sharedKey, contact.ecdsaPub, env);
  } catch {
    return; // Tampered or invalid envelope
  }

  if (payload.type === 'hello') {
    if (payload.displayName) contact.displayName = String(payload.displayName).slice(0, 40);
    if (payload.bio !== undefined) contact.bio = String(payload.bio).slice(0, 90);
    saveContacts();
    renderContactList();
    return;
  }

  if (payload.type === 'typing') {
    state.typing[contact.mailboxId] = Date.now();
    if (state.activeContactId === contact.mailboxId) renderChatHeader();
    setTimeout(() => {
      if (Date.now() - (state.typing[contact.mailboxId] || 0) >= 3400) {
        delete state.typing[contact.mailboxId];
        if (state.activeContactId === contact.mailboxId) renderChatHeader();
      }
    }, 3600);
    return;
  }

  if (payload.type === 'read_receipt' && Array.isArray(payload.ids)) {
    const list = getMessages(contact.mailboxId);
    const idSet = new Set(payload.ids);
    let updated = false;
    for (const m of list) {
      if (m.dir === 'out' && idSet.has(m.id)) {
        m.status = 'read';
        updated = true;
      }
    }
    if (updated) {
      saveMessages();
      if (state.activeContactId === contact.mailboxId) renderMessageStream();
    }
    return;
  }

  if (payload.type === 'reaction' && payload.targetId && payload.emoji) {
    const list = getMessages(contact.mailboxId);
    const target = list.find((m) => m.id === payload.targetId);
    if (target) {
      target.reactions = target.reactions || [];
      if (!target.reactions.includes(payload.emoji)) {
        target.reactions.push(payload.emoji);
        saveMessages();
        if (state.activeContactId === contact.mailboxId) renderMessageStream();
      }
    }
    return;
  }

  if (payload.type === 'message') {
    delete state.typing[contact.mailboxId];
    const msg = {
      id: env.id,
      dir: 'in',
      kind: payload.kind || 'text',
      text: payload.text || '',
      media: payload.media || null,
      duration: payload.duration || 0,
      replyTo: payload.replyTo || null,
      ts: env.ts || Date.now(),
      ttl: Number(payload.ttl || 0),
      expiresAt: payload.ttl ? Date.now() + Number(payload.ttl) * 1000 : 0,
      reactions: [],
    };
    pushMessage(contact.mailboxId, msg);

    if (state.settings.soundEnabled && !state.locked) playSoftChime('receive');

    if (state.activeContactId === contact.mailboxId && !state.locked) {
      sendReadReceipt(contact, [msg.id]);
    } else {
      contact.unread = (contact.unread || 0) + 1;
      saveContacts();
    }
    renderContactList();
    if (state.activeContactId === contact.mailboxId) renderMessageStream(true);
  }
}

function pushMessage(mailboxId, msg) {
  if (!state.messagesMap[mailboxId]) state.messagesMap[mailboxId] = [];
  const list = state.messagesMap[mailboxId];
  if (list.some((m) => m.id === msg.id)) return;
  list.push(msg);
  // Keep latest 500 messages per chat in local storage
  if (list.length > 500) list.splice(0, list.length - 500);
  saveMessages();
}

async function sendReadReceipt(contact, ids) {
  if (state.settings.stealthMode || !ids.length || contact.isEcho) return;
  const key = await getSharedKey(contact);
  const env = await encryptEnvelope(key, state.identity, contact.mailboxId, {
    type: 'read_receipt',
    ids,
  });
  transport?.sendEnvelope(env, { ephemeral: true });
}

async function sendTyping(contact) {
  if (state.settings.stealthMode || contact.isEcho) return;
  if (Date.now() - lastTypingSentAt < 2500) return;
  lastTypingSentAt = Date.now();
  const key = await getSharedKey(contact);
  const env = await encryptEnvelope(key, state.identity, contact.mailboxId, {
    type: 'typing',
  });
  transport?.sendEnvelope(env, { ephemeral: true });
}

async function sendMessageToActive({ kind = 'text', text = '', media = null, duration = 0 }) {
  const contact = state.contacts.find((c) => c.mailboxId === state.activeContactId);
  if (!contact) return;

  const ttl = Number(contact.ttl || 0);
  const replySnap = state.replyTo ? { ...state.replyTo } : null;
  state.replyTo = null;

  const msgId = randomId(12);
  const msg = {
    id: msgId,
    dir: 'out',
    kind,
    text,
    media,
    duration,
    replyTo: replySnap,
    ts: Date.now(),
    status: 'sent',
    ttl,
    expiresAt: ttl ? Date.now() + ttl * 1000 : 0,
    reactions: [],
  };

  pushMessage(contact.mailboxId, msg);
  if (state.settings.soundEnabled) playSoftChime('send');
  renderReplyBanner();
  renderContactList();
  renderMessageStream(true);

  const key = await getSharedKey(contact);
  const env = await encryptEnvelope(
    key,
    state.identity,
    contact.mailboxId,
    {
      type: 'message',
      kind,
      text,
      media,
      duration,
      replyTo: replySnap,
      ttl,
    },
    msgId
  );

  // Local Echo Vault performs a REAL ECDH + ECDSA + AES-256-GCM decrypt & re-encrypt round-trip
  if (contact.isEcho && contact.echoIdentity) {
    setTimeout(async () => {
      try {
        const echoShared = await deriveSharedKey(contact.echoIdentity, state.identity.ecdhPub, state.identity.ecdsaPub);
        const decrypted = await decryptEnvelope(echoShared, state.identity.ecdsaPub, env);
        msg.status = 'read';
        saveMessages();
        renderMessageStream();

        const replyText =
          decrypted.kind === 'image'
            ? 'Imagen recibida y descifrada con éxito en la Bóveda Eco (AES-256-GCM).'
            : decrypted.kind === 'voice'
            ? 'Nota de voz descifrada y verificada correctamente con tu firma ECDSA.'
            : `Eco cifrado verificado: «${decrypted.text}»`;

        const echoReplyEnv = await encryptEnvelope(echoShared, contact.echoIdentity, state.identity.mailboxId, {
          type: 'message',
          kind: 'text',
          text: replyText,
          ttl: decrypted.ttl || 0,
        });
        await handleIncomingEnvelope(echoReplyEnv);
      } catch (err) {
        console.error('Echo crypto error:', err);
      }
    }, 650);
    return;
  }

  transport?.sendEnvelope(env);
}

// ============================================================================
// Echo Demo Contact (100% Real Web Crypto Round-Trip)
// ============================================================================

async function addEchoVault() {
  const existing = state.contacts.find((c) => c.isEcho);
  if (existing) {
    openChat(existing.mailboxId);
    return;
  }
  const echoId = await generateIdentity('Bóveda Eco', 'Prueba real E2EE · ECDH + AES-256-GCM');
  const contact = {
    mailboxId: echoId.mailboxId,
    displayName: 'Bóveda Eco',
    bio: 'Contacto local para probar cifrado real extremo a extremo.',
    ecdhPub: echoId.ecdhPub,
    ecdsaPub: echoId.ecdsaPub,
    vaultCode: echoId.vaultCode,
    verified: true,
    ttl: 0,
    unread: 0,
    isEcho: true,
    echoIdentity: echoId,
    addedAt: Date.now(),
  };
  state.contacts.unshift(contact);
  state.presence[contact.mailboxId] = true;
  saveContacts();

  const echoShared = await deriveSharedKey(echoId, state.identity.ecdhPub, state.identity.ecdsaPub);
  const welcomeEnv = await encryptEnvelope(echoShared, echoId, state.identity.mailboxId, {
    type: 'message',
    kind: 'text',
    text: 'Bienvenido a Àoliáo或. Este mensaje acaba de cifrarse y descifrarse realmente con ECDH P-256 + AES-256-GCM en tu dispositivo. Escríbeme algo o prueba a agregar un contacto real escaneando su código QR.',
  });
  await handleIncomingEnvelope(welcomeEnv);
  openChat(contact.mailboxId);
  toast('Bóveda Eco lista para probar');
}

// ============================================================================
// Disappearing Messages Cleanup Sweep
// ============================================================================

setInterval(() => {
  if (!state.identity) return;
  const now = Date.now();
  let changed = false;
  for (const [id, list] of Object.entries(state.messagesMap)) {
    const filtered = list.filter((m) => !m.expiresAt || m.expiresAt > now);
    if (filtered.length !== list.length) {
      state.messagesMap[id] = filtered;
      changed = true;
    }
  }
  if (changed) {
    saveMessages();
    renderContactList();
    renderMessageStream();
  }
}, 4000);

// ============================================================================
// Rendering Core
// ============================================================================

function render() {
  applyTheme();
  if (!state.identity) {
    renderOnboarding();
    return;
  }
  if (state.locked) {
    renderLockScreen();
    return;
  }
  renderWorkspace();
}

function renderOnboarding() {
  root.innerHTML = `
    <div class="luxury-backdrop">
      <div class="onboarding-card">
        <img src="/icons/emblem-256.png" alt="Àoliáo或" class="onboarding-emblem" />
        <h1 class="onboarding-title">Àoliáo或</h1>
        <p class="onboarding-subtitle">
          Mensajería privada cifrada de extremo a extremo. Sin teléfono ni cuentas: agrega personas únicamente escaneando su código QR.
        </p>

        <form id="onboarding-form" class="onboarding-form">
          <div class="field">
            <label for="onb-name">Tu nombre visible</label>
            <input id="onb-name" class="input" type="text" maxlength="40" placeholder="Ej. Alejandro" required autocomplete="off" />
          </div>
          <div class="field">
            <label for="onb-bio">Estado breve <span style="color:var(--ink-3)">(opcional)</span></label>
            <input id="onb-bio" class="input" type="text" maxlength="80" placeholder="Solo contactos por QR" autocomplete="off" />
          </div>
          <div class="field">
            <label for="onb-pin">PIN de bloqueo local <span style="color:var(--ink-3)">(opcional, 4–8 dígitos)</span></label>
            <input id="onb-pin" class="input mono" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="8" placeholder="••••" autocomplete="new-password" />
            <span class="field-hint">Protege tu pantalla si alguien toma tu dispositivo.</span>
          </div>
          <button type="submit" class="btn btn-primary btn-block" id="onb-submit" style="margin-top:6px">
            ${icons.lock(16)} Crear mi bóveda privada
          </button>
        </form>

        <button type="button" class="onboarding-restore" id="btn-restore-initial">
          ${icons.upload(15)} Restaurar respaldo (.aoliao)
        </button>
        <input type="file" id="restore-file-initial" accept=".aoliao,.json" hidden />

        <div class="onboarding-specs">
          ECDH P-256 · AES-256-GCM · ECDSA · Cero Registro
        </div>
      </div>
    </div>
  `;

  document.getElementById('onboarding-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('onb-submit');
    const name = document.getElementById('onb-name').value.trim();
    const bio = document.getElementById('onb-bio').value.trim();
    const pin = document.getElementById('onb-pin').value.trim();

    if (!name) return toast('Ingresa tu nombre visible', 'error');
    if (pin && (pin.length < 4 || !/^\d+$/.test(pin))) {
      return toast('El PIN debe tener entre 4 y 8 dígitos', 'error');
    }

    btn.disabled = true;
    btn.textContent = 'Generando llaves P-256…';
    try {
      const id = await generateIdentity(name, bio);
      store.setIdentity(id);
      state.identity = id;
      if (pin) {
        const pinRec = await hashPin(pin);
        store.setPin(pinRec);
        state.pinRecord = pinRec;
      }
      state.locked = false;
      initTransport();
      render();
      toast('Bóveda privada creada con éxito');
    } catch (err) {
      toast(err.message || 'Error generando llaves', 'error');
      btn.disabled = false;
      btn.innerHTML = `${icons.lock(16)} Crear mi bóveda privada`;
    }
  });

  const fileInput = document.getElementById('restore-file-initial');
  document.getElementById('btn-restore-initial').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    await importEncryptedBackupFile(file);
  });
}

function renderLockScreen() {
  const dots = Array.from({ length: 6 }, (_, i) =>
    `<span class="lock-dot${i < state.pinBuffer.length ? ' filled' : ''}"></span>`
  ).join('');

  root.innerHTML = `
    <div class="luxury-backdrop">
      <div class="lock-card" id="lock-card">
        <img src="/icons/emblem-256.png" alt="Àoliáo或" class="onboarding-emblem" style="width:60px;height:60px;border-radius:16px;margin-bottom:14px" />
        <h2 class="brand-wordmark" style="font-size:28px;margin-bottom:4px">Àoliáo或</h2>
        <p style="font-size:12.5px;color:var(--ink-3)">Bóveda bloqueada · Ingresa tu PIN</p>
        <div class="lock-dots" id="lock-dots">${dots}</div>
        <div class="lock-keypad">
          ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `<button class="lock-key" data-digit="${n}">${n}</button>`).join('')}
          <button class="lock-key empty" disabled></button>
          <button class="lock-key" data-digit="0">0</button>
          <button class="lock-key" id="lock-back" aria-label="Borrar">${icons.backspace(18)}</button>
        </div>
        <button class="btn btn-primary btn-block" id="lock-unlock-btn" style="margin-top:16px">
          ${icons.unlock(16)} Desbloquear
        </button>
      </div>
    </div>
  `;

  const tryUnlock = async () => {
    if (state.pinBuffer.length < 4) return;
    const ok = await verifyPin(state.pinBuffer, state.pinRecord);
    if (ok) {
      state.locked = false;
      state.pinBuffer = '';
      render();
      initTransport();
    } else {
      state.pinBuffer = '';
      const card = document.getElementById('lock-card');
      card?.classList.remove('shake');
      void card?.offsetWidth;
      card?.classList.add('shake');
      toast('PIN incorrecto', 'error');
      document.getElementById('lock-dots').innerHTML = Array.from({ length: 6 }, () => '<span class="lock-dot"></span>').join('');
    }
  };

  root.querySelectorAll('[data-digit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.pinBuffer.length >= 8) return;
      state.pinBuffer += btn.dataset.digit;
      const dotsEl = document.getElementById('lock-dots');
      const total = Math.max(6, state.pinBuffer.length);
      dotsEl.innerHTML = Array.from({ length: total }, (_, i) =>
        `<span class="lock-dot${i < state.pinBuffer.length ? ' filled' : ''}"></span>`
      ).join('');
    });
  });

  document.getElementById('lock-back').addEventListener('click', () => {
    state.pinBuffer = state.pinBuffer.slice(0, -1);
    const dotsEl = document.getElementById('lock-dots');
    const total = Math.max(6, state.pinBuffer.length);
    dotsEl.innerHTML = Array.from({ length: total }, (_, i) =>
      `<span class="lock-dot${i < state.pinBuffer.length ? ' filled' : ''}"></span>`
    ).join('');
  });

  document.getElementById('lock-unlock-btn').addEventListener('click', tryUnlock);
}

function renderWorkspace() {
  const classes = ['app-shell'];
  if (state.activeContactId) classes.push('chat-open');
  if (state.drawerOpen && state.activeContactId) classes.push('drawer-open');

  root.innerHTML = `
    <div class="${classes.join(' ')}" id="app-shell">
      <aside class="sidebar">
        <header class="sidebar-header">
          <div class="brand-group">
            <img src="/icons/emblem-256.png" alt="Àoliáo或" class="brand-emblem-sm" />
            <div>
              <div class="brand-title-sm">Àoliáo或</div>
              <div class="conn-status">
                <span class="status-dot" id="conn-dot"></span>
                <span id="conn-text">Conectando…</span>
              </div>
            </div>
          </div>
          <div class="header-actions">
            ${state.pinRecord ? `<button class="icon-btn" id="btn-lock-now" title="Bloquear bóveda">${icons.lock(17)}</button>` : ''}
            <button class="icon-btn" id="btn-settings" title="Ajustes y seguridad">${icons.settings(17)}</button>
          </div>
        </header>

        <div class="qr-action-strip">
          <button class="qr-action-btn primary-gold" id="btn-my-qr">
            ${icons.qr(16)} Mi QR
          </button>
          <button class="qr-action-btn" id="btn-scan-qr">
            ${icons.scan(16)} Escanear
          </button>
        </div>

        <div class="sidebar-search">
          <span class="search-icon">${icons.search(14)}</span>
          <input id="contact-search" class="search-input" type="search" placeholder="Buscar contactos…" value="${esc(state.searchQuery)}" />
        </div>

        <div class="contact-list" id="contact-list"></div>

        <footer class="sidebar-footer">
          <div class="me-info">
            <div class="me-name">${esc(state.identity.displayName)}</div>
            <div class="me-code">${esc(state.identity.vaultCode)}</div>
          </div>
          <button class="icon-btn" id="btn-theme" title="Cambiar tema">
            ${state.settings.theme === 'dark' ? icons.sun(16) : icons.moon(16)}
          </button>
        </footer>
      </aside>

      <main class="chat-pane" id="chat-pane"></main>
      <aside class="info-drawer" id="info-drawer" ${state.drawerOpen && state.activeContactId ? '' : 'hidden'}></aside>
    </div>
    <div id="modal-root"></div>
  `;

  updateConnectionUi();
  bindSidebarEvents();
  renderContactList();
  renderChatPane();
  if (state.drawerOpen && state.activeContactId) renderInfoDrawer();
  renderModal();
}

function bindSidebarEvents() {
  document.getElementById('btn-my-qr').addEventListener('click', () => openModal('my-qr'));
  document.getElementById('btn-scan-qr').addEventListener('click', () => openModal('scan-qr'));
  document.getElementById('btn-settings').addEventListener('click', () => openModal('settings'));
  document.getElementById('btn-theme').addEventListener('click', () => {
    state.settings.theme = state.settings.theme === 'dark' ? 'light' : 'dark';
    store.setSettings(state.settings);
    render();
  });
  document.getElementById('btn-lock-now')?.addEventListener('click', () => {
    state.locked = true;
    state.pinBuffer = '';
    closeModal();
    render();
  });
  document.getElementById('contact-search').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderContactList();
  });
}

function renderContactList() {
  const container = document.getElementById('contact-list');
  if (!container) return;

  const q = state.searchQuery.trim().toLowerCase();
  const filtered = state.contacts
    .filter((c) => !q || c.displayName.toLowerCase().includes(q) || (c.vaultCode || '').toLowerCase().includes(q))
    .sort((a, b) => {
      const lastA = getMessages(a.mailboxId).at(-1)?.ts || a.addedAt || 0;
      const lastB = getMessages(b.mailboxId).at(-1)?.ts || b.addedAt || 0;
      return lastB - lastA;
    });

  if (state.contacts.length === 0) {
    container.innerHTML = `
      <div class="sidebar-empty">
        <h3>Tu círculo está vacío</h3>
        <p>Nadie puede encontrarte ni escribirte hasta que intercambien su código QR privado.</p>
        <button class="btn btn-primary btn-sm" id="empty-scan-btn">${icons.scan(15)} Escanear primer contacto</button>
        <br />
        <button class="echo-btn" id="empty-echo-btn">${icons.sparkle(14)} Probar cifrado con Bóveda Eco</button>
      </div>
    `;
    document.getElementById('empty-scan-btn')?.addEventListener('click', () => openModal('scan-qr'));
    document.getElementById('empty-echo-btn')?.addEventListener('click', addEchoVault);
    return;
  }

  if (filtered.length === 0) {
    container.innerHTML = `<div class="sidebar-empty"><p>Sin resultados para «${esc(state.searchQuery)}»</p></div>`;
    return;
  }

  container.innerHTML = filtered
    .map((c) => {
      const last = getMessages(c.mailboxId).at(-1);
      const preview = last
        ? last.kind === 'image'
          ? 'Imagen cifrada'
          : last.kind === 'voice'
          ? `Nota de voz (${formatDuration(last.duration)})`
          : last.text
        : 'Canal cifrado listo';
      const isOnline = Boolean(state.presence[c.mailboxId] || c.isEcho);
      return `
        <button class="contact-item${c.mailboxId === state.activeContactId ? ' active' : ''}" data-contact="${esc(c.mailboxId)}">
          <div class="avatar" style="background:${avatarColor(c.mailboxId)}">
            ${esc(initials(c.displayName))}
            ${isOnline ? '<span class="presence-dot"></span>' : ''}
          </div>
          <div class="contact-meta">
            <div class="contact-row-top">
              <span class="contact-name">
                ${esc(c.displayName)}
                ${c.verified ? `<span class="verified-mark" title="Verificado">${icons.shieldCheck(13)}</span>` : ''}
              </span>
              <span class="contact-time">${last ? formatTime(last.ts) : ''}</span>
            </div>
            <div class="contact-row-bottom">
              <span class="contact-preview">${last?.dir === 'out' ? 'Tú: ' : ''}${esc(preview)}</span>
              ${c.unread > 0 ? `<span class="unread-badge">${c.unread}</span>` : ''}
            </div>
          </div>
        </button>
      `;
    })
    .join('');

  container.querySelectorAll('[data-contact]').forEach((btn) => {
    btn.addEventListener('click', () => openChat(btn.dataset.contact));
  });
}

function openChat(mailboxId) {
  state.activeContactId = mailboxId;
  state.replyTo = null;
  const contact = state.contacts.find((c) => c.mailboxId === mailboxId);
  if (contact && contact.unread > 0) {
    contact.unread = 0;
    saveContacts();
    const unreadIn = getMessages(mailboxId).filter((m) => m.dir === 'in').slice(-10).map((m) => m.id);
    if (unreadIn.length) sendReadReceipt(contact, unreadIn);
  }
  const shell = document.getElementById('app-shell');
  shell?.classList.add('chat-open');
  renderContactList();
  renderChatPane();
  if (state.drawerOpen) renderInfoDrawer();
}

function renderChatPane() {
  const pane = document.getElementById('chat-pane');
  if (!pane) return;

  const contact = state.contacts.find((c) => c.mailboxId === state.activeContactId);
  if (!contact) {
    pane.innerHTML = `
      <div class="chat-empty">
        <img src="/icons/emblem-256.png" alt="Àoliáo或" class="chat-empty-emblem" />
        <h2>Àoliáo或</h2>
        <p>Solo quienes intercambian llaves mediante código QR entran en tu círculo privado. Ningún servidor puede leer tus conversaciones.</p>
        <div class="chat-empty-actions">
          <button class="btn btn-primary" id="chat-empty-qr">${icons.qr(16)} Mi código QR</button>
          <button class="btn btn-secondary" id="chat-empty-scan">${icons.scan(16)} Escanear código</button>
        </div>
        <div class="vault-pill">
          ${icons.key(13)} ${esc(state.identity.vaultCode)}
        </div>
      </div>
    `;
    document.getElementById('chat-empty-qr').addEventListener('click', () => openModal('my-qr'));
    document.getElementById('chat-empty-scan').addEventListener('click', () => openModal('scan-qr'));
    return;
  }

  pane.innerHTML = `
    <header class="chat-header" id="chat-header"></header>
    <section class="message-stream" id="message-stream"></section>
    <footer class="composer-wrap" id="composer-wrap">
      <div id="reply-banner-slot"></div>
      <div id="composer-slot"></div>
    </footer>
  `;

  renderChatHeader();
  renderMessageStream(true);
  renderReplyBanner();
  renderComposer();
}

function renderChatHeader() {
  const header = document.getElementById('chat-header');
  const contact = state.contacts.find((c) => c.mailboxId === state.activeContactId);
  if (!header || !contact) return;

  const isTyping = Date.now() - (state.typing[contact.mailboxId] || 0) < 3500;
  const isOnline = Boolean(state.presence[contact.mailboxId] || contact.isEcho);
  const statusText = isTyping
    ? 'escribiendo…'
    : contact.isEcho
    ? 'Bóveda local · Prueba cifrada real'
    : isOnline
    ? 'En línea · E2EE'
    : 'Canal cifrado listo';

  header.innerHTML = `
    <div class="chat-header-left">
      <button class="icon-btn mobile-back" id="btn-mobile-back" aria-label="Volver">${icons.back(20)}</button>
      <div class="avatar sm" style="background:${avatarColor(contact.mailboxId)}">
        ${esc(initials(contact.displayName))}
        ${isOnline ? '<span class="presence-dot"></span>' : ''}
      </div>
      <div style="min-width:0">
        <div class="chat-peer-name">${esc(contact.displayName)}</div>
        <div class="chat-peer-status${isOnline || isTyping ? ' online' : ''}">
          ${statusText}
          ${contact.ttl ? `· ${icons.timer(11)} ${formatTtl(contact.ttl)}` : ''}
        </div>
      </div>
    </div>
    <div class="chat-header-right">
      <button class="verify-chip${contact.verified ? ' verified' : ''}" id="btn-verify-drawer">
        ${contact.verified ? icons.shieldCheck(14) : icons.shield(14)}
        ${contact.verified ? 'Verificado' : 'Verificar'}
      </button>
      <button class="icon-btn" id="btn-toggle-drawer" title="Seguridad y detalles">${icons.info(18)}</button>
    </div>
  `;

  document.getElementById('btn-mobile-back')?.addEventListener('click', () => {
    state.activeContactId = null;
    state.drawerOpen = false;
    renderWorkspace();
  });
  document.getElementById('btn-verify-drawer').addEventListener('click', toggleDrawer);
  document.getElementById('btn-toggle-drawer').addEventListener('click', toggleDrawer);
}

function toggleDrawer() {
  state.drawerOpen = !state.drawerOpen;
  const shell = document.getElementById('app-shell');
  const drawer = document.getElementById('info-drawer');
  if (state.drawerOpen) {
    shell?.classList.add('drawer-open');
    if (drawer) drawer.hidden = false;
    renderInfoDrawer();
  } else {
    shell?.classList.remove('drawer-open');
    if (drawer) drawer.hidden = true;
  }
}

async function renderInfoDrawer() {
  const drawer = document.getElementById('info-drawer');
  const contact = state.contacts.find((c) => c.mailboxId === state.activeContactId);
  if (!drawer || !contact) return;

  const safety = await getSafety(contact);

  drawer.innerHTML = `
    <div class="drawer-header">
      <h3>Seguridad del canal</h3>
      <button class="icon-btn" id="btn-close-drawer">${icons.close(18)}</button>
    </div>

    <div class="drawer-profile">
      <div class="avatar lg" style="background:${avatarColor(contact.mailboxId)}">${esc(initials(contact.displayName))}</div>
      <h4>${esc(contact.displayName)}</h4>
      <div class="vault-code-sm">${esc(contact.vaultCode || '—')}</div>
      ${contact.bio ? `<p style="font-size:12.5px;color:var(--ink-2);margin-top:8px">${esc(contact.bio)}</p>` : ''}
    </div>

    <div class="drawer-section">
      <span class="drawer-label">Código de seguridad (30 dígitos)</span>
      <p style="font-size:12px;color:var(--ink-2);line-height:1.45">
        Compara este código con ${esc(contact.displayName)} en persona para confirmar que no hay interceptación.
      </p>
      <div class="safety-grid">
        ${safety.groups.map((g) => `<span>${esc(g)}</span>`).join('')}
      </div>
      <button class="btn ${contact.verified ? 'btn-secondary' : 'btn-primary'} btn-block btn-sm" id="btn-toggle-verified">
        ${contact.verified ? icons.shieldCheck(15) + ' Contacto verificado' : icons.shieldCheck(15) + ' Marcar como verificado'}
      </button>
    </div>

    <div class="drawer-section">
      <span class="drawer-label">Mensajes temporales</span>
      <select class="select" id="select-ttl">
        <option value="0" ${!contact.ttl ? 'selected' : ''}>Desactivado</option>
        <option value="30" ${contact.ttl === 30 ? 'selected' : ''}>30 segundos</option>
        <option value="300" ${contact.ttl === 300 ? 'selected' : ''}>5 minutos</option>
        <option value="3600" ${contact.ttl === 3600 ? 'selected' : ''}>1 hora</option>
        <option value="86400" ${contact.ttl === 86400 ? 'selected' : ''}>24 horas</option>
      </select>
    </div>

    <div class="drawer-section">
      <span class="drawer-label">Acciones</span>
      <button class="btn btn-secondary btn-block btn-sm" id="btn-clear-chat">${icons.trash(14)} Limpiar conversación</button>
      <button class="btn btn-danger btn-block btn-sm" id="btn-delete-contact">${icons.close(14)} Eliminar contacto</button>
    </div>
  `;

  document.getElementById('btn-close-drawer').addEventListener('click', toggleDrawer);
  document.getElementById('btn-toggle-verified').addEventListener('click', () => {
    contact.verified = !contact.verified;
    saveContacts();
    renderChatHeader();
    renderContactList();
    renderInfoDrawer();
    toast(contact.verified ? 'Contacto marcado como verificado' : 'Verificación removida');
  });
  document.getElementById('select-ttl').addEventListener('change', (e) => {
    contact.ttl = Number(e.target.value);
    saveContacts();
    renderChatHeader();
    toast(contact.ttl ? `Mensajes temporales: ${formatTtl(contact.ttl)}` : 'Mensajes temporales desactivados');
  });
  document.getElementById('btn-clear-chat').addEventListener('click', () => {
    state.messagesMap[contact.mailboxId] = [];
    saveMessages();
    renderContactList();
    renderMessageStream();
    toast('Conversación limpiada localmente');
  });
  document.getElementById('btn-delete-contact').addEventListener('click', () => {
    state.contacts = state.contacts.filter((c) => c.mailboxId !== contact.mailboxId);
    delete state.messagesMap[contact.mailboxId];
    saveContacts();
    saveMessages();
    state.activeContactId = null;
    state.drawerOpen = false;
    watchAllContacts();
    renderWorkspace();
    toast('Contacto eliminado');
  });
}

function renderMessageStream(scrollBottom = false) {
  const stream = document.getElementById('message-stream');
  const contact = state.contacts.find((c) => c.mailboxId === state.activeContactId);
  if (!stream || !contact) return;

  const list = getMessages(contact.mailboxId);
  let lastDay = '';

  const notice = `
    <div class="e2ee-notice">
      ${icons.lock(14)}
      <span>Cifrado extremo a extremo con <strong>ECDH P-256 + AES-256-GCM</strong>. Ni el servidor ni terceros pueden leer estos mensajes.</span>
    </div>
  `;

  const body = list
    .map((m) => {
      const day = formatDayLabel(m.ts);
      const dayHtml = day !== lastDay ? ((lastDay = day), `<div class="date-divider">${esc(day)}</div>`) : '';
      const replyHtml = m.replyTo
        ? `<div class="msg-reply-quote"><strong>${esc(m.replyTo.senderName)}</strong>${esc(m.replyTo.preview)}</div>`
        : '';

      let contentHtml = '';
      if (m.kind === 'image' && m.media) {
        contentHtml += `<img class="msg-image" src="${esc(m.media)}" alt="Imagen cifrada" data-lightbox="${esc(m.media)}" />`;
        if (m.text) contentHtml += `<div class="msg-text">${esc(m.text)}</div>`;
      } else if (m.kind === 'voice' && m.media) {
        contentHtml += `
          <div class="voice-player" data-voice-id="${esc(m.id)}" data-voice-src="${esc(m.media)}">
            <button class="voice-play-btn" type="button" aria-label="Reproducir audio">${icons.play(13)}</button>
            <div class="voice-bar"><div class="voice-bar-fill"></div></div>
            <span class="voice-dur">${formatDuration(m.duration)}</span>
          </div>
        `;
      } else {
        contentHtml += `<div class="msg-text">${esc(m.text)}</div>`;
      }

      const statusIcon =
        m.dir === 'out'
          ? m.status === 'read'
            ? `<span class="msg-status-icon read" title="Leído">${icons.checkDouble(13)}</span>`
            : m.status === 'delivered'
            ? `<span class="msg-status-icon" title="Entregado">${icons.checkDouble(13)}</span>`
            : `<span class="msg-status-icon" title="Enviado">${icons.check(13)}</span>`
          : '';

      const reactionsHtml =
        m.reactions && m.reactions.length
          ? `<div class="msg-reactions">${m.reactions.map((r) => `<span class="reaction-chip">${esc(r)}</span>`).join('')}</div>`
          : '';

      return `
        ${dayHtml}
        <div class="msg-row ${m.dir}" data-msg-id="${esc(m.id)}">
          <div class="msg-bubble-wrap">
            <div class="msg-bubble">
              ${replyHtml}
              ${contentHtml}
              <div class="msg-meta">
                ${m.expiresAt ? `<span title="Mensaje temporal">${icons.timer(11)}</span>` : ''}
                <span>${formatTime(m.ts)}</span>
                ${statusIcon}
              </div>
            </div>
            <div class="msg-actions">
              <button class="msg-action-btn" data-react="✓" data-target="${esc(m.id)}" title="Confirmar">✓</button>
              <button class="msg-action-btn" data-reply="${esc(m.id)}" title="Responder">${icons.reply(13)}</button>
              ${m.text ? `<button class="msg-action-btn" data-copy="${esc(m.id)}" title="Copiar">${icons.copy(12)}</button>` : ''}
              <button class="msg-action-btn" data-del="${esc(m.id)}" title="Eliminar">${icons.trash(12)}</button>
            </div>
          </div>
          ${reactionsHtml}
        </div>
      `;
    })
    .join('');

  stream.innerHTML = notice + body;

  // Bind lightbox
  stream.querySelectorAll('[data-lightbox]').forEach((img) => {
    img.addEventListener('click', () => {
      state.lightboxSrc = img.dataset.lightbox;
      openModal('lightbox');
    });
  });

  // Bind voice players
  stream.querySelectorAll('.voice-player').forEach((player) => {
    const btn = player.querySelector('.voice-play-btn');
    const fill = player.querySelector('.voice-bar-fill');
    let audio = null;
    btn.addEventListener('click', () => {
      if (!audio) {
        audio = new Audio(player.dataset.voiceSrc);
        audio.ontimeupdate = () => {
          const pct = audio.duration ? (audio.currentTime / audio.duration) * 100 : 0;
          fill.style.width = `${pct}%`;
        };
        audio.onended = () => {
          btn.innerHTML = icons.play(13);
          fill.style.width = '0%';
        };
      }
      if (audio.paused) {
        audio.play().catch(() => {});
        btn.innerHTML = icons.pause(13);
      } else {
        audio.pause();
        btn.innerHTML = icons.play(13);
      }
    });
  });

  // Bind quick message actions
  stream.querySelectorAll('[data-reply]').forEach((b) => {
    b.addEventListener('click', () => {
      const m = list.find((x) => x.id === b.dataset.reply);
      if (!m) return;
      state.replyTo = {
        id: m.id,
        senderName: m.dir === 'out' ? state.identity.displayName : contact.displayName,
        preview: m.kind === 'image' ? 'Imagen cifrada' : m.kind === 'voice' ? 'Nota de voz' : m.text.slice(0, 70),
      };
      renderReplyBanner();
      document.getElementById('msg-input')?.focus();
    });
  });

  stream.querySelectorAll('[data-copy]').forEach((b) => {
    b.addEventListener('click', async () => {
      const m = list.find((x) => x.id === b.dataset.copy);
      if (!m?.text) return;
      await copyText(m.text);
      toast('Mensaje copiado');
    });
  });

  stream.querySelectorAll('[data-del]').forEach((b) => {
    b.addEventListener('click', () => {
      state.messagesMap[contact.mailboxId] = list.filter((x) => x.id !== b.dataset.del);
      saveMessages();
      renderContactList();
      renderMessageStream();
    });
  });

  stream.querySelectorAll('[data-react]').forEach((b) => {
    b.addEventListener('click', async () => {
      const m = list.find((x) => x.id === b.dataset.target);
      if (!m) return;
      const emoji = b.dataset.react;
      m.reactions = m.reactions || [];
      if (!m.reactions.includes(emoji)) m.reactions.push(emoji);
      saveMessages();
      renderMessageStream();
      if (!contact.isEcho) {
        const key = await getSharedKey(contact);
        const env = await encryptEnvelope(key, state.identity, contact.mailboxId, {
          type: 'reaction',
          targetId: m.id,
          emoji,
        });
        transport?.sendEnvelope(env);
      }
    });
  });

  if (scrollBottom) {
    stream.scrollTop = stream.scrollHeight;
  }
}

function renderReplyBanner() {
  const slot = document.getElementById('reply-banner-slot');
  if (!slot) return;
  if (!state.replyTo) {
    slot.innerHTML = '';
    return;
  }
  slot.innerHTML = `
    <div class="reply-banner">
      <div style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
        <strong style="color:var(--gold)">Respondiendo a ${esc(state.replyTo.senderName)}:</strong>
        ${esc(state.replyTo.preview)}
      </div>
      <button class="icon-btn" id="btn-cancel-reply" style="width:24px;height:24px">${icons.close(14)}</button>
    </div>
  `;
  document.getElementById('btn-cancel-reply').addEventListener('click', () => {
    state.replyTo = null;
    renderReplyBanner();
  });
}

function renderComposer() {
  const slot = document.getElementById('composer-slot');
  if (!slot) return;

  if (state.recordingActive) {
    slot.innerHTML = `
      <div class="recording-bar">
        <div style="display:flex;align-items:center;gap:10px">
          <span class="rec-dot"></span>
          <span class="mono" id="rec-timer">${formatDuration(state.recordSeconds)}</span>
          <span style="font-size:12.5px;color:var(--ink-2)">Grabando nota cifrada…</span>
        </div>
        <div style="display:flex;gap:8px">
          <button class="btn btn-secondary btn-sm" id="btn-cancel-rec">Cancelar</button>
          <button class="btn btn-primary btn-sm" id="btn-stop-rec">${icons.stop(12)} Enviar</button>
        </div>
      </div>
    `;
    document.getElementById('btn-cancel-rec').addEventListener('click', cancelVoiceRecording);
    document.getElementById('btn-stop-rec').addEventListener('click', stopAndSendVoiceRecording);
    return;
  }

  slot.innerHTML = `
    <div class="composer-row">
      <button class="icon-btn" id="btn-attach-img" title="Enviar imagen cifrada">${icons.image(18)}</button>
      <input type="file" id="img-file-input" accept="image/*" hidden />
      <textarea id="msg-input" class="composer-input" rows="1" placeholder="Escribe un mensaje cifrado…"></textarea>
      <button class="icon-btn" id="btn-record-voice" title="Nota de voz cifrada">${icons.mic(18)}</button>
      <button class="send-btn" id="btn-send-msg" title="Enviar mensaje">${icons.send(16)}</button>
    </div>
  `;

  const input = document.getElementById('msg-input');
  const sendBtn = document.getElementById('btn-send-msg');
  const imgInput = document.getElementById('img-file-input');

  const sendText = async () => {
    const val = input.value.trim();
    if (!val) return;
    input.value = '';
    input.style.height = 'auto';
    await sendMessageToActive({ kind: 'text', text: val });
  };

  sendBtn.addEventListener('click', sendText);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendText();
    }
  });
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(132, input.scrollHeight)}px`;
    const contact = state.contacts.find((c) => c.mailboxId === state.activeContactId);
    if (contact) {
      clearTimeout(typingDebounce);
      typingDebounce = setTimeout(() => sendTyping(contact), 120);
    }
  });

  document.getElementById('btn-attach-img').addEventListener('click', () => imgInput.click());
  imgInput.addEventListener('change', async () => {
    const file = imgInput.files?.[0];
    if (!file) return;
    imgInput.value = '';
    try {
      const dataUrl = await compressImageFile(file, 960, 0.78);
      await sendMessageToActive({ kind: 'image', media: dataUrl, text: '' });
    } catch (err) {
      toast(err.message || 'No se pudo procesar la imagen', 'error');
    }
  });

  document.getElementById('btn-record-voice').addEventListener('click', startVoiceRecording);
}

async function startVoiceRecording() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
    const recorder = new MediaRecorder(stream, { mimeType: mime });
    state.recordChunks = [];
    state.recordSeconds = 0;
    state.recorder = recorder;
    state.recordingActive = true;

    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) state.recordChunks.push(e.data);
    };

    recorder.start();
    state.recordTimer = setInterval(() => {
      state.recordSeconds += 1;
      const el = document.getElementById('rec-timer');
      if (el) el.textContent = formatDuration(state.recordSeconds);
      if (state.recordSeconds >= 120) stopAndSendVoiceRecording();
    }, 1000);
    renderComposer();
  } catch {
    toast('Permiso de micrófono no disponible', 'error');
  }
}

function cancelVoiceRecording() {
  clearInterval(state.recordTimer);
  if (state.recorder) {
    state.recorder.stream.getTracks().forEach((t) => t.stop());
    state.recorder.stop();
  }
  state.recorder = null;
  state.recordChunks = [];
  state.recordingActive = false;
  renderComposer();
}

function stopAndSendVoiceRecording() {
  clearInterval(state.recordTimer);
  const recorder = state.recorder;
  const dur = state.recordSeconds;
  if (!recorder) return;

  recorder.onstop = () => {
    const blob = new Blob(state.recordChunks, { type: recorder.mimeType || 'audio/webm' });
    recorder.stream.getTracks().forEach((t) => t.stop());
    const reader = new FileReader();
    reader.onload = async () => {
      await sendMessageToActive({ kind: 'voice', media: reader.result, duration: dur });
    };
    reader.readAsDataURL(blob);
  };

  state.recorder = null;
  state.recordingActive = false;
  recorder.stop();
  renderComposer();
}

// ============================================================================
// Modals (My QR, Scan QR, Settings, Lightbox, Wipe)
// ============================================================================

function openModal(name) {
  stopCameraScan();
  state.modal = name;
  state.pendingContact = null;
  state.pendingSafety = null;
  if (name === 'scan-qr') state.scanTab = 'camera';
  renderModal();
}

function closeModal() {
  stopCameraScan();
  state.modal = null;
  state.pendingContact = null;
  state.pendingSafety = null;
  const mRoot = document.getElementById('modal-root');
  if (mRoot) mRoot.innerHTML = '';
}

function stopCameraScan() {
  if (state.scanRaf) {
    cancelAnimationFrame(state.scanRaf);
    state.scanRaf = null;
  }
  if (state.scanStream) {
    state.scanStream.getTracks().forEach((t) => t.stop());
    state.scanStream = null;
  }
}

function renderModal() {
  const mRoot = document.getElementById('modal-root');
  if (!mRoot) return;
  if (!state.modal) {
    mRoot.innerHTML = '';
    return;
  }

  if (state.modal === 'lightbox') {
    mRoot.innerHTML = `
      <div class="modal-overlay" id="modal-overlay">
        <img src="${esc(state.lightboxSrc)}" class="lightbox-img" alt="Vista ampliada" />
      </div>
    `;
    document.getElementById('modal-overlay').addEventListener('click', closeModal);
    return;
  }

  if (state.modal === 'my-qr') {
    renderMyQrModal(mRoot);
    return;
  }

  if (state.modal === 'scan-qr') {
    renderScanQrModal(mRoot);
    return;
  }

  if (state.modal === 'settings') {
    renderSettingsModal(mRoot);
    return;
  }

  if (state.modal === 'confirm-wipe') {
    mRoot.innerHTML = `
      <div class="modal-overlay" id="modal-overlay">
        <div class="modal" role="dialog" aria-modal="true">
          <div class="modal-header">
            <h3 class="modal-title">Destruir bóveda local</h3>
            <button class="icon-btn" id="modal-close">${icons.close(18)}</button>
          </div>
          <p style="font-size:13.5px;color:var(--ink-2);line-height:1.55">
            Esta acción borrará permanentemente tus llaves privadas, tus contactos y todos tus mensajes de este dispositivo. Si no tienes un respaldo <span class="mono">.aoliao</span>, no podrás recuperarlos.
          </p>
          <div class="modal-actions-row" style="margin-top:20px">
            <button class="btn btn-secondary" id="wipe-cancel">Cancelar</button>
            <button class="btn btn-danger" id="wipe-confirm">Destruir todo</button>
          </div>
        </div>
      </div>
    `;
    document.getElementById('modal-close').addEventListener('click', closeModal);
    document.getElementById('wipe-cancel').addEventListener('click', closeModal);
    document.getElementById('modal-overlay').addEventListener('click', (e) => { if (e.target.id === 'modal-overlay') closeModal(); });
    document.getElementById('wipe-confirm').addEventListener('click', () => {
      transport?.destroy();
      store.wipeAll();
      state.identity = null;
      state.contacts = [];
      state.messagesMap = {};
      state.pinRecord = null;
      state.locked = false;
      state.activeContactId = null;
      closeModal();
      render();
      toast('Bóveda destruida completamente');
    });
  }
}

async function renderMyQrModal(mRoot) {
  mRoot.innerHTML = `
    <div class="modal-overlay" id="modal-overlay">
      <div class="modal" role="dialog" aria-modal="true">
        <div class="modal-header">
          <h3 class="modal-title">Mi código QR privado</h3>
          <button class="icon-btn" id="modal-close">${icons.close(18)}</button>
        </div>
        <div class="qr-center-box">
          <div class="qr-plate">
            <canvas id="my-qr-canvas" width="248" height="248"></canvas>
          </div>
          <div class="qr-peer-code">${esc(state.identity.vaultCode)}</div>
          <div class="qr-caption">
            Muestra este código a la persona que deseas agregar. Está firmado con tu llave ECDSA P-256.
          </div>
        </div>
        <div class="modal-actions">
          <div class="modal-actions-row">
            <button class="btn btn-secondary" id="btn-copy-invite">${icons.copy(15)} Copiar código</button>
            <button class="btn btn-primary" id="btn-download-card">${icons.share(15)} Compartir QR</button>
          </div>
          <button class="btn btn-secondary btn-block btn-sm" id="btn-share-invite-text">${icons.send(14)} Enviar código por WhatsApp / app</button>
          <button class="btn btn-ghost btn-block" id="btn-switch-scan">${icons.scan(15)} Escanear el QR de otra persona</button>
        </div>
      </div>
    </div>
  `;

  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('modal-overlay').addEventListener('click', (e) => { if (e.target.id === 'modal-overlay') closeModal(); });
  document.getElementById('btn-switch-scan').addEventListener('click', () => openModal('scan-qr'));

  const uri = await createInviteUri(state.identity, state.settings.relayUrl || '');
  const canvas = document.getElementById('my-qr-canvas');
  if (canvas) await renderQrCanvas(canvas, uri, 248);

  document.getElementById('btn-copy-invite').addEventListener('click', async () => {
    await copyText(uri);
    toast('Código de invitación copiado');
  });
  document.getElementById('btn-download-card').addEventListener('click', async () => {
    const res = await downloadQrCard({
      uri,
      displayName: state.identity.displayName,
      vaultCode: state.identity.vaultCode,
    });
    if (res === 'downloaded') toast('Tarjeta de invitación descargada');
  });
  document.getElementById('btn-share-invite-text').addEventListener('click', async () => {
    const msg = `Agrégate a mi círculo privado en Àoliáo或 (${state.identity.vaultCode}).\n\n1. Abre la app: ${PUBLIC_APP_URL}\n2. Pulsa "Escanear" → "Pegar código" y usa:\n${uri}`;
    const res = await shareText(msg, `Invitación privada Àoliáo或 de ${state.identity.displayName}`);
    if (res === 'copied') toast('Invitación copiada para compartir');
  });
}

function renderScanQrModal(mRoot) {
  if (state.pendingContact) {
    const p = state.pendingContact;
    const s = state.pendingSafety;
    mRoot.innerHTML = `
      <div class="modal-overlay" id="modal-overlay">
        <div class="modal" role="dialog" aria-modal="true">
          <div class="modal-header">
            <h3 class="modal-title">Verificar contacto</h3>
            <button class="icon-btn" id="modal-close">${icons.close(18)}</button>
          </div>
          <div class="drawer-profile">
            <div class="avatar lg" style="background:${avatarColor(p.mailboxId)}">${esc(initials(p.displayName))}</div>
            <h4>${esc(p.displayName)}</h4>
            <div class="vault-code-sm">${esc(p.vaultCode)}</div>
          </div>
          <div class="e2ee-notice" style="margin:12px 0">
            ${icons.shieldCheck(15)}
            <span>Firma criptográfica ECDSA válida. Confirma este código de seguridad con la persona:</span>
          </div>
          <div class="safety-grid">
            ${s.groups.map((g) => `<span>${esc(g)}</span>`).join('')}
          </div>
          <div class="modal-actions-row" style="margin-top:18px">
            <button class="btn btn-secondary" id="btn-reject-peer">Cancelar</button>
            <button class="btn btn-primary" id="btn-confirm-peer">${icons.shieldCheck(15)} Agregar y chatear</button>
          </div>
        </div>
      </div>
    `;
    document.getElementById('modal-close').addEventListener('click', closeModal);
    document.getElementById('btn-reject-peer').addEventListener('click', () => {
      state.pendingContact = null;
      renderScanQrModal(mRoot);
    });
    document.getElementById('btn-confirm-peer').addEventListener('click', confirmAddPeer);
    return;
  }

  mRoot.innerHTML = `
    <div class="modal-overlay" id="modal-overlay">
      <div class="modal" role="dialog" aria-modal="true">
        <div class="modal-header">
          <h3 class="modal-title">Agregar por QR</h3>
          <button class="icon-btn" id="modal-close">${icons.close(18)}</button>
        </div>

        <div class="tabs">
          <button class="tab-btn${state.scanTab === 'camera' ? ' active' : ''}" data-tab="camera">Cámara</button>
          <button class="tab-btn${state.scanTab === 'upload' ? ' active' : ''}" data-tab="upload">Subir imagen</button>
          <button class="tab-btn${state.scanTab === 'paste' ? ' active' : ''}" data-tab="paste">Pegar código</button>
        </div>

        <div id="scan-tab-content"></div>
      </div>
    </div>
  `;

  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('modal-overlay').addEventListener('click', (e) => { if (e.target.id === 'modal-overlay') closeModal(); });
  mRoot.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      stopCameraScan();
      state.scanTab = btn.dataset.tab;
      renderScanQrModal(mRoot);
    });
  });

  const content = document.getElementById('scan-tab-content');

  if (state.scanTab === 'camera') {
    content.innerHTML = `
      <div class="scanner-box" id="scanner-box">
        <video id="qr-video" class="scanner-video" autoplay playsinline muted></video>
        <div class="scanner-reticle"></div>
        <div class="scanner-beam"></div>
      </div>
      <p style="font-size:12px;color:var(--ink-3);text-align:center;margin-top:12px">
        Apunta la cámara al código QR de Àoliáo或 de la otra persona.
      </p>
    `;
    startCameraScan();
  } else if (state.scanTab === 'upload') {
    content.innerHTML = `
      <div class="dropzone" id="qr-dropzone">
        <div style="color:var(--gold);margin-bottom:8px">${icons.image(30)}</div>
        <strong style="display:block;font-size:13.5px;color:var(--ink);margin-bottom:4px">Selecciona una imagen con código QR</strong>
        <span style="font-size:12px;color:var(--ink-3)">PNG, JPG o captura de pantalla de la tarjeta</span>
        <input type="file" id="qr-image-input" accept="image/*" hidden />
      </div>
    `;
    const fileInput = document.getElementById('qr-image-input');
    document.getElementById('qr-dropzone').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      try {
        const text = await scanImageFile(file);
        await processScannedUri(text);
      } catch (err) {
        toast(err.message || 'No se pudo leer el QR', 'error');
      }
    });
  } else {
    content.innerHTML = `
      <div class="field">
        <label for="paste-uri-input">Código o enlace de invitación</label>
        <textarea id="paste-uri-input" class="textarea mono" rows="4" style="font-size:11.5px" placeholder="aoliao://v1#..."></textarea>
      </div>
      <button class="btn btn-primary btn-block" id="btn-verify-pasted" style="margin-top:12px">
        ${icons.shieldCheck(15)} Verificar firma y continuar
      </button>
    `;
    document.getElementById('btn-verify-pasted').addEventListener('click', async () => {
      const raw = document.getElementById('paste-uri-input').value.trim();
      await processScannedUri(raw);
    });
  }
}

async function startCameraScan() {
  const video = document.getElementById('qr-video');
  const box = document.getElementById('scanner-box');
  if (!video || !box) return;

  if (!navigator.mediaDevices?.getUserMedia) {
    box.innerHTML = `<div class="scanner-placeholder">${icons.camera(28)}<p style="margin-top:8px">Tu navegador no permite acceso a la cámara aquí. Usa <strong>Subir imagen</strong> o <strong>Pegar código</strong>.</p></div>`;
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });
    state.scanStream = stream;
    video.srcObject = stream;
    const scratch = document.createElement('canvas');

    const tick = async () => {
      if (!state.scanStream || state.modal !== 'scan-qr' || state.scanTab !== 'camera') return;
      const decoded = scanVideoFrame(video, scratch);
      if (decoded) {
        stopCameraScan();
        await processScannedUri(decoded);
        return;
      }
      state.scanRaf = requestAnimationFrame(tick);
    };
    state.scanRaf = requestAnimationFrame(tick);
  } catch {
    box.innerHTML = `<div class="scanner-placeholder">${icons.camera(28)}<p style="margin-top:8px">Permiso de cámara denegado o no hay cámara conectada. Puedes usar <strong>Subir imagen</strong> o <strong>Pegar código</strong>.</p></div>`;
  }
}

async function processScannedUri(raw) {
  try {
    const parsed = await parseAndVerifyInvite(raw);
    if (parsed.mailboxId === state.identity.mailboxId) {
      toast('Ese es tu propio código QR', 'error');
      return;
    }
    const existing = state.contacts.find((c) => c.mailboxId === parsed.mailboxId);
    if (existing) {
      closeModal();
      openChat(existing.mailboxId);
      toast(`${existing.displayName} ya está en tus contactos`);
      return;
    }
    const safety = await computeSafetyNumber(state.identity, parsed.ecdhPub, parsed.ecdsaPub);
    state.pendingContact = parsed;
    state.pendingSafety = safety;
    const mRoot = document.getElementById('modal-root');
    if (mRoot) renderScanQrModal(mRoot);
  } catch (err) {
    toast(err.message || 'Código QR inválido', 'error');
  }
}

async function confirmAddPeer() {
  const p = state.pendingContact;
  if (!p) return;

  const contact = {
    mailboxId: p.mailboxId,
    displayName: p.displayName,
    bio: '',
    ecdhPub: p.ecdhPub,
    ecdsaPub: p.ecdsaPub,
    vaultCode: p.vaultCode,
    verified: true, // Added face-to-face via signed QR confirmation
    ttl: 0,
    unread: 0,
    addedAt: Date.now(),
  };

  state.contacts.unshift(contact);
  saveContacts();
  watchAllContacts();

  // Send signed encrypted hello so the other person discovers us automatically
  try {
    const sharedKey = await getSharedKey(contact);
    const hello = await createSignedHello(state.identity, contact.mailboxId, sharedKey);
    transport?.sendEnvelope(hello);
  } catch {
    // Non-fatal; peer can also scan our QR
  }

  closeModal();
  openChat(contact.mailboxId);
  toast(`${contact.displayName} agregado con cifrado E2EE`);
}

function renderSettingsModal(mRoot) {
  mRoot.innerHTML = `
    <div class="modal-overlay" id="modal-overlay">
      <div class="modal" role="dialog" aria-modal="true">
        <div class="modal-header">
          <h3 class="modal-title">Ajustes y bóveda</h3>
          <button class="icon-btn" id="modal-close">${icons.close(18)}</button>
        </div>

        <div class="field" style="margin-bottom:12px">
          <label for="set-name">Nombre visible</label>
          <input id="set-name" class="input" type="text" maxlength="40" value="${esc(state.identity.displayName)}" />
        </div>
        <div class="field" style="margin-bottom:12px">
          <label for="set-bio">Estado breve</label>
          <input id="set-bio" class="input" type="text" maxlength="80" value="${esc(state.identity.bio || '')}" />
        </div>
        <div class="field" style="margin-bottom:14px">
          <label for="set-relay">Servidor Relay Cifrado <span style="color:var(--ink-3)">(opcional, wss://...)</span></label>
          <input id="set-relay" class="input mono" type="url" style="font-size:12px" placeholder="Automático del mismo servidor" value="${esc(state.settings.relayUrl || '')}" />
          <span class="field-hint">Solo enruta sobres cifrados opacos. Déjalo vacío para detección automática o modo local multi-pestaña.</span>
        </div>
        <button class="btn btn-primary btn-block btn-sm" id="btn-save-profile" style="margin-bottom:14px">Guardar perfil y conexión</button>

        <div class="settings-row">
          <div class="settings-row-label">
            <strong>Modo sigiloso</strong>
            <span>Oculta confirmaciones de lectura y «escribiendo…»</span>
          </div>
          <button class="toggle${state.settings.stealthMode ? ' on' : ''}" id="toggle-stealth" aria-label="Modo sigiloso"></button>
        </div>

        <div class="settings-row">
          <div class="settings-row-label">
            <strong>Sonidos sutiles</strong>
            <span>Aviso discreto al enviar o recibir mensajes</span>
          </div>
          <button class="toggle${state.settings.soundEnabled ? ' on' : ''}" id="toggle-sound" aria-label="Sonidos"></button>
        </div>

        <div class="drawer-section" style="margin-top:12px">
          <span class="drawer-label">Compartir Àoliáo或</span>
          <div class="modal-actions-row">
            <button class="btn btn-secondary btn-sm" id="btn-share-app-web">${icons.share(14)} Enlace web</button>
            <button class="btn btn-secondary btn-sm" id="btn-share-app-apk">${icons.smartphone(14)} APK Android</button>
          </div>
          <span class="field-hint">Comparte la app con tus contactos para que intercambien su código QR contigo.</span>
        </div>

        <div class="drawer-section" style="margin-top:12px">
          <span class="drawer-label">Seguridad y respaldo</span>
          <div class="field">
            <label for="set-pin-input">${state.pinRecord ? 'Cambiar o quitar PIN (deja vacío para quitar)' : 'Activar PIN de bloqueo (4–8 dígitos)'}</label>
            <div style="display:flex;gap:8px">
              <input id="set-pin-input" class="input mono" type="password" inputmode="numeric" maxlength="8" placeholder="••••" />
              <button class="btn btn-secondary btn-sm" id="btn-save-pin">Aplicar</button>
            </div>
          </div>

          <div class="modal-actions-row" style="margin-top:4px">
            <button class="btn btn-secondary btn-sm" id="btn-export-backup">${icons.download(14)} Exportar respaldo</button>
            <button class="btn btn-secondary btn-sm" id="btn-import-backup">${icons.upload(14)} Importar</button>
          </div>
          <input type="file" id="import-backup-input" accept=".aoliao,.json" hidden />

          <button class="btn btn-danger btn-block btn-sm" id="btn-open-wipe" style="margin-top:6px">
            ${icons.trash(14)} Destruir bóveda local
          </button>
        </div>
      </div>
    </div>
  `;

  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('modal-overlay').addEventListener('click', (e) => { if (e.target.id === 'modal-overlay') closeModal(); });
  document.getElementById('btn-share-app-web').addEventListener('click', async () => {
    const res = await shareText(
      `Descarga o abre Àoliáo或 (mensajería privada cifrada por código QR): ${PUBLIC_APP_URL}`,
      'Àoliáo或 — Mensajería Privada'
    );
    if (res === 'copied') toast('Enlace web copiado');
  });
  document.getElementById('btn-share-app-apk').addEventListener('click', async () => {
    const res = await shareText(
      `Descarga la app Àoliáo或 para celular Android (APK): ${RELEASES_URL}`,
      'Àoliáo或 APK Android'
    );
    if (res === 'copied') toast('Enlace del APK copiado');
  });

  document.getElementById('btn-save-profile').addEventListener('click', () => {
    const newName = document.getElementById('set-name').value.trim() || state.identity.displayName;
    const newBio = document.getElementById('set-bio').value.trim();
    const newRelay = document.getElementById('set-relay').value.trim();
    state.identity.displayName = newName.slice(0, 40);
    state.identity.bio = newBio.slice(0, 80);
    store.setIdentity(state.identity);

    if (newRelay !== (state.settings.relayUrl || '')) {
      state.settings.relayUrl = newRelay;
      store.setSettings(state.settings);
      transport?.updateRelayUrl(getEffectiveRelayUrl());
    }
    renderWorkspace();
    toast('Perfil y conexión actualizados');
  });

  document.getElementById('toggle-stealth').addEventListener('click', (e) => {
    state.settings.stealthMode = !state.settings.stealthMode;
    store.setSettings(state.settings);
    e.currentTarget.classList.toggle('on', state.settings.stealthMode);
  });

  document.getElementById('toggle-sound').addEventListener('click', (e) => {
    state.settings.soundEnabled = !state.settings.soundEnabled;
    store.setSettings(state.settings);
    e.currentTarget.classList.toggle('on', state.settings.soundEnabled);
  });

  document.getElementById('btn-save-pin').addEventListener('click', async () => {
    const val = document.getElementById('set-pin-input').value.trim();
    if (!val) {
      store.setPin(null);
      state.pinRecord = null;
      toast('PIN de bloqueo desactivado');
      renderWorkspace();
      return;
    }
    if (val.length < 4 || !/^\d+$/.test(val)) {
      return toast('Usa entre 4 y 8 dígitos numéricos', 'error');
    }
    const rec = await hashPin(val);
    store.setPin(rec);
    state.pinRecord = rec;
    toast('PIN de bloqueo actualizado');
    renderWorkspace();
  });

  document.getElementById('btn-export-backup').addEventListener('click', async () => {
    const pass = prompt('Define una contraseña (mín. 4 caracteres) para cifrar tu archivo de respaldo .aoliao:');
    if (!pass) return;
    try {
      const encrypted = await encryptWithPassphrase(store.exportRawVault(), pass);
      downloadJsonFile(encrypted, `respaldo-${state.identity.vaultCode.toLowerCase()}.aoliao`);
      toast('Respaldo cifrado descargado');
    } catch (err) {
      toast(err.message || 'Error al cifrar respaldo', 'error');
    }
  });

  const impInput = document.getElementById('import-backup-input');
  document.getElementById('btn-import-backup').addEventListener('click', () => impInput.click());
  impInput.addEventListener('change', async () => {
    const file = impInput.files?.[0];
    if (!file) return;
    await importEncryptedBackupFile(file);
  });

  document.getElementById('btn-open-wipe').addEventListener('click', () => openModal('confirm-wipe'));
}

async function importEncryptedBackupFile(file) {
  try {
    const raw = JSON.parse(await file.text());
    const pass = prompt('Ingresa la contraseña con la que cifraste este respaldo:');
    if (!pass) return;
    const data = await decryptWithPassphrase(raw, pass);
    store.importRawVault(data);
    state.identity = store.getIdentity();
    state.contacts = store.getContacts();
    state.messagesMap = store.getMessagesMap();
    state.settings = store.getSettings();
    state.sharedKeys.clear();
    state.safetyNumbers.clear();
    state.locked = false;
    closeModal();
    initTransport();
    render();
    toast('Bóveda restaurada correctamente');
  } catch (err) {
    toast(err.message || 'No se pudo restaurar el respaldo', 'error');
  }
}

// ============================================================================
// Service Worker & Boot
// ============================================================================

// Skip service worker registration on localhost or inside bundled Android WebView
if (
  'serviceWorker' in navigator &&
  !window.location.hostname.includes('localhost') &&
  window.location.hostname !== 'appassets.androidplatform.net'
) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

// Native Android hardware back button hook
window.__aoliaoBack = () => {
  if (state.modal) {
    closeModal();
    return true;
  }
  if (state.drawerOpen) {
    toggleDrawer();
    return true;
  }
  if (state.activeContactId && window.innerWidth <= 780) {
    state.activeContactId = null;
    renderWorkspace();
    return true;
  }
  return false;
};

// Native Android deep-link handler (aoliao://v1#...)
window.__aoliaoHandleInvite = async (rawUri) => {
  if (!rawUri) return;
  if (!state.identity) {
    sessionStorage.setItem('aoliao_pending_invite', rawUri);
    toast('Crea tu bóveda primero para agregar este contacto');
    return;
  }
  if (state.locked) {
    sessionStorage.setItem('aoliao_pending_invite', rawUri);
    toast('Desbloquea tu bóveda para ver la invitación');
    return;
  }
  state.modal = 'scan-qr';
  state.scanTab = 'paste';
  await processScannedUri(rawUri);
};

render();
if (state.identity && !state.locked) {
  initTransport();
  const pending = sessionStorage.getItem('aoliao_pending_invite');
  if (pending) {
    sessionStorage.removeItem('aoliao_pending_invite');
    setTimeout(() => window.__aoliaoHandleInvite(pending), 350);
  }
}
