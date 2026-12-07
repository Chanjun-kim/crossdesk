const DNS_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const PUBLIC_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/i;

export const DEFAULT_CALLBACK_HOST_ALLOWLIST = ["connectors.api.openai.com"];

export function base64ToBytes(b64: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    throw new Error("Invalid base64");
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function randomHex(byteLen: number): string {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

export function randomTokenUrlSafe(byteLen: number): string {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return bytesToBase64(buf).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return bytesToHex(new Uint8Array(digest));
}

export async function hmacSha256Hex(secret: string, domain: string, text: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(`crossdesk:${domain}:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(text));
  return bytesToHex(new Uint8Array(mac));
}

export async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (x: ArrayBufferView | ArrayBuffer, y: ArrayBufferView | ArrayBuffer) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(da, db);
  }
  const ab = new Uint8Array(da);
  const bb = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

export function parseCallbackHostAllowlist(raw?: string): string[] {
  if (raw === undefined) return DEFAULT_CALLBACK_HOST_ALLOWLIST;
  const parsed = raw
    .split(",")
    .map((h) => h.trim().toLowerCase().replace(/\.$/, ""))
    .filter(Boolean);
  return parsed.length > 0 ? parsed : DEFAULT_CALLBACK_HOST_ALLOWLIST;
}

export function decodeWebhookSecret(secretText: unknown): { b64: string; bytes: Uint8Array } {
  if (typeof secretText !== "string" || !secretText.startsWith("whsec_")) {
    throw new Error("Invalid webhook signing secret");
  }
  const b64 = secretText.slice(6);
  const bytes = base64ToBytes(b64);
  if (bytes.length < 24 || bytes.length > 64) {
    throw new Error("Invalid webhook signing secret");
  }
  return { b64, bytes };
}

export function canonicalizeCallbackUrl(rawUrl: unknown, allowlist: string[] = DEFAULT_CALLBACK_HOST_ALLOWLIST): string {
  if (typeof rawUrl !== "string" || !rawUrl || /[\x00-\x1f\x7f\s\\]/.test(rawUrl)) {
    throw new Error("Invalid callback URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid callback URL");
  }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    (parsed.port !== "" && parsed.port !== "443") ||
    parsed.hash !== ""
  ) {
    throw new Error("Invalid callback URL");
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const labels = host.split(".");
  const tld = labels[labels.length - 1] || "";
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".arpa") ||
    host.includes(":") ||
    !DNS_HOST_RE.test(host) ||
    !PUBLIC_TLD_RE.test(tld)
  ) {
    throw new Error("Callback address is not public");
  }
  if (!allowlist.includes(host)) {
    throw new Error("Callback host is not in CALLBACK_HOST_ALLOWLIST");
  }
  // Canonical form: lowercase host, default :443 stripped.
  parsed.hostname = host;
  parsed.port = "";
  return parsed.toString();
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      const take = Math.min(value.byteLength, maxBytes - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore cancel errors
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export interface PreparedWebhook {
  url: string;
  init: RequestInit;
}

export async function prepareSignedWebhook(
  url: string,
  secretBytes: Uint8Array,
  subscriptionId: string,
  webhookId: string,
  payload: Record<string, unknown>,
  options: { timeoutMs?: number; allowlist?: string[] } = {},
): Promise<PreparedWebhook> {
  const timeoutMs = Math.max(50, options.timeoutMs ?? 8000);
  const canonicalUrl = canonicalizeCallbackUrl(url, options.allowlist ?? DEFAULT_CALLBACK_HOST_ALLOWLIST);
  const bodyText = JSON.stringify(payload);
  const signedAt = String(Math.floor(Date.now() / 1000));
  const signedInput = `${webhookId}.${signedAt}.${bodyText}`;
  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signedInput));
  const signature = bytesToBase64(new Uint8Array(sigBuf));

  return {
    url: canonicalUrl,
    init: {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "content-type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": signedAt,
        "webhook-signature": `v1,${signature}`,
        "x-mcp-subscription-id": subscriptionId,
      },
      body: bodyText,
    },
  };
}

export async function finalizeWebhookResponse(
  response: Response,
  readBody = false,
): Promise<{ status: number; body: string }> {
  if (!readBody) {
    try {
      await response.body?.cancel();
    } catch {
      // ignore cancel errors
    }
    return { status: response.status, body: "" };
  }
  const text = await readBoundedText(response, 8192);
  return { status: response.status, body: text };
}

export async function sendWebhook(
  url: string,
  secretBytes: Uint8Array,
  subscriptionId: string,
  webhookId: string,
  payload: Record<string, unknown>,
  options: { timeoutMs?: number; readBody?: boolean; allowlist?: string[] } = {},
): Promise<{ status: number; body: string }> {
  const prepared = await prepareSignedWebhook(url, secretBytes, subscriptionId, webhookId, payload, options);
  const response = await fetch(prepared.url, prepared.init);
  return await finalizeWebhookResponse(response, options.readBody ?? false);
}
