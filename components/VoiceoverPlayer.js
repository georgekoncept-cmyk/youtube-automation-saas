"use client";

/**
 * Voiceover audio player shared by admin Pipeline/Approvals and the
 * creator portal. Audio streams from the authenticated media route —
 * never a public storage URL. Mock voiceovers have no audio and show
 * an honest label instead of a broken player.
 */
export default function VoiceoverPlayer({ video }) {
  if (!video?.voiceoverProvider) return null;
  const isReal = video.voiceoverProvider === "gemini";
  const duration = video.voiceoverDurationSeconds
    ? `${Math.floor(video.voiceoverDurationSeconds / 60)}:${String(Math.round(video.voiceoverDurationSeconds % 60)).padStart(2, "0")}`
    : null;
  return (
    <div className="voiceover-player">
      <div className="badge-row">
        {isReal
          ? <span className="badge mint">Real AI · Gemini TTS{video.voiceoverModel ? ` (${video.voiceoverModel})` : ""}</span>
          : <span className="badge amber">Mock voiceover</span>}
        {video.voiceoverVoice && <span className="badge">Voice: {video.voiceoverVoice}</span>}
        {duration && <span className="badge mono">{duration}</span>}
      </div>
      {video.hasVoiceoverAudio && video.voiceoverAudioUrl ? (
        <>
          <audio controls preload="metadata" src={video.voiceoverAudioUrl} style={{ width: "100%" }} />
          <div className="card-actions">
            <a className="btn btn-ghost btn-sm" href={`${video.voiceoverAudioUrl}?download=1`}>
              Download voiceover (.wav)
            </a>
          </div>
        </>
      ) : (
        <p className="dim small">
          {isReal
            ? "Voiceover generated — audio file is not available yet."
            : "No audio yet — connect the Gemini key and run the engine for a real voiceover."}
        </p>
      )}
    </div>
  );
}
