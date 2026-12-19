"use client";

import { useCallback, useEffect, useState } from "react";
import { PLANS, STAGES, STAGE_LABELS, VIDEO_FORMATS, VISUAL_STYLES, videoDisplayTitle } from "../lib/domain.js";
import SeoPackage from "./SeoPackage.js";
import VoiceoverPlayer from "./VoiceoverPlayer.js";
import ImageGallery from "./ImageGallery.js";
import RenderedVideoPlayer from "./RenderedVideoPlayer.js";
import { GEMINI_VOICES } from "../lib/domain.js";

const NAV = [
  { id: "Overview", icon: "home", subtitle: "Your channel at a glance" },
  { id: "My videos", icon: "layers", subtitle: "Every video, idea to published" },
  { id: "Approvals", icon: "check", subtitle: "Optional script review (only if you opted in)" },
  { id: "Schedule", icon: "calendar", subtitle: "Upcoming publishes and live videos" },
  { id: "Plan", icon: "dollar", subtitle: "Your plan, quota, and billing status" },
  { id: "Settings", icon: "sliders", subtitle: "Channel settings and connections" },
];
const money = (value) => `$${Number(value || 0).toLocaleString()}`;

export default function Portal() {
  const [tab, setTab] = useState("Overview");
  const [state, setState] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState({});
  const [settingsForm, setSettingsForm] = useState(null);
  const [showVideoForm, setShowVideoForm] = useState(false);
  const [videoForm, setVideoForm] = useState({ title: "", topicDirection: "", keyword: "", format: "long", scheduledDate: "" });
  const [saved, setSaved] = useState("");

  const load = useCallback(async () => {
    const response = await fetch("/api/portal/state");
    if (response.status === 401) {
      window.location.href = "/portal/login";
      return;
    }
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not load your dashboard.");
    if (data.verification?.required) {
      window.location.href = "/verify-email";
      return;
    }
    setState(data);
    setSettingsForm((form) => form || {
      channelName: data.client.channelName || "",
      channelUrl: data.client.channelUrl || "",
      niche: data.client.niche || "",
      voiceStyle: data.client.voiceStyle || "",
      voiceName: data.client.voiceName || "Kore",
      visualStyle: data.client.visualStyle || "cinematic",
      topicsToAvoid: data.client.topicsToAvoid || "",
      approvalMode: data.client.approvalMode === "script" ? "script" : "auto",
    });
  }, []);

  useEffect(() => {
    load().catch((err) => setError(err.message));
  }, [load]);

  async function act(url, options) {
    setBusy(true);
    setError("");
    try {
      const response = await fetch(url, {
        headers: { "Content-Type": "application/json" },
        ...options,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Request failed.");
      await load();
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  if (!state) {
    return (
      <div className="content" style={{ marginLeft: 0 }}>
        <main className="main"><p className="dim">{error || "Loading your dashboard…"}</p></main>
      </div>
    );
  }

  const { client, videos, summary, mode, access } = state;
  const ai = state.ai || { connected: false };
  const pending = videos.filter((v) => v.approvalStatus === "pending");
  const upcoming = videos
    .filter((v) => v.stage !== "published" && v.scheduledDate)
    .sort((a, b) => a.scheduledDate.localeCompare(b.scheduledDate));
  const published = videos.filter((v) => v.stage === "published");
  const activeNav = NAV.find((n) => n.id === tab) || NAV[0];
  const plan = PLANS[client.plan];

  async function completePayment() {
    setBusy(true); setError("");
    try {
      const response = await fetch("/api/billing/checkout", { method: "POST" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Checkout could not start.");
      if (data.checkoutUrl) { window.location.href = data.checkoutUrl; return; }
      setError(data.message || "Payments are not connected yet.");
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  async function simulatePayment() {
    setBusy(true); setError("");
    try {
      const response = await fetch("/api/billing/simulate", { method: "POST" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Simulation failed.");
      await load();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  async function manageBilling() {
    setBusy(true); setError("");
    try {
      const response = await fetch("/api/billing/portal", { method: "POST" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Billing portal unavailable.");
      if (data.url) { window.location.href = data.url; return; }
      setError(data.message || "Payments are not connected yet.");
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  // Verified creators always see the full dashboard. In preview
  // (not subscribed yet) every feature is visible but actions are
  // disabled until they subscribe; the server enforces the same rule.
  const preview = access?.level === "preview" || access?.canUse === false;
  const subscribeLabel = client.status === "pending_payment"
    ? `Subscribe — ${money(client.monthlyPrice)}/mo`
    : `Resubscribe — ${money(client.monthlyPrice)}/mo`;

  const approve = (video) =>
    act(`/api/portal/videos/${video.id}`, {
      method: "PATCH", body: JSON.stringify({ action: "approve" }),
    });
  const requestChanges = (video) =>
    act(`/api/portal/videos/${video.id}`, {
      method: "PATCH",
      body: JSON.stringify({ action: "request_changes", note: notes[video.id] || "" }),
    });
  const selectThumbnail = (video, index) =>
    act(`/api/portal/videos/${video.id}`, {
      method: "PATCH", body: JSON.stringify({ action: "thumbnail", index }),
    });

  return (
    <>
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark"><PlayIcon /></span>
          <span>
            <span className="brand-name">{client.channelName || client.name}</span>
            <br />
            <span className="brand-sub">Creator dashboard</span>
          </span>
        </div>
        <nav className="side-nav" aria-label="Creator dashboard sections">
          {NAV.map((item) => (
            <button
              key={item.id}
              className={tab === item.id ? "nav-item active" : "nav-item"}
              onClick={() => setTab(item.id)}
            >
              <Icon name={item.icon} />
              {item.id}
              {item.id === "Approvals" && pending.length > 0 && (
                <span className="count-badge">{pending.length}</span>
              )}
            </button>
          ))}
        </nav>
        <div className="side-footer">
          <div className="mrr-card">
            <p className="label">{plan?.label} plan{client.founding ? " · founding" : ""}</p>
            <p className="amount">{money(client.monthlyPrice)} / mo</p>
            <div className="progress">
              <span style={{ width: `${Math.min(100, (summary.quotaUsed / summary.quota) * 100)}%` }} />
            </div>
            <p className="founding">
              <span className="mono">{summary.quotaUsed}/{summary.quota}</span> videos this month
            </p>
          </div>
          {preview && (
            <button
              className="btn btn-primary btn-sm logout-btn"
              disabled={busy}
              onClick={completePayment}
            >
              {subscribeLabel}
            </button>
          )}
          <button
            className="btn btn-ghost btn-sm logout-btn"
            onClick={async () => {
              await fetch("/api/portal/auth", { method: "DELETE" });
              window.location.href = "/portal/login";
            }}
          >
            Log out
          </button>
        </div>
      </aside>

      <div className="content">
        <header className="header">
          <div className="header-inner">
            <div>
              <h1>{activeNav.id}</h1>
              <p className="subtitle">{activeNav.subtitle}</p>
            </div>
            <div className="header-actions">
              <span className={`badge ${mode === "postgres" ? "mint" : "amber"}`}>
                {mode === "postgres" ? "Live data" : "Demo data"}
              </span>
              {preview && <span className="badge amber">Preview — subscribe to unlock</span>}
              <span className="badge red">{plan?.label}</span>
            </div>
          </div>
        </header>

        <main className="main">
          {preview && (
            <section className="subscribe-banner">
              <div className="banner-copy">
                <strong>
                  {client.status === "pending_payment"
                    ? "You are exploring your dashboard preview"
                    : "Your subscription is not active"}
                </strong>
                <span className="dim small">
                  {client.channelName || client.name} · {plan?.label} plan
                  {client.founding ? " · founding" : ""} —{" "}
                  <span className="mono">{money(client.monthlyPrice)}/mo</span>
                  {client.founding ? ", setup waived" : ` + ${money(client.setupFee)} setup`}.
                  Everything is visible; subscribe and hands-off video
                  production plus settings unlock automatically — no
                  approval from anyone needed.
                </span>
              </div>
              <div className="banner-actions">
                <button className="btn btn-primary" disabled={busy} onClick={completePayment}>
                  {busy ? "Opening checkout…" : subscribeLabel}
                </button>
                {mode === "demo" && (
                  <button className="btn btn-ghost" disabled={busy} onClick={simulatePayment}>
                    Simulate payment (demo only)
                  </button>
                )}
              </div>
            </section>
          )}
          {mode === "demo" && (
            <div className="notice">
              <strong>Demo mode:</strong> this is sample data so you can see how your
              creator dashboard works. Nothing here is a real channel.
            </div>
          )}
          {access?.banner && (
            <div className="notice">
              <strong>Billing:</strong> {access.banner}{" "}
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={manageBilling}>
                Update payment method
              </button>
            </div>
          )}
          {error && <p className="error">{error}</p>}
          {saved && <p className="engine-result">{saved}</p>}

          {tab === "Overview" && (
            <>
              <section className="panel">
                <p className="hero-label">Your hands-off publishing</p>
                <p className="hero-mrr">
                  {summary.inProduction}<span className="per"> in production</span>
                </p>
                <div className="hero-meta">
                  <span className="hero-pct">
                    {summary.quotaUsed}/{summary.quota}
                  </span>
                  <span className="dim">videos started this month on {plan?.label}</span>
                </div>
                <div className="progress">
                  <span style={{ width: `${Math.min(100, (summary.quotaUsed / summary.quota) * 100)}%` }} />
                </div>
                <div className="stat-tiles">
                  <StatTile label="In production" value={summary.inProduction} />
                  <StatTile label="Optional reviews waiting" value={summary.approvalsWaiting} />
                  <StatTile label="Upcoming publishes" value={summary.upcomingPublishes} />
                  <StatTile label="Published" value={summary.published} />
                </div>
              </section>

              <section className="panel">
                <h2>Optional script reviews</h2>
                {pending.length === 0 && (
                  <p className="dim" style={{ marginTop: "0.6rem" }}>
                    Nothing waiting — generation is hands-off, so scripts flow
                    straight to voiceover. Scripts only land here if you switch
                    on script review in Settings.
                  </p>
                )}
                {pending.map((video) => (
                  <div className="list-row" key={video.id}>
                    <div>
                      <strong>{videoDisplayTitle(video)}</strong>
                      <p className="dim small">
                        {STAGE_LABELS[video.stage]} · {VIDEO_FORMATS[video.format || "long"]?.label || "Long-form"}{video.keyword ? ` · ${video.keyword}` : ""}
                      </p>
                    </div>
                    <button className="btn btn-primary btn-sm" disabled={busy || preview} onClick={() => approve(video)}>
                      {preview ? "Subscribe to unlock" : "Approve & send to voiceover"}
                    </button>
                  </div>
                ))}
              </section>

              <div className="two-col">
                <section className="panel">
                  <h2>Upcoming publishes</h2>
                  {upcoming.length === 0 && <p className="dim" style={{ marginTop: "0.6rem" }}>Nothing scheduled yet.</p>}
                  {upcoming.slice(0, 6).map((video) => (
                    <div className="list-row" key={video.id}>
                      <div>
                        <strong>{videoDisplayTitle(video)}</strong>
                        <p className="dim small">{STAGE_LABELS[video.stage]}</p>
                      </div>
                      <span className="date-chip">{video.scheduledDate}</span>
                    </div>
                  ))}
                </section>
                <section className="panel">
                  <h2>Pipeline snapshot</h2>
                  <div style={{ marginTop: "0.6rem" }}>
                    {STAGES.map((stage) => {
                      const count = videos.filter((v) => v.stage === stage).length;
                      const pct = videos.length ? Math.round((count / videos.length) * 100) : 0;
                      return (
                        <div className="stage-bar-row" key={stage}>
                          <span className="dim">{STAGE_LABELS[stage]}</span>
                          <div className={`progress ${stage === "published" ? "mint" : ""}`}>
                            <span style={{ width: `${pct}%` }} />
                          </div>
                          <span className="count">{count}</span>
                        </div>
                      );
                    })}
                  </div>
                </section>
              </div>
            </>
          )}

          {tab === "My videos" && (
            <>
              <section className="panel">
                <div className="engine-row">
                  <div style={{ flex: 1, minWidth: 220 }}>
                    <strong>Generate my video</strong>
                    <p className="dim small">
                      No title or idea needed — pick a format, tap Generate, and the AI
                      picks a fresh idea and title from your channel niche, then scripts,
                      voices, edits, and queues the finished video for publishing.{" "}
                      {ai.connected
                        ? "Scripts, voiceover, and the keywords/captions SEO package are generated by real AI (Gemini) and scene visuals come from free Pexels stock photos — fully hands-off, no approval pause unless you opt in to script review in Settings."
                        : "Scripts are mock until the studio connects its AI key."}
                    </p>
                  </div>
                  <button className="btn btn-primary" disabled={preview} onClick={() => setShowVideoForm(!showVideoForm)}>
                    {preview ? "Subscribe to unlock" : "+ Generate my video"}
                  </button>
                </div>
                {showVideoForm && !preview && (
                  <form
                    className="form"
                    style={{ marginTop: "1rem" }}
                    onSubmit={async (event) => {
                      event.preventDefault();
                      if (await act("/api/portal/videos", { method: "POST", body: JSON.stringify(videoForm) })) {
                        setVideoForm({ title: "", topicDirection: "", keyword: "", format: videoForm.format, scheduledDate: "" });
                        setShowVideoForm(false);
                        setSaved("Generation started — the AI picks the idea and title and takes it through every stage hands-off. Refresh in a moment to watch it progress.");
                      }
                    }}
                  >
                    <p className="dim small">
                      Leave everything blank and the AI invents the idea and title from your
                      niche. Add a topic direction only if you want to steer it.
                    </p>
                    <div className="form-grid">
                      <label>Format
                        <select value={videoForm.format} onChange={(e) => setVideoForm({ ...videoForm, format: e.target.value })}>
                          <option value="long">Long-form (8–12 min)</option>
                          <option value="short">Short (45–60 sec)</option>
                        </select>
                      </label>
                      <Field label="Topic direction (optional)" placeholder="e.g. beginner budgeting mistakes — or leave blank" value={videoForm.topicDirection} onChange={(v) => setVideoForm({ ...videoForm, topicDirection: v })} />
                      <Field label="Title (optional — only if you already have one)" placeholder="Leave blank and AI writes the title" value={videoForm.title} onChange={(v) => setVideoForm({ ...videoForm, title: v })} />
                      <Field label="Target keyword (optional)" value={videoForm.keyword} onChange={(v) => setVideoForm({ ...videoForm, keyword: v })} />
                      <Field label="Publish date" type="date" value={videoForm.scheduledDate} onChange={(v) => setVideoForm({ ...videoForm, scheduledDate: v })} />
                      <button className="btn btn-primary" disabled={busy}>Generate my video</button>
                    </div>
                  </form>
                )}
              </section>
              {videos.length === 0 && (
                <section className="panel empty-state">
                  <span className="brand-mark"><PlayIcon size={24} /></span>
                  <h2>No videos yet</h2>
                  <p>Tap Generate my video above — no title or idea needed. The AI picks the idea from your niche and takes it to published, hands-off.</p>
                </section>
              )}
              {STAGES.map((stage) => {
                const inStage = videos.filter((v) => v.stage === stage);
                if (inStage.length === 0) return null;
                return (
                  <section className="stage-group" key={stage}>
                    <h3>{STAGE_LABELS[stage]} <span className="badge">{inStage.length}</span></h3>
                    <div className="video-grid">
                      {inStage.map((video) => (
                        <VideoCard key={video.id} video={video} busy={busy} preview={preview} onApprove={approve} onSelectThumbnail={selectThumbnail} />
                      ))}
                    </div>
                  </section>
                );
              })}
            </>
          )}

          {tab === "Approvals" && (
            <>
              {pending.length === 0 && (
                <section className="panel">
                  <h2>Nothing waiting</h2>
                  <p className="dim" style={{ marginTop: "0.5rem" }}>
                    This queue is optional: scripts only pause here if you
                    switched on script review in Settings. By default,
                    generation is fully hands-off and nothing waits for
                    approval — not yours, not the studio's.
                  </p>
                </section>
              )}
              <div className="video-grid">
                {pending.map((video) => (
                  <article className="panel video-card" key={video.id}>
                    <p className="title">{videoDisplayTitle(video)}</p>
                    <p className="video-meta">
                      {STAGE_LABELS[video.stage]}
                      {video.keyword ? ` · keyword: ${video.keyword}` : ""}
                      {video.scheduledDate ? ` · publishes ${video.scheduledDate}` : ""}
                    </p>
                    {video.notes && <p className="dim small">{video.notes}</p>}
                    <div className="badge-row">
                      <span className="badge">{VIDEO_FORMATS[video.format || "long"]?.label || "Long-form"}</span>
                      <ProviderBadge video={video} />
                    </div>
                    <ScriptPreview video={video} />
                    <VoiceoverPlayer video={video} />
                    <ImageGallery video={video} busy={busy} preview={preview} onSelectThumbnail={selectThumbnail} />
                    <RenderedVideoPlayer video={video} />
                    <SeoPackage video={video} />
                    <Stepper stage={video.stage} />
                    <label>
                      Note for changes (optional)
                      <textarea
                        rows={2}
                        disabled={preview}
                        value={notes[video.id] || ""}
                        onChange={(e) => setNotes({ ...notes, [video.id]: e.target.value })}
                        placeholder="What should change? The script regenerates with this note."
                      />
                    </label>
                    <div className="card-actions">
                      <button className="btn btn-primary btn-sm" disabled={busy || preview} onClick={() => approve(video)}>
                        {preview ? "Subscribe to unlock" : "Approve & send to voiceover"}
                      </button>
                      <button className="btn btn-ghost btn-sm" disabled={busy || preview} onClick={() => requestChanges(video)}>
                        {preview ? "Subscribe to unlock" : "Request changes"}
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            </>
          )}

          {tab === "Schedule" && (
            <>
              <section className="panel">
                <h2>Upcoming publishes</h2>
                {upcoming.length === 0 && <p className="dim" style={{ marginTop: "0.6rem" }}>Nothing scheduled yet.</p>}
                {upcoming.map((video) => (
                  <div className="list-row" key={video.id}>
                    <div>
                      <strong>{videoDisplayTitle(video)}</strong>
                      <p className="dim small">{STAGE_LABELS[video.stage]}</p>
                    </div>
                    <span className="date-chip">{video.scheduledDate}</span>
                  </div>
                ))}
              </section>
              <section className="panel">
                <h2>Published</h2>
                {published.length === 0 && <p className="dim" style={{ marginTop: "0.6rem" }}>No published videos yet.</p>}
                {published.map((video) => (
                  <div className="list-row" key={video.id}>
                    <div>
                      <strong>{videoDisplayTitle(video)}</strong>
                      <p className="dim small">
                        {video.publishedAt ? `Published ${video.publishedAt.slice(0, 10)}` : "Published"}
                      </p>
                    </div>
                    {video.youtubeUrl
                      ? <a className="btn btn-ghost btn-sm" href={video.youtubeUrl} target="_blank" rel="noreferrer">Watch on YouTube</a>
                      : <span className="badge mint">Published</span>}
                  </div>
                ))}
              </section>
            </>
          )}

          {tab === "Plan" && (
            <>
              <section className="panel">
                <p className="hero-label">Your plan</p>
                <p className="hero-mrr">{money(client.monthlyPrice)}<span className="per">/mo</span></p>
                <div className="badge-row" style={{ marginTop: "0.6rem" }}>
                  <span className="badge red">{plan?.label}</span>
                  {client.founding && <span className="badge amber">Founding client</span>}
                  <span className={`badge ${client.status === "active" ? "mint" : "amber"}`}>{client.status}</span>
                </div>
                <div className="progress" style={{ marginTop: "1rem" }}>
                  <span style={{ width: `${Math.min(100, (summary.quotaUsed / summary.quota) * 100)}%` }} />
                </div>
                <p className="dim small" style={{ marginTop: "0.5rem" }}>
                  <span className="mono">{summary.quotaUsed}/{summary.quota}</span> videos started this month
                  {client.founding ? " · founding price, setup waived" : ` · setup ${money(client.setupFee)}`}
                </p>
              </section>
              <div className="integration-grid">
                <section className="panel integration-card">
                  <div className="integration-head">
                    <strong>Billing</strong>
                    <span className={`badge ${client.subscriptionStatus === "active" ? "mint" : "amber"}`}>
                      {(client.subscriptionStatus === "manual_active" ? "active" : client.subscriptionStatus) || client.status}
                    </span>
                  </div>
                  <p className="dim small">
                    {client.currentPeriodEnd
                      ? `Current period ends ${client.currentPeriodEnd.slice(0, 10)}${client.cancelAtPeriodEnd ? " · cancels at period end" : ""}.`
                      : "Managed securely by Polar — update your card or cancel anytime."}
                  </p>
                  {preview ? (
                    <button className="btn btn-primary btn-sm" disabled={busy} onClick={completePayment}>
                      {subscribeLabel}
                    </button>
                  ) : (
                    <button className="btn btn-ghost btn-sm" disabled={busy} onClick={manageBilling}>
                      Manage billing
                    </button>
                  )}
                </section>
                <Integration
                  name="Renewal"
                  badge={<span className="badge">Managed by your studio</span>}
                  detail="Your plan renews monthly. Contact your studio to upgrade, pause, or cancel."
                />
              </div>
            </>
          )}

          {tab === "Settings" && settingsForm && (
            <>
              <form
                className="panel form"
                onSubmit={async (event) => {
                  event.preventDefault();
                  setSaved("");
                  if (await act("/api/portal/settings", {
                    method: "PATCH", body: JSON.stringify(settingsForm),
                  })) setSaved("Settings saved.");
                }}
              >
                <h2>Channel settings</h2>
                {preview && (
                  <p className="dim small">
                    Preview: you can see your settings, and subscribing
                    unlocks saving changes.
                  </p>
                )}
                <fieldset className="preview-locked" disabled={preview}>
                <div className="form-grid">
                  <Field label="Channel name" value={settingsForm.channelName}
                    onChange={(v) => setSettingsForm({ ...settingsForm, channelName: v })} />
                  <Field label="Channel URL" value={settingsForm.channelUrl}
                    onChange={(v) => setSettingsForm({ ...settingsForm, channelUrl: v })} />
                  <Field label="Niche" value={settingsForm.niche}
                    onChange={(v) => setSettingsForm({ ...settingsForm, niche: v })} />
                  <label>Script review
                    <select
                      value={settingsForm.approvalMode}
                      onChange={(e) => setSettingsForm({ ...settingsForm, approvalMode: e.target.value })}
                    >
                      <option value="auto">Fully hands-off (recommended — no approvals)</option>
                      <option value="script">Review scripts before voiceover (optional)</option>
                    </select>
                  </label>
                </div>
                <label>Voiceover voice
                  <select
                    value={settingsForm.voiceName || "Kore"}
                    onChange={(e) => setSettingsForm({ ...settingsForm, voiceName: e.target.value })}
                  >
                    {GEMINI_VOICES.map((voice) => (
                      <option key={voice.name} value={voice.name}>{voice.name} — {voice.characteristic}</option>
                    ))}
                  </select>
                </label>
                <label>Visual style (scene images)
                  <select
                    value={settingsForm.visualStyle || "cinematic"}
                    onChange={(e) => setSettingsForm({ ...settingsForm, visualStyle: e.target.value })}
                  >
                    {Object.entries(VISUAL_STYLES).map(([key, style]) => (
                      <option key={key} value={key}>{style.label}</option>
                    ))}
                  </select>
                </label>
                <label>Voice &amp; style notes
                  <textarea rows={2} value={settingsForm.voiceStyle}
                    onChange={(e) => setSettingsForm({ ...settingsForm, voiceStyle: e.target.value })}
                    placeholder="e.g. Warm, plain-English, no hype" />
                </label>
                <label>Topics to avoid
                  <textarea rows={2} value={settingsForm.topicsToAvoid}
                    onChange={(e) => setSettingsForm({ ...settingsForm, topicsToAvoid: e.target.value })}
                    placeholder="Anything your channel should never cover" />
                </label>
                <div>
                  <button className="btn btn-primary" disabled={busy || preview}>
                    {preview ? "Subscribe to unlock" : "Save settings"}
                  </button>
                </div>
                </fieldset>
              </form>
              <div className="integration-grid">
                <section className="panel integration-card">
                  <div className="integration-head">
                    <strong>YouTube channel</strong>
                    <span className="badge">Not connected yet</span>
                  </div>
                  <p className="dim small">
                    Connecting your channel with YouTube OAuth is coming
                    soon. Your studio will never ask for your YouTube password.
                  </p>
                  <button className="btn btn-ghost btn-sm" disabled>
                    {preview ? "Subscribe to unlock" : "Connect YouTube — coming soon"}
                  </button>
                </section>
                <section className="panel integration-card">
                  <div className="integration-head">
                    <strong>Billing</strong>
                    <span className={`badge ${preview ? "amber" : "mint"}`}>
                      {preview ? "Not subscribed" : (client.subscriptionStatus === "manual_active" ? "active" : client.subscriptionStatus) || client.status}
                    </span>
                  </div>
                  <p className="dim small">
                    {preview
                      ? "Subscribe to unlock production. Checkout is handled securely by Polar — pay in USD from anywhere."
                      : "Managed securely by Polar — update your card or cancel anytime."}
                  </p>
                  {preview ? (
                    <button className="btn btn-primary btn-sm" disabled={busy} onClick={completePayment}>
                      {subscribeLabel}
                    </button>
                  ) : (
                    <button className="btn btn-ghost btn-sm" disabled={busy} onClick={manageBilling}>
                      Manage billing
                    </button>
                  )}
                </section>
              </div>
            </>
          )}
        </main>
      </div>

      <nav className="bottom-nav" aria-label="Creator dashboard sections">
        {NAV.map((item) => (
          <button
            key={item.id}
            className={tab === item.id ? "bottom-item active" : "bottom-item"}
            onClick={() => setTab(item.id)}
          >
            <Icon name={item.icon} size={20} />
            {item.id === "My videos" ? "Videos" : item.id}
            {item.id === "Approvals" && pending.length > 0 && (
              <span className="count-badge">{pending.length}</span>
            )}
          </button>
        ))}
      </nav>
    </>
  );
}

function StatTile({ label, value }) {
  return (
    <div className="stat-tile">
      <p className="value">{value}</p>
      <p className="label">{label}</p>
    </div>
  );
}

function Stepper({ stage }) {
  const index = STAGES.indexOf(stage);
  return (
    <div className="stepper" aria-label={`Stage ${index + 1} of 8: ${STAGE_LABELS[stage]}`}>
      {STAGES.map((s, i) => (
        <span
          key={s}
          className={stage === "published" ? "published" : i < index ? "done" : i === index ? "current" : ""}
        />
      ))}
    </div>
  );
}

function VideoCard({ video, busy, preview, onApprove, onSelectThumbnail }) {
  const index = STAGES.indexOf(video.stage);
  return (
    <article className="panel video-card">
      <p className="title">{videoDisplayTitle(video)}</p>
      <p className="video-meta">
        {video.topicDirection ? `Direction: ${video.topicDirection}` : "AI picks the idea from your niche"}
        {video.keyword ? ` · Keyword: ${video.keyword}` : ""}
      </p>
      <div className="badge-row">
        <span className={`badge ${video.stage === "published" ? "mint" : ""}`}>{STAGE_LABELS[video.stage]}</span>
        <span className="badge">{VIDEO_FORMATS[video.format || "long"]?.label || "Long-form"}</span>
        <ProviderBadge video={video} />
        {video.approvalStatus === "pending" && <span className="badge amber">Your optional review</span>}
        {video.approvalStatus === "changes_requested" && <span className="badge amber">Changes requested</span>}
        {video.jobStatus && <JobBadge video={video} />}
        {video.scheduledDate && <span className="date-chip">{video.scheduledDate}</span>}
        <span className="stage-fraction">{index + 1}/8</span>
      </div>
      <Stepper stage={video.stage} />
      {video.jobError && (
        <p className="error small" style={{ marginTop: "0.5rem" }}>
          Last error{video.jobAttempts ? ` (attempt ${video.jobAttempts})` : ""}: {video.jobError}
        </p>
      )}
      <VoiceoverPlayer video={video} />
      <ImageGallery video={video} busy={busy} preview={preview} onSelectThumbnail={onSelectThumbnail} />
                    <RenderedVideoPlayer video={video} />
      <SeoPackage video={video} />
      {video.approvalStatus === "pending" && (
        <div className="card-actions">
          <button className="btn btn-primary btn-sm" disabled={busy || preview} onClick={() => onApprove(video)}>
            {preview ? "Subscribe to unlock" : "Approve & send to voiceover"}
          </button>
        </div>
      )}
      {video.youtubeUrl && (
        <div className="card-actions">
          <a className="btn btn-ghost btn-sm" href={video.youtubeUrl} target="_blank" rel="noreferrer">
            Watch on YouTube
          </a>
        </div>
      )}
    </article>
  );
}

function ProviderBadge({ video }) {
  if (!video.scriptProvider) return null;
  return video.scriptProvider === "gemini"
    ? <span className="badge mint">Real AI · Gemini{video.scriptModel ? ` (${video.scriptModel})` : ""}</span>
    : <span className="badge amber">Mock script</span>;
}

function ScriptPreview({ video }) {
  if (!video.scriptText && !video.hook && !(video.outline || []).length) {
    return <p className="dim small">Script not generated yet — it will appear here once written.</p>;
  }
  return (
    <>
      {video.ideaTitle && <p className="dim small"><strong>Title:</strong> {video.ideaTitle}</p>}
      {video.hook && <p className="dim small"><strong>Hook:</strong> {video.hook}</p>}
      {(video.outline || []).length > 0 && (
        <ul className="script-outline">
          {video.outline.map((item, i) => <li key={i}>{item}</li>)}
        </ul>
      )}
      {video.scriptText && <div className="script-text">{video.scriptText}</div>}
    </>
  );
}

/** "retrying, next try ~5m" for transient provider-error backoff. */
function retryLabel(video) {
  if (!video.jobNextAttemptAt || video.jobStatus !== "queued") return null;
  const ms = new Date(video.jobNextAttemptAt).getTime() - Date.now();
  if (ms <= 0) return "retrying — ready to run";
  const mins = Math.max(1, Math.ceil(ms / 60000));
  return `retrying, next try ~${mins}m`;
}

function JobBadge({ video }) {
  const labels = {
    queued: "In queue", running: "In production",
    paused_approval: "Paused — your optional review", failed: "Needs studio attention",
    done: "Done", cancelled: "Cancelled",
  };
  const tone = video.jobStatus === "done" ? "mint"
    : video.jobStatus === "failed" ? "red"
    : video.jobStatus === "paused_approval" ? "amber" : "";
  const retry = retryLabel(video);
  return <span className={`badge ${retry ? "amber" : tone}`}>{retry || labels[video.jobStatus] || video.jobStatus}</span>;
}

function Field({ label, value, onChange, type = "text", placeholder = undefined }) {
  return (
    <label>
      {label}
      <input type={type} value={value} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />
    </label>
  );
}

function Integration({ name, badge, detail }) {
  return (
    <article className="panel integration-card">
      <div className="integration-head"><strong>{name}</strong>{badge}</div>
      <p className="dim small">{detail}</p>
    </article>
  );
}

function PlayIcon({ size = 18 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M8 5.5v13l11-6.5-11-6.5z" fill="#fff" />
    </svg>
  );
}

function Icon({ name, size = 19 }) {
  const paths = {
    home: <path d="M4 11.5 12 4l8 7.5M6.5 9.5V20h11V9.5" />,
    layers: <path d="m12 4 9 5-9 5-9-5 9-5zM3 14l9 5 9-5" />,
    check: <><circle cx="12" cy="12" r="8.5" /><path d="m8.5 12.5 2.5 2.5 4.5-5" /></>,
    calendar: <><rect x="4" y="5.5" width="16" height="15" rx="2" /><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4" /></>,
    dollar: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7v10M15 9.2c-.6-.8-1.7-1.2-3-1.2-1.7 0-3 .9-3 2.1 0 2.9 6.2 1.5 6.2 4 0 1.2-1.4 2.1-3.2 2.1-1.4 0-2.6-.5-3.2-1.4" /></>,
    sliders: <path d="M5 7h9M18 7h1M5 12h3M12 12h7M5 17h11M20 17h-1M16 5v4M10 10v4M18 15v4" />,
  };
  return (
    <svg
      width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  );
}
