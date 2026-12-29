/**
 * Àoliáo或 — Real End-to-End Encryption Module (Web Crypto API)
 *
 * Algorithms:
 *  - Key agreement: ECDH P-256 + HKDF-SHA-256 -> AES-256-GCM
 *  - Authenticity & QR signatures: ECDSA P-256 with SHA-256
 *  - At-rest & backup encryption: PBKDF2-SHA-256 (120,000 iters) -> AES-256-GCM
 */

const subtle = () => {
  const c = globalThis.crypto;
  if (!c || !c.subtle) {
    throw new Error('Web Crypto API no está disponible (usa HTTPS o localhost).');
  }
  return c.subtle;
};

const enc = new TextEncoder();
const dec = new TextDecoder();

export function toBase64Url(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(str) {
  if (typeof str !== 'string') throw new Error('Base64URL inválido');
  let base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4) base64 += '=';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function randomId(byteLength = 12) {
  const buf = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

async function sha256(bytes) {
  const buf = await subtle().digest('SHA-256', bytes);
  return new Uint8Array(buf);
}

function concatBytes(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

function compareBytes(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

export async function deriveMailboxId(ecdhPubB64, ecdsaPubB64) {
  const digest = await sha256(concatBytes(fromBase64Url(ecdhPubB64), fromBase64Url(ecdsaPubB64)));
  return toBase64Url(digest.slice(0, 24));
}

export async function deriveVaultCode(ecdhPubB64, ecdsaPubB64) {
  const digest = await sha256(
    concatBytes(enc.encode('aoliao-vault-code-v1:'), fromBase64Url(ecdhPubB64), fromBase64Url(ecdsaPubB64))
  );
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let chars = '';
  for (let i = 0; i < 8; i++) {
    chars += alphabet[digest[i] % alphabet.length];
  }
  return `ÀO-${chars.slice(0, 4)}-${chars.slice(4, 8)}`;
}

/**
 * Generates a fresh cryptographic identity for the local user.
 */
export async function generateIdentity(displayName, bio = '') {
  const cleanName = String(displayName || '').trim().slice(0, 40) || 'Anónimo';
  const cleanBio = String(bio || '').trim().slice(0, 90);

  const ecdhPair = await subtle().generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );

  const ecdsaPair = await subtle().generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );

  const ecdhPubRaw = new Uint8Array(await subtle().exportKey('raw', ecdhPair.publicKey));
  const ecdsaPubRaw = new Uint8Array(await subtle().exportKey('raw', ecdsaPair.publicKey));
  const ecdhPrivJwk = await subtle().exportKey('jwk', ecdhPair.privateKey);
  const ecdsaPrivJwk = await subtle().exportKey('jwk', ecdsaPair.privateKey);

  const ecdhPub = toBase64Url(ecdhPubRaw);
  const ecdsaPub = toBase64Url(ecdsaPubRaw);
  const mailboxId = await deriveMailboxId(ecdhPub, ecdsaPub);
  const vaultCode = await deriveVaultCode(ecdhPub, ecdsaPub);

  return {
    version: 1,
    displayName: cleanName,
    bio: cleanBio,
    createdAt: Date.now(),
    ecdhPub,
    ecdsaPub,
    ecdhPrivJwk,
    ecdsaPrivJwk,
    mailboxId,
    vaultCode,
  };
}

export async function importEcdhPrivateKey(jwk) {
  return subtle().importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
}

export async function importEcdhPublicKey(b64) {
  return subtle().importKey('raw', fromBase64Url(b64), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
}

export async function importEcdsaPrivateKey(jwk) {
  return subtle().importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
}

export async function importEcdsaPublicKey(b64) {
  return subtle().importKey('raw', fromBase64Url(b64), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
}

/**
 * Derives a deterministic AES-256-GCM shared key between two identities.
 */
export async function deriveSharedKey(myIdentity, peerEcdhPubB64, peerEcdsaPubB64) {
  const myPriv = await importEcdhPrivateKey(myIdentity.ecdhPrivJwk);
  const peerPub = await importEcdhPublicKey(peerEcdhPubB64);

  const rawBits = await subtle().deriveBits(
    { name: 'ECDH', public: peerPub },
    myPriv,
    256
  );

  // Symmetric salt ordered canonically so both sides derive the exact same key
  const mine = concatBytes(fromBase64Url(myIdentity.ecdhPub), fromBase64Url(myIdentity.ecdsaPub));
  const theirs = concatBytes(fromBase64Url(peerEcdhPubB64), fromBase64Url(peerEcdsaPubB64));
  const pairBytes = compareBytes(mine, theirs) <= 0 ? concatBytes(mine, theirs) : concatBytes(theirs, mine);
  const salt = await sha256(pairBytes);

  const hkdfBase = await subtle().importKey('raw', rawBits, 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt,
      info: enc.encode('aoliao-e2ee-v1-channel'),
    },
    hkdfBase,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Computes a 30-digit Signal-style safety number (6 groups of 5 digits)
 * plus a deterministic hex hue seed for visual verification.
 */
export async function computeSafetyNumber(myIdentity, peerEcdhPubB64, peerEcdsaPubB64) {
  const mine = concatBytes(fromBase64Url(myIdentity.ecdhPub), fromBase64Url(myIdentity.ecdsaPub));
  const theirs = concatBytes(fromBase64Url(peerEcdhPubB64), fromBase64Url(peerEcdsaPubB64));
  const ordered = compareBytes(mine, theirs) <= 0 ? concatBytes(mine, theirs) : concatBytes(theirs, mine);
  const digest = await sha256(concatBytes(enc.encode('aoliao-safety-v1:'), ordered));

  const groups = [];
  for (let i = 0; i < 6; i++) {
    const view = new DataView(digest.buffer, digest.byteOffset + i * 4, 4);
    const num = view.getUint32(0, false) % 100000;
    groups.push(String(num).padStart(5, '0'));
  }

  return {
    formatted: groups.join(' '),
    groups,
    short: `${groups[0]} · ${groups[5]}`,
    fingerprintHex: Array.from(digest.slice(0, 12))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(''),
  };
}

/**
 * Creates a signed compact invitation URI for QR encoding.
 */
export async function createInviteUri(identity, relayUrl = '') {
  const cleanRelay = String(relayUrl || '').trim();
  const payload = {
    v: 1,
    n: identity.displayName.slice(0, 40),
    k: identity.ecdhPub,
    s: identity.ecdsaPub,
    t: Math.floor(Date.now() / 1000),
  };
  if (cleanRelay) payload.r = cleanRelay;

  const canonical = `aoliao:v1:${payload.n}:${payload.k}:${payload.s}:${payload.t}:${payload.r || ''}`;
  const signKey = await importEcdsaPrivateKey(identity.ecdsaPrivJwk);
  const sig = await subtle().sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    signKey,
    enc.encode(canonical)
  );
  payload.g = toBase64Url(sig);

  return `aoliao://v1#${toBase64Url(enc.encode(JSON.stringify(payload)))}`;
}

/**
 * Parses and cryptographically verifies an Àoliáo或 QR invitation URI.
 */
export async function parseAndVerifyInvite(rawText) {
  if (typeof rawText !== 'string') {
    throw new Error('Código QR vacío o ilegible.');
  }
  const trimmed = rawText.trim();
  let encoded = '';

  if (trimmed.startsWith('aoliao://v1#')) {
    encoded = trimmed.slice('aoliao://v1#'.length);
  } else if (trimmed.includes('#aoliao=')) {
    encoded = trimmed.split('#aoliao=')[1].split('&')[0];
  } else {
    throw new Error('Este código QR no pertenece a Àoliáo或.');
  }

  let payload;
  try {
    payload = JSON.parse(dec.decode(fromBase64Url(encoded)));
  } catch {
    throw new Error('No se pudo leer la información del código QR.');
  }

  if (!payload || payload.v !== 1 || !payload.n || !payload.k || !payload.s || !payload.g || !payload.t) {
    throw new Error('El código de invitación está incompleto o corrupto.');
  }

  const canonical = `aoliao:v1:${payload.n}:${payload.k}:${payload.s}:${payload.t}:${payload.r || ''}`;
  const verifyKey = await importEcdsaPublicKey(payload.s);
  const isValid = await subtle().verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    verifyKey,
    fromBase64Url(payload.g),
    enc.encode(canonical)
  );

  if (!isValid) {
    throw new Error('Firma criptográfica inválida. No se agregó el contacto por seguridad.');
  }

  const mailboxId = await deriveMailboxId(payload.k, payload.s);
  const vaultCode = await deriveVaultCode(payload.k, payload.s);

  return {
    displayName: String(payload.n).trim().slice(0, 40) || 'Contacto',
    ecdhPub: payload.k,
    ecdsaPub: payload.s,
    relayUrl: payload.r ? String(payload.r).trim() : '',
    issuedAt: Number(payload.t) * 1000,
    mailboxId,
    vaultCode,
  };
}

/**
 * Encrypts and signs a wire envelope destined for a paired contact.
 * The relay server sees ONLY opaque ciphertext and mailbox IDs.
 */
export async function encryptEnvelope(sharedKey, myIdentity, toMailboxId, payloadObj, id = randomId(12)) {
  const ts = Date.now();
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);

  const aad = enc.encode(`${myIdentity.mailboxId}:${toMailboxId}:${id}`);
  const plaintext = enc.encode(JSON.stringify(payloadObj));

  const ciphertext = new Uint8Array(
    await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: aad }, sharedKey, plaintext)
  );

  const ivB64 = toBase64Url(iv);
  const ctB64 = toBase64Url(ciphertext);
  const signTarget = `${id}|${myIdentity.mailboxId}|${toMailboxId}|${ts}|${ivB64}|${ctB64}`;
  const signKey = await importEcdsaPrivateKey(myIdentity.ecdsaPrivJwk);
  const sig = new Uint8Array(
    await subtle().sign({ name: 'ECDSA', hash: 'SHA-256' }, signKey, enc.encode(signTarget))
  );

  return {
    v: 1,
    id,
    from: myIdentity.mailboxId,
    to: toMailboxId,
    ts,
    iv: ivB64,
    ct: ctB64,
    sig: toBase64Url(sig),
  };
}

/**
 * Verifies sender signature and decrypts an incoming wire envelope.
 */
export async function decryptEnvelope(sharedKey, peerEcdsaPubB64, envelope) {
  if (!envelope || envelope.v !== 1 || !envelope.id || !envelope.iv || !envelope.ct || !envelope.sig) {
    throw new Error('Sobre cifrado inválido.');
  }

  const signTarget = `${envelope.id}|${envelope.from}|${envelope.to}|${envelope.ts}|${envelope.iv}|${envelope.ct}`;
  const verifyKey = await importEcdsaPublicKey(peerEcdsaPubB64);
  const valid = await subtle().verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    verifyKey,
    fromBase64Url(envelope.sig),
    enc.encode(signTarget)
  );

  if (!valid) {
    throw new Error('Firma del mensaje inválida — posible manipulación detectada.');
  }

  const aad = enc.encode(`${envelope.from}:${envelope.to}:${envelope.id}`);
  const plaintext = await subtle().decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(envelope.iv), additionalData: aad },
    sharedKey,
    fromBase64Url(envelope.ct)
  );

  return JSON.parse(dec.decode(plaintext));
}

/**
 * Creates a signed pairing hello packet so when Alice scans Bob's QR,
 * Bob can verify Alice's identity keys even if he hasn't scanned Alice back yet.
 */
export async function createSignedHello(myIdentity, toMailboxId, sharedKey) {
  const inner = {
    type: 'hello',
    displayName: myIdentity.displayName,
    bio: myIdentity.bio || '',
    ecdhPub: myIdentity.ecdhPub,
    ecdsaPub: myIdentity.ecdsaPub,
    vaultCode: myIdentity.vaultCode,
  };
  const envelope = await encryptEnvelope(sharedKey, myIdentity, toMailboxId, inner);
  // Attach sender's public keys for first-time pairing discovery only
  envelope.helloPub = {
    k: myIdentity.ecdhPub,
    s: myIdentity.ecdsaPub,
  };
  return envelope;
}

/**
 * Password/PIN-based encryption using PBKDF2-SHA-256 + AES-256-GCM
 * for securing the local vault at rest and exporting encrypted backups.
 */
export async function encryptWithPassphrase(dataObj, passphrase) {
  if (!passphrase || String(passphrase).length < 4) {
    throw new Error('El PIN o contraseña debe tener al menos 4 caracteres.');
  }
  const salt = new Uint8Array(16);
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(salt);
  globalThis.crypto.getRandomValues(iv);

  const keyMaterial = await subtle().importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  const aesKey = await subtle().deriveKey(
    { name: 'PBKDF2', salt, iterations: 120000, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );

  const ct = new Uint8Array(
    await subtle().encrypt({ name: 'AES-GCM', iv }, aesKey, enc.encode(JSON.stringify(dataObj)))
  );

  return {
    v: 1,
    alg: 'PBKDF2-SHA256-AES256GCM',
    iter: 120000,
    salt: toBase64Url(salt),
    iv: toBase64Url(iv),
    ct: toBase64Url(ct),
  };
}

export async function decryptWithPassphrase(bundle, passphrase) {
  if (!bundle || !bundle.salt || !bundle.iv || !bundle.ct) {
    throw new Error('Respaldo cifrado inválido.');
  }
  const salt = fromBase64Url(bundle.salt);
  const iv = fromBase64Url(bundle.iv);
  const ct = fromBase64Url(bundle.ct);
  const iter = Number(bundle.iter) || 120000;

  const keyMaterial = await subtle().importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  const aesKey = await subtle().deriveKey(
    { name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );

  try {
    const pt = await subtle().decrypt({ name: 'AES-GCM', iv }, aesKey, ct);
    return JSON.parse(dec.decode(pt));
  } catch {
    throw new Error('PIN o contraseña incorrectos.');
  }
}

export async function hashPin(pin, saltB64 = null) {
  const salt = saltB64 ? fromBase64Url(saltB64) : (() => {
    const b = new Uint8Array(16);
    globalThis.crypto.getRandomValues(b);
    return b;
  })();
  const keyMaterial = await subtle().importKey('raw', enc.encode(String(pin)), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle().deriveBits(
    { name: 'PBKDF2', salt, iterations: 120000, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  return {
    salt: toBase64Url(salt),
    hash: toBase64Url(new Uint8Array(bits)),
  };
}

export async function verifyPin(pin, pinRecord) {
  if (!pinRecord || !pinRecord.salt || !pinRecord.hash) return false;
  const derived = await hashPin(pin, pinRecord.salt);
  // Constant-time compare
  if (derived.hash.length !== pinRecord.hash.length) return false;
  let diff = 0;
  for (let i = 0; i < derived.hash.length; i++) {
    diff |= derived.hash.charCodeAt(i) ^ pinRecord.hash.charCodeAt(i);
  }
  return diff === 0;
}
