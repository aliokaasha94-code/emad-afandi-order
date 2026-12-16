import { NextRequest, NextResponse } from "next/server";
import { listActive } from "@/lib/store";
import { requireStaffAuth } from "@/lib/staff-auth";

export async function GET(req: NextRequest) {
  const authError = requireStaffAuth(req);
  if (authError) return authError;

  const branch = req.nextUrl.searchParams.get("branch") ?? "emad-kafrelsheikh";
  const rows = await listActive(branch, 60);
  const orders = rows.map(({ token_hash: _tokenHash, ...order }) => order);
  return NextResponse.json({ ok: true, branch, count: orders.length, orders });
}
