// Sealed session cookies: AES-GCM with a 32-byte key from the SESSION_KEY secret.
// The cookie holds the founder's GitHub token, so it must be unreadable and tamper-proof.
const enc = new TextEncoder();
const dec = new TextDecoder();

const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => {
  const t = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
};

export async function keyFromBase64(b64) {
  const raw = Uint8Array.from(atob(String(b64 || '')), c => c.charCodeAt(0));
  if (raw.length !== 32) throw new Error('SESSION_KEY must be 32 random bytes, base64-encoded');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function seal(key, data) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(data))));
  return b64u(iv) + '.' + b64u(ct);
}

export async function open(key, box) {
  try {
    const [ivs, cts] = String(box || '').split('.');
    if (!ivs || !cts) return null;
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(ivs) }, key, unb64u(cts));
    const data = JSON.parse(dec.decode(pt));
    if (!data || typeof data.exp !== 'number' || data.exp <= Date.now()) return null;
    return data;
  } catch {
    return null;
  }
}
