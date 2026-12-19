import { NextResponse } from "next/server";
import { isAuthenticated } from "../../../../lib/auth.js";
import { updateClientVisualStyle, updateClientVoice } from "../../../../lib/db.js";

export const dynamic = "force-dynamic";

/** Admin: update a client's voiceover voice and/or visual style. */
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
    if (!client) throw new Error("Nothing to update.");
    return NextResponse.json({ client });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
}
