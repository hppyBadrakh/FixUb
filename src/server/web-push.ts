// Sending one Web Push message, with nothing but WebCrypto (Cloudflare Workers has no Node
// crypto for the usual `web-push` package). Two standards:
//
//   RFC 8292 (VAPID): a signed token tells the push service which server sends, so only FixUB
//     can send to a FixUB subscription.
//   RFC 8291 (aes128gcm): the message is encrypted for the phone's key. The push service
//     (Google, Apple, Mozilla) only carries it and can't read it.
//
// Keys: `npm run push:keys` prints a new pair (VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY).

export interface PushTarget {
  endpoint: string;
  /** The browser's public key (base64url, 65 bytes uncompressed P-256). */
  p256dh: string;
  /** The browser's 16-byte auth secret (base64url). */
  auth: string;
}

export interface Vapid {
  publicKey: string;
  privateKey: string;
  /** Who runs the server: "mailto:…" or an https URL. Push services contact it about problems. */
  subject: string;
}

const enc = new TextEncoder();

export function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function hmac(key: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}

/** HKDF with a single output block (all RFC 8291 needs: at most 32 bytes). */
async function hkdf(salt: Uint8Array<ArrayBuffer>, ikm: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>, length: number) {
  const prk = await hmac(salt, ikm);
  return (await hmac(prk, concat(info, new Uint8Array([1])))).slice(0, length);
}

/** The VAPID signing key, from the raw public key (65 bytes) and private scalar (32 bytes). */
async function signingKey(vapid: Vapid): Promise<CryptoKey> {
  const pub = fromB64url(vapid.publicKey);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error("VAPID_PUBLIC_KEY is not an uncompressed P-256 key");
  const jwk: JsonWebKey = { kty: "EC", crv: "P-256", x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33)), d: vapid.privateKey, ext: true };
  return crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
}

/** `Authorization: vapid t=…, k=…` for one push service (the token is bound to its origin). */
export async function vapidAuthorization(endpoint: string, vapid: Vapid, now = Date.now()): Promise<string> {
  const header = b64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: vapid.subject })));
  const unsigned = `${header}.${claims}`;
  // WebCrypto's ECDSA signature is already r‖s, the form a JWT wants.
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, await signingKey(vapid), enc.encode(unsigned)));
  return `vapid t=${unsigned}.${b64url(sig)}, k=${vapid.publicKey}`;
}

/** The encrypted body (RFC 8291 / RFC 8188, one record) for one subscription. */
export async function encryptPayload(target: PushTarget, payload: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const uaPublic = fromB64url(target.p256dh);
  const authSecret = fromB64url(target.auth);
  // A new key pair for every message: the server's half of the shared secret.
  const local = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", local.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, local.privateKey, 256));

  const ikm = await hkdf(authSecret, shared, concat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);

  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  // 0x02: "this is the last record", no padding.
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(payload, new Uint8Array([2]))));
  const recordSize = new Uint8Array([0, 0, 0x10, 0]); // 4096
  return concat(salt, recordSize, new Uint8Array([asPublic.length]), asPublic, sealed);
}

export interface PushOptions {
  /** Seconds the push service keeps the message for a phone that is off. */
  ttl?: number;
  urgency?: "very-low" | "low" | "normal" | "high";
}

/**
 * Sends one message. Returns the push service's status: 201 is delivered (or queued), and
 * 404 or 410 mean the subscription is gone for good, so the caller should forget it.
 */
export async function sendWebPush(target: PushTarget, payload: string, vapid: Vapid, options: PushOptions = {}): Promise<number> {
  const body = await encryptPayload(target, enc.encode(payload));
  const res = await fetch(target.endpoint, {
    method: "POST",
    headers: {
      Authorization: await vapidAuthorization(target.endpoint, vapid),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: String(options.ttl ?? 24 * 3600),
      Urgency: options.urgency ?? "normal",
    },
    body,
  });
  // The body is not needed; read it so the connection is released.
  await res.arrayBuffer().catch(() => undefined);
  return res.status;
}

/** A new VAPID key pair (`npm run push:keys`). */
export async function generateVapidKeys(): Promise<{ publicKey: string; privateKey: string }> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { publicKey: b64url(publicKey), privateKey: jwk.d! };
}
