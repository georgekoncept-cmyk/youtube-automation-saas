"use client";

/**
 * Scene image gallery shared by admin Pipeline and creator My videos.
 * Images load through the authenticated media route only. Mock
 * placeholders are honestly labeled (Gemini image generation has no
 * free tier); the thumbnail candidate can be re-picked per scene.
 */
export default function ImageGallery({ video, onSelectThumbnail, busy = false, preview = false }) {
  const images = (video?.images || []).filter((img) => img.hasImage && img.url);
  if (!video?.imagesProvider && images.length === 0) return null;
  const isReal = video.imagesProvider === "gemini";
  const thumbIndex = video.thumbnailImageIndex ?? 0;
  const thumbText = (video.thumbnailTexts || [])[0];
  return (
    <div className="image-gallery">
      <div className="badge-row">
        {isReal
          ? <span className="badge mint">Real AI · Gemini images{video.imagesModel ? ` (${video.imagesModel})` : ""}</span>
          : <span className="badge amber">Mock scene images</span>}
        <span className="badge">{images.length} scenes</span>
        <span className="badge">{video.format === "short" ? "9:16" : "16:9"}</span>
      </div>
      {!isReal && video.imagesFallbackReason && (
        <p className="dim small">{video.imagesFallbackReason}</p>
      )}
      {images.length > 0 && (
        <div className={`scene-grid ${video.format === "short" ? "vertical" : ""}`}>
          {images.map((img) => (
            <figure className="scene-card" key={img.index} title={img.prompt || ""}>
              {/* Authenticated media route; next/image cannot carry the session cookie. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={img.url} alt={`Scene ${img.index + 1}: ${img.title || ""}`} loading="lazy" />
              <figcaption>
                <span className="dim small">
                  {img.index + 1}. {img.title || `Scene ${img.index + 1}`}
                  {img.index === thumbIndex ? " · thumbnail" : ""}
                </span>
                <span className="scene-actions">
                  <a className="btn btn-ghost btn-sm" href={`${img.url}?download=1`}>Download</a>
                  {onSelectThumbnail && img.index !== thumbIndex && (
                    <button
                      className="btn btn-ghost btn-sm"
                      disabled={busy || preview}
                      onClick={() => onSelectThumbnail(video, img.index)}
                    >
                      {preview ? "Subscribe to unlock" : "Use as thumbnail"}
                    </button>
                  )}
                </span>
                {img.prompt && <details><summary className="dim small">Scene prompt</summary>
                  <p className="dim small">{img.prompt}</p></details>}
              </figcaption>
            </figure>
          ))}
        </div>
      )}
      {thumbText && (
        <p className="dim small">
          Thumbnail text suggestion: <strong>{thumbText}</strong>
          {(video.thumbnailTexts || []).length > 1
            ? ` (alternates: ${video.thumbnailTexts.slice(1).join(" · ")})` : ""}
        </p>
      )}
    </div>
  );
}
