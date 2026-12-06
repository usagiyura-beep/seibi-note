/* プッシュ通知 (Web Push) を送る部品。外部のライブラリは使わず、標準の暗号機能 (WebCrypto) だけで作っている。
   - vapidKeys: このアプリの送り主の鍵。最初の1回だけ作って保存先 (kv) に入れる。設定はいらない。
   - sendPush: 1台の端末に通知を1通送る。本文は端末の鍵で暗号化する (RFC 8291 / 8188 の aes128gcm)。 */
const enc = new TextEncoder();
export const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const unb64u = s => Uint8Array.from(atob(String(s).replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const concat = (...parts) => { const out = new Uint8Array(parts.reduce((n, x) => n + x.byteLength, 0)); let i = 0; for (const x of parts) { out.set(x, i); i += x.byteLength; } return out; };

export async function vapidKeys(room) {
  if (room._vapid) return room._vapid;
  let saved = room.kv("vapid");
  if (!saved) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    saved = room.kv("vapid", JSON.stringify({ jwk: await crypto.subtle.exportKey("jwk", kp.privateKey), pub: b64u(await crypto.subtle.exportKey("raw", kp.publicKey)) }));
  }
  const { jwk, pub } = JSON.parse(saved);
  return room._vapid = { key: await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]), pub };
}

/* 本文の暗号化。uaPub と auth は端末が通知の登録時にくれる鍵。test は確認用 (決まった鍵と salt で結果を比べる) */
export async function encrypt(plain, uaPub, auth, test) {
  const as = test?.keys || await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, as.privateKey, 256));
  const hkdf = async (salt, ikm, info, len) => new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), len * 8));
  const ikm = await hkdf(auth, shared, concat(enc.encode("WebPush: info\0"), uaPub, asPub), 32);
  const salt = test?.salt || crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(plain, new Uint8Array([2]))));
  const head = new Uint8Array(21 + asPub.length);
  head.set(salt, 0); new DataView(head.buffer).setUint32(16, 4096); head[20] = asPub.length; head.set(asPub, 21);
  return concat(head, ct);
}

export async function sendPush(vapid, s, msg, origin) {
  const head = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(enc.encode(JSON.stringify({ aud: new URL(s.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: origin })));
  const sig = b64u(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, vapid.key, enc.encode(head + "." + claims)));
  const body = await encrypt(enc.encode(JSON.stringify(msg)), unb64u(s.p256dh), unb64u(s.auth));
  const r = await fetch(s.endpoint, { method: "POST", headers: { authorization: "vapid t=" + head + "." + claims + "." + sig + ", k=" + vapid.pub, "content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: "3600", urgency: "high" }, body });
  return r.status;
}
