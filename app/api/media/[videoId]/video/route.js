import { handleRenderedVideoRequest } from "../../../../../lib/render-media.js";

export const dynamic = "force-dynamic";

/** Authenticated rendered MP4 (admin or owning creator). */
export async function GET(request, { params }) {
  const { videoId } = await params;
  return handleRenderedVideoRequest(request, videoId);
}
