import { NextRequest, NextResponse } from "next/server";
import { AdvanceSchema } from "@/lib/validation";
import { advanceOrder } from "@/lib/store";
import { requireStaffAuth } from "@/lib/staff-auth";

export async function POST(req: NextRequest) {
  const authError = requireStaffAuth(req);
  if (authError) return authError;

  try {
    const body = await req.json().catch(() => ({}));
    const parsed = AdvanceSchema.safeParse(body);
    if (!parsed.success) return NextResponse.json({ ok: false, error: "invalid input" }, { status: 400 });
    const row = await advanceOrder(parsed.data.orderId, parsed.data.to);
    const { token_hash: _tokenHash, ...order } = row;
    return NextResponse.json({ ok: true, order });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "failed";
    const code = msg.includes("invalid transition") ? 409 : msg.includes("not found") ? 404 : 500;
    return NextResponse.json({ ok: false, error: msg }, { status: code });
  }
}
