import { handleVideoImageRequest } from "../../../../../../lib/image-media.js";

export const dynamic = "force-dynamic";

/** Authenticated scene image (admin or owning creator). */
export async function GET(request, { params }) {
  const { videoId, index } = await params;
  return handleVideoImageRequest(request, videoId, index);
}
