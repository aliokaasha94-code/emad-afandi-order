import { NextRequest, NextResponse } from "next/server";
import { StaffLoginSchema } from "@/lib/validation";
import {
  isStaffAuthConfigured,
  setStaffSessionCookie,
  signStaffSession,
  verifyStaffPasscode,
} from "@/lib/staff-auth";

export async function POST(req: NextRequest) {
  if (!isStaffAuthConfigured()) {
    return NextResponse.json(
      { ok: false, error: "إعدادات تسجيل دخول الموظفين غير مكتملة على الخادم" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }

  const body = await req.json().catch(() => ({}));
  const parsed = StaffLoginSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, error: "كلمة المرور مطلوبة" },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  if (!verifyStaffPasscode(parsed.data.passcode)) {
    return NextResponse.json(
      { ok: false, error: "كلمة المرور غير صحيحة" },
      { status: 401, headers: { "Cache-Control": "no-store" } }
    );
  }

  const token = signStaffSession();
  const res = NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  setStaffSessionCookie(res, token);
  return res;
}
