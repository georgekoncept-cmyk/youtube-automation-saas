import { NextResponse } from "next/server";
import { acceptClientInvite } from "../../../../lib/db.js";
import {
  clientSessionCookie,
  createClientSessionToken,
} from "../../../../lib/portal-auth.js";

export const dynamic = "force-dynamic";

// POST { token, password } — single-use invite, sets password, signs in.
export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const result = await acceptClientInvite(body.token, body.password);
    const response = NextResponse.json({ ok: true, loginEmail: result.loginEmail });
    response.headers.set(
      "Set-Cookie",
      clientSessionCookie(createClientSessionToken(result.clientId)),
    );
    return response;
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
}
