import { NextResponse } from "next/server";
import { isAuthenticated } from "../../../../lib/auth.js";
import { updateClientVoice } from "../../../../lib/db.js";

export const dynamic = "force-dynamic";

/** Admin: update a client's voiceover voice (Gemini prebuilt name). */
export async function PATCH(request, { params }) {
  if (!isAuthenticated(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await params;
  try {
    const body = await request.json().catch(() => ({}));
    const client = await updateClientVoice(Number(id), body.voiceName);
    return NextResponse.json({ client });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
}
