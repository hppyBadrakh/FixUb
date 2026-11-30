// Web Push encryption and signing (src/server/web-push.ts), checked from the phone's side:
// the test decrypts what the server sends with the browser's key, as RFC 8291 describes,
// and verifies the VAPID token with the public key. No database.
import { describe, expect, it } from "vitest";
import { b64url, encryptPayload, fromB64url, generateVapidKeys, vapidAuthorization } from "@/server/web-push";
import { browserSide, decrypt } from "./helpers/push";

const enc = new TextEncoder();


describe("web push", () => {
  it("encrypts a message only the subscribed browser can read", async () => {
    const browser = await browserSide();
    const message = JSON.stringify({ title: "FixUB", body: "Таны FX-0042 мэдээлэл: шийдвэрлэсэн" });
    const body = await encryptPayload(browser.target, enc.encode(message));

    const out = await decrypt(body, browser);
    expect(out).toEqual({ recordSize: 4096, idLength: 65, delimiter: 2, text: message });

    // Another browser's key can't open it.
    const other = await browserSide();
    await expect(decrypt(body, other)).rejects.toThrow();
  });

  it("uses a new key and salt for every message", async () => {
    const browser = await browserSide();
    const a = await encryptPayload(browser.target, enc.encode("same"));
    const b = await encryptPayload(browser.target, enc.encode("same"));
    expect(b64url(a.slice(0, 86))).not.toBe(b64url(b.slice(0, 86)));
  });

  it("signs a VAPID token the push service can check with the public key", async () => {
    const keys = await generateVapidKeys();
    const now = Date.UTC(2026, 10, 30, 12);
    const header = await vapidAuthorization("https://fcm.googleapis.com/fcm/send/xyz", { ...keys, subject: "https://ubfix.site" }, now);

    const [, token, k] = header.match(/^vapid t=([^,]+), k=(.+)$/)!;
    expect(k).toBe(keys.publicKey);
    const [h, c, s] = token.split(".");
    expect(JSON.parse(new TextDecoder().decode(fromB64url(h)))).toEqual({ typ: "JWT", alg: "ES256" });
    expect(JSON.parse(new TextDecoder().decode(fromB64url(c)))).toEqual({ aud: "https://fcm.googleapis.com", exp: now / 1000 + 12 * 3600, sub: "https://ubfix.site" });

    const pub = await crypto.subtle.importKey("raw", fromB64url(keys.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, fromB64url(s), enc.encode(`${h}.${c}`));
    expect(valid).toBe(true);
  });
});
