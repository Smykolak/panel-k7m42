/**
 * Wspólna kryptografia i normalizacja — przeglądarka + Node (Web Crypto).
 * Bez haseł, bez treści scen.
 */

const subtle = globalThis.crypto?.subtle;
const getRandomValues = (arr) => globalThis.crypto.getRandomValues(arr);

/** @param {string} s */
export function normalize(s) {
  if (typeof s !== 'string') return '';
  // Usuń niewidzialne znaki z klawiatur mobilnych (NBSP, ZWSP, BOM…)
  let out = s.replace(/[\u200B-\u200D\uFEFF\u00A0]/g, ' ');
  out = out.trim().toLowerCase();
  out = out.replace(/ł/g, 'l').replace(/Ł/g, 'l');
  out = out.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  out = out.replace(/[^a-z0-9]/g, '');
  return out;
}

function b64encode(bytes) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let bin = '';
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin);
}

function b64decode(b64) {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * @param {string} password
 * @param {Uint8Array} salt
 * @param {number} iterations
 */
async function deriveKey(password, salt, iterations) {
  const enc = new TextEncoder();
  const baseKey = await subtle.importKey(
    'raw',
    enc.encode(password),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * @param {string} plaintext
 * @param {string} password - już znormalizowane
 * @param {string} aad - id sceny
 * @param {number} [iterations=250000]
 */
export async function encryptString(plaintext, password, aad, iterations = 250000) {
  const salt = getRandomValues(new Uint8Array(16));
  const iv = getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, iterations);
  const enc = new TextEncoder();
  const ct = await subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: enc.encode(aad)
    },
    key,
    enc.encode(plaintext)
  );
  return {
    v: 1,
    iter: iterations,
    salt: b64encode(salt),
    iv: b64encode(iv),
    ct: b64encode(new Uint8Array(ct))
  };
}

/**
 * @param {{v:number,iter:number,salt:string,iv:string,ct:string}} packet
 * @param {string} password - już znormalizowane
 * @param {string} aad - id sceny
 * @returns {Promise<string>}
 */
export async function decryptString(packet, password, aad) {
  if (!packet || packet.v !== 1) throw new Error('bad packet');
  const salt = b64decode(packet.salt);
  const iv = b64decode(packet.iv);
  const ct = b64decode(packet.ct);
  const key = await deriveKey(password, salt, packet.iter);
  const enc = new TextEncoder();
  const plainBuf = await subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: enc.encode(aad)
    },
    key,
    ct
  );
  return new TextDecoder().decode(plainBuf);
}

/**
 * Próbuje odszyfrować listę paczek tym samym hasłem.
 * @param {object[]} packets
 * @param {string} passwordRaw
 * @param {string} aad
 * @returns {Promise<{ok:true, data:object, key:string}|{ok:false}>}
 */
export async function tryDecryptScene(packets, passwordRaw, aad) {
  const key = normalize(passwordRaw);
  if (!key || !Array.isArray(packets)) return { ok: false };
  for (const packet of packets) {
    try {
      const text = await decryptString(packet, key, aad);
      return { ok: true, data: JSON.parse(text), key };
    } catch {
      /* kolejny alias / złe hasło */
    }
  }
  return { ok: false };
}

export const CRYPTO_DEFAULT_ITER = 250000;
