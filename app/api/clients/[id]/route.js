import { NextResponse } from "next/server";
import { isAuthenticated } from "../../../../lib/auth.js";
import { updateClientStatus, updateClientVisualStyle, updateClientVoice } from "../../../../lib/db.js";

export const dynamic = "force-dynamic";

/** Admin: update voice/visual style, or manually activate/deactivate
 *  a client ("Activate for testing" — pre-launch testing only, no payment
 * taken; paying subscribers activate automatically via the Polar webhook). */
export async function PATCH(request, { params }) {
  if (!isAuthenticated(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await params;
  try {
    const body = await request.json().catch(() => ({}));
    let client = null;
    if (body.voiceName !== undefined) client = await updateClientVoice(Number(id), body.voiceName);
    if (body.visualStyle !== undefined) client = await updateClientVisualStyle(Number(id), body.visualStyle);
    if (body.status !== undefined) client = await updateClientStatus(Number(id), body.status);
    if (!client) throw new Error("Nothing to update.");
    return NextResponse.json({ client });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
}
