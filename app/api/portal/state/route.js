import { NextResponse } from "next/server";
import { getPortalState } from "../../../../lib/db.js";
import { clientSessionFromRequest } from "../../../../lib/portal-auth.js";

export const dynamic = "force-dynamic";

// Scoped strictly by the session's clientId — no client-supplied ids.
export async function GET(request) {
  const session = clientSessionFromRequest(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    return NextResponse.json(await getPortalState(session.clientId));
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
