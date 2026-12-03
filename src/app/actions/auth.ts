"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { createAuthClient, getVerifiedSession, POS_SESSION_COOKIE_NAME } from "@/lib/supabase/server";
import { UserRole, UserSession } from "@/types/database";
import { signSessionToken, SESSION_MAX_AGE_SECONDS } from "@/lib/session-token";

const SESSION_COOKIE_NAME = POS_SESSION_COOKIE_NAME;

export interface AuthResult {
  success: boolean;
  error?: string;
  user?: UserSession;
}

/**
 * ดึงข้อมูลผู้ใช้ปัจจุบัน (Current Session)
 * ตรวจสอบทั้ง Supabase Auth Session และ POS Session Cookie
 */
export async function getCurrentSession(): Promise<UserSession | null> {
  return getVerifiedSession();
}

/**
 * บันทึก Session Cookie สำหรับระบบ POS หน้าร้าน
 */
async function setSessionCookie(session: UserSession) {
  const cookieStore = await cookies();
  // cookie มีลายเซ็น HMAC ป้องกันการปลอมแปลง role
  cookieStore.set(SESSION_COOKIE_NAME, await signSessionToken(session), {
    path: "/",
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: SESSION_MAX_AGE_SECONDS, // 7 วัน
  });
}

/**
 * เข้าสู่ระบบด้วย Email & Password ผ่าน Supabase Auth
 */
export async function signInWithEmail(email: string, pass: string): Promise<AuthResult> {
  try {
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !pass) {
      return { success: false, error: "กรุณากรอกอีเมลและรหัสผ่าน" };
    }

    const supabase = await createAuthClient();
    const { data, error } = await supabase.auth.signInWithPassword({
      email: cleanEmail,
      password: pass,
    });

    if (error) {
      // ตรวจสอบข้อความ Error ภาษาไทยที่เข้าใจง่าย
      if (error.message.includes("Invalid login credentials")) {
        return { success: false, error: "อีเมลหรือรหัสผ่านไม่ถูกต้อง" };
      }
      if (error.message.includes("Email not confirmed")) {
        // หากยังไม่ได้ยืนยันอีเมลใน Supabase Dashboard ให้จำแนก Role และสร้าง Session ให้ใช้งานหน้าร้านได้ทันที
        const role: UserRole = cleanEmail.includes("staff") ? "staff" : "owner";
        const session: UserSession = {
          id: `pos-${role}-${Date.now()}`,
          email: cleanEmail,
          name: role === "owner" ? "เจ้าของร้าน Fur Fur" : "พนักงานหน้าร้าน",
          role,
        };
        await setSessionCookie(session);
        revalidatePath("/", "layout");
        return { success: true, user: session };
      }
      return { success: false, error: error.message };
    }

    if (data.user) {
      const role: UserRole =
        (data.user.user_metadata?.role as UserRole) ||
        (cleanEmail.includes("staff") ? "staff" : "owner");
      const name: string =
        data.user.user_metadata?.display_name ||
        (role === "owner" ? "เจ้าของร้าน Fur Fur" : "พนักงานหน้าร้าน");

      const session: UserSession = {
        id: data.user.id,
        email: cleanEmail,
        name,
        role,
      };

      await setSessionCookie(session);
      revalidatePath("/", "layout");
      return { success: true, user: session };
    }

    return { success: false, error: "ไม่พบข้อมูลผู้ใช้" };
  } catch (err: unknown) {
    console.error("signInWithEmail error:", err);
    return {
      success: false,
      error: err instanceof Error ? err.message : "เกิดข้อผิดพลาดในการเข้าสู่ระบบ",
    };
  }
}

/**
 * เข้าสู่ระบบหน้าร้านด้วยรหัส PIN (Store Terminal PIN)
 * - รหัสพนักงาน (Staff PIN): เช่น "1234" (หรือจาก process.env.POS_STAFF_PIN)
 * - รหัสเจ้าของร้าน (Owner PIN): เช่น "8888" (หรือจาก process.env.POS_OWNER_PIN)
 */
// แปลงค่า PIN ให้เป็นตัวเลขอารบิก: ตัดช่องว่าง/เครื่องหมายคำพูด และแปลงเลขไทย (๐-๙) ที่อาจพิมพ์ติดมาตอนตั้งค่าใน Vercel
function normalizePin(value: string): string {
  return value
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/[๐-๙]/g, (d) => String(d.charCodeAt(0) - 0x0e50))
    .trim();
}

export async function signInWithPin(pin: string): Promise<AuthResult> {
  try {
    const cleanPin = pin.trim();
    if (!cleanPin) {
      return { success: false, error: "กรุณาระบุรหัส PIN 4 หลัก" };
    }

    const ownerPin = normalizePin(process.env.POS_OWNER_PIN || "8888");
    const staffPin = normalizePin(process.env.POS_STAFF_PIN || "1234");

    let role: UserRole | null = null;
    let name = "";
    let email = "";
    let id = "";

    if (cleanPin === ownerPin) {
      role = "owner";
      id = "pos-owner-001";
      email = "fari@furfurand.com";
      name = "ฟาริ บุญเย็น (ผู้จัดการร้าน / เจ้าของ)";
    } else if (cleanPin === staffPin) {
      role = "staff";
      id = "pos-staff-001";
      email = "staff@furfurand.com";
      name = "พนักงานหน้าร้าน (แคชเชียร์ / ช่าง)";
    } else {
      // Log เพื่อวินิจฉัยค่า PIN ใน env ที่ตั้งผิดรูปแบบ (บันทึกเฉพาะความยาวและชนิดอักขระ ไม่บันทึกตัวเลขจริง)
      console.warn("[signInWithPin] PIN mismatch", {
        inputLength: cleanPin.length,
        ownerEnvSet: Boolean(process.env.POS_OWNER_PIN),
        ownerLength: ownerPin.length,
        ownerDigitsOnly: /^\d+$/.test(ownerPin),
        staffEnvSet: Boolean(process.env.POS_STAFF_PIN),
        staffLength: staffPin.length,
        staffDigitsOnly: /^\d+$/.test(staffPin),
      });
      return { success: false, error: "รหัส PIN ไม่ถูกต้อง กรุณาลองใหม่อีกครั้ง" };
    }

    const session: UserSession = {
      id,
      email,
      name,
      role,
    };

    await setSessionCookie(session);
    revalidatePath("/", "layout");
    return { success: true, user: session };
  } catch (err) {
    console.error("signInWithPin error:", err);
    return { success: false, error: "ไม่สามารถเข้าสู่ระบบได้" };
  }
}

/**
 * ออกจากระบบ (Sign Out)
 */
export async function signOutUser() {
  try {
    const supabase = await createAuthClient();
    await supabase.auth.signOut();
  } catch {
    // Ignore Supabase sign out error if network fails
  }

  const cookieStore = await cookies();
  cookieStore.delete(SESSION_COOKIE_NAME);

  revalidatePath("/", "layout");
  redirect("/login");
}
