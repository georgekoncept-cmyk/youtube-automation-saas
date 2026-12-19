import { handleVoiceoverAudioRequest } from "../../../../../lib/voiceover-media.js";

export const dynamic = "force-dynamic";

/** Authenticated voiceover audio (admin or owning creator). */
export async function GET(request, { params }) {
  const { videoId } = await params;
  return handleVoiceoverAudioRequest(request, videoId);
}
