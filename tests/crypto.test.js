import test from 'node:test';
import assert from 'node:assert/strict';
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
} from '../src/crypto/e2ee.js';

test('ECDH + HKDF shared secret and safety number match symmetrically', async () => {
  const alice = await generateIdentity('Alice', 'Hola');
  const bob = await generateIdentity('Bob', 'Privado');

  assert.match(alice.vaultCode, /^ÀO-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.notEqual(alice.mailboxId, bob.mailboxId);

  const keyAB = await deriveSharedKey(alice, bob.ecdhPub, bob.ecdsaPub);
  const keyBA = await deriveSharedKey(bob, alice.ecdhPub, alice.ecdsaPub);

  const safetyAB = await computeSafetyNumber(alice, bob.ecdhPub, bob.ecdsaPub);
  const safetyBA = await computeSafetyNumber(bob, alice.ecdhPub, alice.ecdsaPub);

  assert.equal(safetyAB.formatted, safetyBA.formatted);
  assert.equal(safetyAB.groups.length, 6);

  const env = await encryptEnvelope(keyAB, alice, bob.mailboxId, {
    type: 'message',
    kind: 'text',
    text: 'Secreto privado para Àoliáo或',
  });
  const dec = await decryptEnvelope(keyBA, alice.ecdsaPub, env);
  assert.equal(dec.text, 'Secreto privado para Àoliáo或');

  // Tampered ciphertext must fail verification/decryption
  const tampered = { ...env, ct: env.ct.slice(0, -2) + (env.ct.endsWith('A') ? 'BB' : 'AA') };
  await assert.rejects(() => decryptEnvelope(keyBA, alice.ecdsaPub, tampered));
});

test('QR invite signing verifies valid invites and rejects tampering', async () => {
  const alice = await generateIdentity('Alice');
  const uri = await createInviteUri(alice, 'wss://example.com/ws');
  assert.ok(uri.startsWith('aoliao://v1#'));
  assert.ok(uri.length < 600, `Invite URI too long for crisp QR: ${uri.length}`);

  const parsed = await parseAndVerifyInvite(uri);
  assert.equal(parsed.displayName, 'Alice');
  assert.equal(parsed.mailboxId, alice.mailboxId);
  assert.equal(parsed.vaultCode, alice.vaultCode);
  assert.equal(parsed.relayUrl, 'wss://example.com/ws');

  // Tamper payload name in base64url JSON
  const b64 = uri.slice('aoliao://v1#'.length);
  const obj = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
  obj.n = 'Mallory';
  const badUri = 'aoliao://v1#' + Buffer.from(JSON.stringify(obj)).toString('base64url');
  await assert.rejects(() => parseAndVerifyInvite(badUri), /inválida/i);
});

test('Signed hello handshake lets peer discover sender safely', async () => {
  const alice = await generateIdentity('Alice');
  const bob = await generateIdentity('Bob');
  const keyAB = await deriveSharedKey(alice, bob.ecdhPub, bob.ecdsaPub);
  const hello = await createSignedHello(alice, bob.mailboxId, keyAB);

  assert.equal(hello.helloPub.k, alice.ecdhPub);
  const keyBA = await deriveSharedKey(bob, hello.helloPub.k, hello.helloPub.s);
  const decoded = await decryptEnvelope(keyBA, hello.helloPub.s, hello);
  assert.equal(decoded.type, 'hello');
  assert.equal(decoded.displayName, 'Alice');
});

test('PBKDF2 encrypted vault backup and PIN verification work reliably', async () => {
  const vault = { secret: 'llave-privada-123', count: 4 };
  const bundle = await encryptWithPassphrase(vault, 'claveSegura2026');
  const restored = await decryptWithPassphrase(bundle, 'claveSegura2026');
  assert.deepEqual(restored, vault);
  await assert.rejects(() => decryptWithPassphrase(bundle, 'incorrecta'));

  const pinRec = await hashPin('482910');
  assert.equal(await verifyPin('482910', pinRec), true);
  assert.equal(await verifyPin('000000', pinRec), false);
});
