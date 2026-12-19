"use client";

/**
 * Rendered MP4 player shared by admin Pipeline/Approvals and the
 * creator portal. The video streams from the authenticated media
 * route — never a public storage URL. Long-form renders queued for
 * the worker host and mock previews are labeled honestly.
 */
export default function RenderedVideoPlayer({ video }) {
  if (!video?.renderedVideoStatus && !video?.hasRenderedVideo) return null;
  const status = video.renderedVideoStatus;
  const isMock = video.renderedVideoProvider === "mock" || status === "mock";
  const duration = video.renderedVideoDurationSeconds
    ? `${Math.floor(video.renderedVideoDurationSeconds / 60)}:${String(Math.round(video.renderedVideoDurationSeconds % 60)).padStart(2, "0")}`
    : null;
  const sizeMb = video.renderedVideoBytes
    ? `${(video.renderedVideoBytes / (1024 * 1024)).toFixed(1)} MB`
    : null;
  return (
    <div className="rendered-video">
      <div className="badge-row">
        {status === "ready" && !isMock && <span className="badge mint">Edited MP4 · FFmpeg</span>}
        {status === "ready" && isMock && <span className="badge amber">Mock render preview</span>}
        {status === "mock" && <span className="badge amber">Mock edit</span>}
        {status === "queued_for_worker" && <span className="badge amber">Render queued for worker host</span>}
        {status === "failed" && <span className="badge red">Render failed</span>}
        {duration && <span className="badge mono">{duration}</span>}
        {sizeMb && <span className="badge mono">{sizeMb}</span>}
      </div>
      {video.hasRenderedVideo && video.renderedVideoUrl ? (
        <>
          <video
            controls
            preload="metadata"
            src={video.renderedVideoUrl}
            style={{
              width: "100%",
              maxHeight: video.format === "short" ? 520 : undefined,
              aspectRatio: video.format === "short" ? "9 / 16" : "16 / 9",
              background: "#000",
              borderRadius: 12,
            }}
          />
          <div className="card-actions">
            <a className="btn btn-ghost btn-sm" href={`${video.renderedVideoUrl}?download=1`}>
              Download MP4
            </a>
          </div>
        </>
      ) : (
        <p className="dim small">
          {status === "queued_for_worker"
            ? "Long-form rendering runs on the worker host (npm run worker) — it exceeds the 60s serverless limit. The MP4 will appear here when done."
            : status === "failed"
              ? `Last render failed${video.renderedVideoError ? `: ${video.renderedVideoError}` : ""}. Fix the cause and run the engine again.`
              : "No rendered MP4 yet — run the engine through the editing stage."}
        </p>
      )}
    </div>
  );
}
