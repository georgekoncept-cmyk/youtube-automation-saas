import { NextResponse } from "next/server";
import { updatePortalSettings } from "../../../../lib/db.js";
import { clientSessionFromRequest } from "../../../../lib/portal-auth.js";

export const dynamic = "force-dynamic";

export async function PATCH(request) {
  const session = clientSessionFromRequest(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const client = await updatePortalSettings(
      session.clientId,
      await request.json().catch(() => ({})),
    );
    return NextResponse.json({ client });
  } catch (error) {
    return NextResponse.json(
      { error: error.message, code: error.code || null },
      { status: error.statusCode || 400 },
    );
  }
}
