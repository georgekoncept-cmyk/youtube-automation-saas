"use client";

import { useState } from "react";

/**
 * Keywords & captions SEO package for one video: title, description,
 * tags, pinned comment, thumbnail text ideas, and SRT captions with
 * copy + .srt download. Shared by admin Pipeline/Approvals and the
 * creator portal. Renders nothing until the keywords stage has run
 * (seoProvider set), so early-stage cards stay clean.
 */
export default function SeoPackage({ video }) {
  const [copied, setCopied] = useState("");
  if (!video.seoProvider && !video.captionsText) return null;

  async function copy(label, text) {
    try {
      await navigator.clipboard.writeText(text || "");
      setCopied(label);
      setTimeout(() => setCopied(""), 2000);
    } catch {
      setCopied("");
    }
  }

  function downloadSrt() {
    const blob = new Blob([video.captionsText || ""], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${(video.seoTitle || video.title || "captions")
      .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "captions"}.srt`;
    link.click();
    URL.revokeObjectURL(url);
  }

  const tags = video.tags || [];
  return (
    <div className="seo-package">
      <div className="badge-row">
        <strong className="small">Keywords &amp; captions</strong>
        {video.seoProvider === "gemini"
          ? <span className="badge mint">Real AI · Gemini{video.seoModel ? ` (${video.seoModel})` : ""}</span>
          : <span className="badge amber">Mock SEO</span>}
      </div>
      {video.seoTitle && (
        <p className="dim small">
          <strong>SEO title:</strong> {video.seoTitle}{" "}
          <button className="btn btn-ghost btn-sm" onClick={() => copy("title", video.seoTitle)}>
            {copied === "title" ? "Copied" : "Copy"}
          </button>
        </p>
      )}
      {video.description && (
        <>
          <div className="script-text seo-description">{video.description}</div>
          <div className="card-actions">
            <button className="btn btn-ghost btn-sm" onClick={() => copy("description", video.description)}>
              {copied === "description" ? "Copied" : "Copy description"}
            </button>
          </div>
        </>
      )}
      {tags.length > 0 && (
        <>
          <div className="badge-row">
            {tags.map((tag) => <span className="badge" key={tag}>{tag}</span>)}
          </div>
          <div className="card-actions">
            <button className="btn btn-ghost btn-sm" onClick={() => copy("tags", tags.join(", "))}>
              {copied === "tags" ? "Copied" : "Copy tags"}
            </button>
          </div>
        </>
      )}
      {(video.thumbnailTexts || []).length > 0 && (
        <p className="dim small">
          <strong>Thumbnail text:</strong> {video.thumbnailTexts.join(" · ")}
        </p>
      )}
      {video.pinnedComment && (
        <p className="dim small">
          <strong>Pinned comment:</strong> {video.pinnedComment}{" "}
          <button className="btn btn-ghost btn-sm" onClick={() => copy("pinned", video.pinnedComment)}>
            {copied === "pinned" ? "Copied" : "Copy"}
          </button>
        </p>
      )}
      {video.captionsText && (
        <>
          <div className="script-text seo-captions">{video.captionsText}</div>
          <div className="card-actions">
            <button className="btn btn-ghost btn-sm" onClick={downloadSrt}>
              Download .srt
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => copy("captions", video.captionsText)}>
              {copied === "captions" ? "Copied" : "Copy captions"}
            </button>
          </div>
          <p className="dim small">Caption timings are estimated from the script — adjust after voiceover.</p>
        </>
      )}
      {video.seoTokens ? (
        <p className="dim small">
          Tokens: <span className="mono">{video.seoTokens}</span> · cost recorded $
          {Number(video.seoCostUsd || 0).toFixed(4)} (free tier)
        </p>
      ) : null}
    </div>
  );
}
