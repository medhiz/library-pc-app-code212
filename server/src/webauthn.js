'use strict';
/**
 * Zero-dependency WebAuthn / FIDO2 Passkey verifier using Node.js built-in crypto.
 * Supports ES256 (ECDSA P-256, COSE alg -7) and RS256 (RSA PKCS#1 v1.5, COSE alg -257),
 * covering iOS/Android Passkeys, Windows Hello, and YubiKey/FIDO2 security keys.
 */
const crypto = require('crypto');

const b64uToBuf = (s) => Buffer.from(String(s || ''), 'base64url');
const sha256Buf = (b) => crypto.createHash('sha256').update(b).digest();

/** Minimal RFC 8949 CBOR decoder for WebAuthn attestationObject and COSE public keys. */
function decodeCbor(buf, offset = 0) {
  let pos = offset;
  const need = (n) => { if (pos + n > buf.length) throw new Error('truncated CBOR'); };
  function readUint(addl) {
    if (addl < 24) return addl;
    if (addl === 24) { need(1); return buf[pos++]; }
    if (addl === 25) { need(2); const v = buf.readUInt16BE(pos); pos += 2; return v; }
    if (addl === 26) { need(4); const v = buf.readUInt32BE(pos); pos += 4; return v; }
    if (addl === 27) { need(8); const v = Number(buf.readBigUInt64BE(pos)); pos += 8; return v; }
    throw new Error(`unsupported CBOR additional info ${addl}`);
  }
  function next() {
    need(1);
    const b = buf[pos++];
    const major = b >> 5;
    const addl = b & 0x1f;
    if (major === 0) return readUint(addl);
    if (major === 1) return -1 - readUint(addl);
    if (major === 2) {
      const len = readUint(addl);
      need(len);
      const out = Buffer.from(buf.subarray(pos, pos + len));
      pos += len;
      return out;
    }
    if (major === 3) {
      const len = readUint(addl);
      need(len);
      const out = buf.toString('utf8', pos, pos + len);
      pos += len;
      return out;
    }
    if (major === 4) {
      const len = readUint(addl);
      const arr = [];
      for (let i = 0; i < len; i++) arr.push(next());
      return arr;
    }
    if (major === 5) {
      const len = readUint(addl);
      const m = new Map();
      for (let i = 0; i < len; i++) { const k = next(); m.set(k, next()); }
      return m;
    }
    if (major === 6) { readUint(addl); return next(); }
    if (major === 7) {
      if (addl === 20) return false;
      if (addl === 21) return true;
      if (addl === 22) return null;
      if (addl === 23) return undefined;
      if (addl === 25) { need(2); pos += 2; return 0; }
      if (addl === 26) { need(4); const v = buf.readFloatBE(pos); pos += 4; return v; }
      if (addl === 27) { need(8); const v = buf.readDoubleBE(pos); pos += 8; return v; }
    }
    throw new Error(`unsupported CBOR major type ${major}`);
  }
  const value = next();
  return { value, end: pos };
}

/** Convert a COSE public key Map into SPKI PEM + COSE algorithm identifier. */
function coseToPem(cose) {
  if (!(cose instanceof Map)) throw new Error('Invalid COSE key');
  const kty = cose.get(1);
  const alg = cose.get(3);
  if (kty === 2 && alg === -7 && cose.get(-1) === 1) {
    const x = cose.get(-2);
    const y = cose.get(-3);
    if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
      throw new Error('Invalid P-256 key');
    }
    const keyObj = crypto.createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: x.toString('base64url'), y: y.toString('base64url') },
      format: 'jwk',
    });
    return { publicKeyPem: keyObj.export({ type: 'spki', format: 'pem' }), alg: -7 };
  }
  if (kty === 3 && alg === -257) {
    const n = cose.get(-1);
    const e = cose.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e)) throw new Error('Invalid RSA key');
    const keyObj = crypto.createPublicKey({
      key: { kty: 'RSA', n: n.toString('base64url'), e: e.toString('base64url') },
      format: 'jwk',
    });
    return { publicKeyPem: keyObj.export({ type: 'spki', format: 'pem' }), alg: -257 };
  }
  throw new Error(`Unsupported passkey algorithm (kty=${kty}, alg=${alg}). Use a standard ES256 or RS256 passkey.`);
}

function rpFromUrl(publicUrl) {
  const u = new URL(publicUrl);
  return { rpId: u.hostname, origin: u.origin };
}

function makeChallenge() {
  return crypto.randomBytes(32).toString('base64url');
}

function registrationOptions({ publicUrl, email, name, excludeIds = [], challenge = makeChallenge() }) {
  const { rpId } = rpFromUrl(publicUrl);
  return {
    challenge,
    rp: { name: 'Library PC Staff', id: rpId },
    user: {
      id: crypto.createHash('sha256').update(String(email).toLowerCase()).digest().subarray(0, 32).toString('base64url'),
      name: String(email).toLowerCase(),
      displayName: String(name || email),
    },
    pubKeyCredParams: [
      { type: 'public-key', alg: -7 },
      { type: 'public-key', alg: -257 },
    ],
    timeout: 120_000,
    attestation: 'none',
    authenticatorSelection: { userVerification: 'preferred', residentKey: 'preferred' },
    excludeCredentials: excludeIds.map((id) => ({ type: 'public-key', id })),
  };
}

function authenticationOptions({ publicUrl, allowIds = [], challenge = makeChallenge() }) {
  const { rpId } = rpFromUrl(publicUrl);
  return {
    challenge,
    rpId,
    timeout: 120_000,
    userVerification: 'preferred',
    allowCredentials: allowIds.map((id) => ({ type: 'public-key', id })),
  };
}

function verifyClientData(clientDataB64, expectedType, expectedChallenge, expectedOrigin) {
  const raw = b64uToBuf(clientDataB64);
  const cd = JSON.parse(raw.toString('utf8'));
  if (cd.type !== expectedType) throw new Error('Wrong WebAuthn operation type.');
  if (cd.challenge !== expectedChallenge) throw new Error('Passkey challenge mismatch or expired.');
  if (cd.origin !== expectedOrigin) throw new Error(`Origin mismatch (${cd.origin}).`);
  return raw;
}

function verifyRegistration({ response, expectedChallenge, publicUrl }) {
  const { rpId, origin } = rpFromUrl(publicUrl);
  verifyClientData(response.clientDataJSON, 'webauthn.create', expectedChallenge, origin);
  const attBuf = b64uToBuf(response.attestationObject);
  const { value: att } = decodeCbor(attBuf);
  if (!(att instanceof Map)) throw new Error('Invalid attestationObject');
  const authData = att.get('authData');
  if (!Buffer.isBuffer(authData) || authData.length < 55) throw new Error('Invalid authenticator data');
  const rpHash = authData.subarray(0, 32);
  if (!crypto.timingSafeEqual(rpHash, sha256Buf(rpId))) throw new Error('RP ID hash mismatch.');
  const flags = authData[32];
  if ((flags & 0x01) === 0) throw new Error('User presence not confirmed.');
  if ((flags & 0x40) === 0) throw new Error('No attested credential data.');
  const signCount = authData.readUInt32BE(33);
  const credIdLen = authData.readUInt16BE(53);
  if (55 + credIdLen >= authData.length) throw new Error('Truncated credential id.');
  const credentialId = authData.subarray(55, 55 + credIdLen).toString('base64url');
  const { value: cose } = decodeCbor(authData, 55 + credIdLen);
  const { publicKeyPem, alg } = coseToPem(cose);
  return { credentialId, publicKeyPem, alg, signCount };
}

function verifyAssertion({ response, expectedChallenge, publicUrl, storedKey }) {
  const { rpId, origin } = rpFromUrl(publicUrl);
  const clientDataRaw = verifyClientData(response.clientDataJSON, 'webauthn.get', expectedChallenge, origin);
  const authData = b64uToBuf(response.authenticatorData);
  const sig = b64uToBuf(response.signature);
  if (authData.length < 37) throw new Error('Invalid authenticatorData.');
  if (!crypto.timingSafeEqual(authData.subarray(0, 32), sha256Buf(rpId))) throw new Error('RP ID hash mismatch.');
  const flags = authData[32];
  if ((flags & 0x01) === 0) throw new Error('User presence not confirmed.');
  const signCount = authData.readUInt32BE(33);
  const prevCount = Number(storedKey.sign_count || 0);
  if ((prevCount > 0 || signCount > 0) && signCount <= prevCount) {
    throw new Error('Passkey sign counter did not advance (possible cloned key).');
  }
  const signedData = Buffer.concat([authData, sha256Buf(clientDataRaw)]);
  const ok = crypto.verify('sha256', signedData, storedKey.public_key, sig);
  if (!ok) throw new Error('Passkey signature verification failed.');
  return { signCount };
}

module.exports = {
  decodeCbor,
  coseToPem,
  makeChallenge,
  rpFromUrl,
  registrationOptions,
  authenticationOptions,
  verifyRegistration,
  verifyAssertion,
};
