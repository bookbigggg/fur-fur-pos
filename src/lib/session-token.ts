import { UserSession } from "@/types/database";

/**
 * Session Token แบบมีลายเซ็น (HMAC-SHA256) สำหรับ POS Session Cookie
 * รูปแบบ: base64url(JSON payload).base64url(signature)
 * - ป้องกันการแก้ไข cookie เองเพื่อปลอมสิทธิ์ (เช่น เปลี่ยน role เป็น owner)
 * - ใช้ Web Crypto จึงทำงานได้ทั้งใน Middleware และ Server Actions
 * - Secret: POS_SESSION_SECRET (ถ้ามี) หรือ SUPABASE_SERVICE_ROLE_KEY (ค่าลับฝั่งเซิร์ฟเวอร์ที่มีอยู่แล้ว)
 */

export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7; // 7 วัน

interface SessionPayload extends UserSession {
  exp: number; // Unix seconds
}

function getSecret(): string | null {
  return process.env.POS_SESSION_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || null;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str: string): Uint8Array {
  const base64 = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function getKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

export async function signSessionToken(session: UserSession): Promise<string> {
  const secret = getSecret();
  if (!secret) {
    throw new Error("ยังไม่ได้ตั้งค่า POS_SESSION_SECRET หรือ SUPABASE_SERVICE_ROLE_KEY บนเซิร์ฟเวอร์");
  }
  const payload: SessionPayload = {
    id: session.id,
    email: session.email,
    name: session.name,
    role: session.role,
    exp: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SECONDS,
  };
  const body = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await getKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return `${body}.${toBase64Url(sig)}`;
}

export async function verifySessionToken(token: string | undefined | null): Promise<UserSession | null> {
  if (!token) return null;
  const secret = getSecret();
  if (!secret) return null;

  const [body, sig] = token.split(".");
  if (!body || !sig) return null;

  try {
    const key = await getKey(secret);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      fromBase64Url(sig) as BufferSource,
      new TextEncoder().encode(body)
    );
    if (!valid) return null;

    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(body))) as SessionPayload;
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    if (!payload.id || !payload.email) return null;
    if (payload.role !== "owner" && payload.role !== "manager" && payload.role !== "staff") return null;

    return { id: payload.id, email: payload.email, name: payload.name, role: payload.role };
  } catch {
    return null;
  }
}
