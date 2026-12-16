import { NextResponse } from "next/server";
import { clearStaffSessionCookie } from "@/lib/staff-auth";

export async function POST() {
  const res = NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  clearStaffSessionCookie(res);
  return res;
}
