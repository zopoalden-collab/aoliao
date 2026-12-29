/**
 * Àoliáo或 — Local-First Encrypted Vault Storage (localStorage)
 * All contacts, messages, settings, and keys stay strictly on the user's device.
 */

const KEYS = {
  identity: 'aoliao_identity_v1',
  contacts: 'aoliao_contacts_v1',
  messages: 'aoliao_messages_v1',
  settings: 'aoliao_settings_v1',
  pin: 'aoliao_pin_v1',
};

const DEFAULT_SETTINGS = {
  theme: 'dark', // 'dark' | 'light'
  relayUrl: '', // Empty = auto-detect same-origin /ws when served via Node server
  stealthMode: false, // Hide typing indicator & read receipts
  soundEnabled: true,
  defaultTtl: 0, // Disappearing timer default in seconds (0 = off)
};

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, val) {
  localStorage.setItem(key, JSON.stringify(val));
}

export const store = {
  getIdentity: () => readJson(KEYS.identity, null),
  setIdentity: (id) => writeJson(KEYS.identity, id),

  getContacts: () => readJson(KEYS.contacts, []),
  setContacts: (list) => writeJson(KEYS.contacts, list),

  getMessagesMap: () => readJson(KEYS.messages, {}),
  setMessagesMap: (map) => writeJson(KEYS.messages, map),

  getSettings: () => ({ ...DEFAULT_SETTINGS, ...readJson(KEYS.settings, {}) }),
  setSettings: (s) => writeJson(KEYS.settings, { ...DEFAULT_SETTINGS, ...s }),

  getPin: () => readJson(KEYS.pin, null),
  setPin: (pinRecord) => {
    if (!pinRecord) localStorage.removeItem(KEYS.pin);
    else writeJson(KEYS.pin, pinRecord);
  },

  exportRawVault() {
    return {
      app: 'Àoliáo或',
      version: 1,
      exportedAt: new Date().toISOString(),
      identity: this.getIdentity(),
      contacts: this.getContacts(),
      messages: this.getMessagesMap(),
      settings: this.getSettings(),
    };
  },

  importRawVault(data) {
    if (!data || !data.identity || !data.identity.ecdhPrivJwk || !data.identity.ecdsaPrivJwk) {
      throw new Error('El archivo de respaldo no contiene una identidad válida.');
    }
    this.setIdentity(data.identity);
    if (Array.isArray(data.contacts)) this.setContacts(data.contacts);
    if (data.messages && typeof data.messages === 'object') this.setMessagesMap(data.messages);
    if (data.settings && typeof data.settings === 'object') this.setSettings(data.settings);
  },

  wipeAll() {
    Object.values(KEYS).forEach((k) => localStorage.removeItem(k));
  },
};

export const PUBLIC_APP_URL = 'https://aoliao.onrender.com';
export const PUBLIC_RELAY_WS_URL = 'wss://aoliao.onrender.com/ws';
export const RELEASES_URL = 'https://github.com/zopoalden-collab/aoliao/releases/latest';

export function defaultRelayWsUrl() {
  if (typeof window === 'undefined') return '';
  const host = window.location.hostname;
  // Bundled Android APK (appassets.androidplatform.net) and static hosts use the live Render relay
  if (host === 'appassets.androidplatform.net' || host.endsWith('github.io') || window.location.protocol === 'file:') {
    return PUBLIC_RELAY_WS_URL;
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}
