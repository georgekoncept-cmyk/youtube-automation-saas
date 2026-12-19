"use client";

/**
 * Scene image gallery shared by admin Pipeline and creator My videos.
 * Images load through the authenticated media route only. Providers
 * are honestly labeled: Stock · Pexels (free stock photos, with
 * photographer credit + photo-page link and a prominent Pexels link
 * per the Pexels API guidelines), Real AI · Gemini (paid-tier image
 * generation), or Mock placeholders. The thumbnail candidate can be
 * re-picked per scene.
 */
export default function ImageGallery({ video, onSelectThumbnail, busy = false, preview = false }) {
  const images = (video?.images || []).filter((img) => img.hasImage && img.url);
  if (!video?.imagesProvider && images.length === 0) return null;
  const isReal = video.imagesProvider === "gemini";
  const isStock = video.imagesProvider === "pexels"
    || images.some((img) => img.provider === "pexels");
  const thumbIndex = video.thumbnailImageIndex ?? 0;
  const thumbText = (video.thumbnailTexts || [])[0];
  return (
    <div className="image-gallery">
      <div className="badge-row">
        {isReal
          ? <span className="badge mint">Real AI · Gemini images{video.imagesModel ? ` (${video.imagesModel})` : ""}</span>
          : isStock
            ? <span className="badge mint">Stock · Pexels</span>
            : <span className="badge amber">Mock scene images</span>}
        <span className="badge">{images.length} scenes</span>
        <span className="badge">{video.format === "short" ? "9:16" : "16:9"}</span>
      </div>
      {video.imagesFallbackReason && (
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
                {img.provider === "pexels" && img.photographer && (
                  <span className="dim small">
                    Photo by{" "}
                    {img.photographerUrl
                      ? <a href={img.photographerUrl} target="_blank" rel="noreferrer">{img.photographer}</a>
                      : img.photographer}
                    {" "}on{" "}
                    {img.pexelsUrl
                      ? <a href={img.pexelsUrl} target="_blank" rel="noreferrer">Pexels</a>
                      : "Pexels"}
                  </span>
                )}
                {img.provider === "mock" && isStock && (
                  <span className="dim small">Mock placeholder — no stock photo found for this scene</span>
                )}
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
      {isStock && (
        <p className="dim small">
          <a href="https://www.pexels.com" target="_blank" rel="noreferrer">Photos provided by Pexels</a>
        </p>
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
