import { NextResponse } from "next/server";
import { isAuthenticated } from "../../../../lib/auth.js";
import { approveVideo, moveVideo, requestVideoChanges, retryVideoJob, setThumbnailImage } from "../../../../lib/db.js";

export const dynamic = "force-dynamic";

// PATCH { action: "move", stage } | { action: "approve" } | { action: "request_changes", note } | { action: "thumbnail", index } | { action: "retry" }
export async function PATCH(request, { params }) {
  if (!isAuthenticated(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const { id } = await params;
    const body = await request.json();
    const video =
      body.action === "thumbnail" ? await setThumbnailImage(id, body.index)
      : body.action === "retry" ? await retryVideoJob(id)
      : body.action === "approve" ? await approveVideo(id)
      : body.action === "request_changes" ? await requestVideoChanges(id, body.note)
      : await moveVideo(id, body.stage);
    return NextResponse.json({ video });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
}
