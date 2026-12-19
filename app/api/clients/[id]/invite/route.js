import { NextResponse } from "next/server";
import { isAuthenticated } from "../../../../../lib/auth.js";
import { createClientInvite } from "../../../../../lib/db.js";

export const dynamic = "force-dynamic";

// POST — admin creates/resets a creator invite. The URL is returned once
// and never stored in plain text; send it to the creator yourself.
export async function POST(request, { params }) {
  if (!isAuthenticated(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const { id } = await params;
    const invite = await createClientInvite(id);
    const origin = process.env.APP_URL || new URL(request.url).origin;
    return NextResponse.json({
      ok: true,
      loginEmail: invite.loginEmail,
      expiresAt: invite.expiresAt,
      inviteUrl: `${origin.replace(/\/$/, "")}/portal/invite/${invite.token}`,
    });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
}
