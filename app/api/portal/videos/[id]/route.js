import { NextResponse } from "next/server";
import { portalApproveVideo, portalRequestChanges, setThumbnailImage } from "../../../../../lib/db.js";
import { clientSessionFromRequest } from "../../../../../lib/portal-auth.js";

export const dynamic = "force-dynamic";

// PATCH { action: "approve" } | { action: "request_changes", note } | { action: "thumbnail", index }
// The video id is matched within the session client's own videos only.
export async function PATCH(request, { params }) {
  const session = clientSessionFromRequest(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const video =
      body.action === "thumbnail"
        ? await setThumbnailImage(id, body.index, { clientId: session.clientId })
        : body.action === "request_changes"
        ? await portalRequestChanges(session.clientId, id, body.note)
        : await portalApproveVideo(session.clientId, id);
    return NextResponse.json({ video });
  } catch (error) {
    return NextResponse.json(
      { error: error.message, code: error.code || null },
      { status: error.statusCode || 400 },
    );
  }
}
