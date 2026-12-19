"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  FOUNDING_LIMIT,
  GEMINI_VOICES,
  PLANS,
  SETUP_FEE,
  STAGES,
  STAGE_LABELS,
  VIDEO_FORMATS,
  VISUAL_STYLES,
  isPlaceholderVideoTitle,
  quotaUsed,
  videoDisplayTitle,
} from "../lib/domain.js";
import SeoPackage from "./SeoPackage.js";
import VoiceoverPlayer from "./VoiceoverPlayer.js";
import ImageGallery from "./ImageGallery.js";
import RenderedVideoPlayer from "./RenderedVideoPlayer.js";

const NAV = [
  { id: "Overview", icon: "home", subtitle: "Revenue, engine, and what's publishing next" },
  { id: "Pipeline", icon: "layers", subtitle: "Every video across the 8 production stages" },
  { id: "Approvals", icon: "check", subtitle: "Optional creator script reviews (never required)" },
  { id: "Clients", icon: "users", subtitle: "Channels, plans, and monthly quotas" },
  { id: "Revenue", icon: "dollar", subtitle: "Plans, founding offer, and subscriptions" },
  { id: "Settings", icon: "sliders", subtitle: "Integrations and honest connection status" },
];
const money = (value) => `$${Number(value || 0).toLocaleString()}`;

export default function Dashboard() {
  const [tab, setTab] = useState("Overview");
  const [state, setState] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [engineResult, setEngineResult] = useState("");
  const [inviteLinks, setInviteLinks] = useState({});
  const [copiedId, setCopiedId] = useState(null);
  const [emailStatus, setEmailStatus] = useState(null);
  const [emailTestTo, setEmailTestTo] = useState("");
  const [emailTestResult, setEmailTestResult] = useState(null);
  const [emailTestBusy, setEmailTestBusy] = useState(false);
  const [showClientForm, setShowClientForm] = useState(false);
  const [showVideoForm, setShowVideoForm] = useState(false);
  const [clientForm, setClientForm] = useState({
    name: "", channelName: "", niche: "", email: "", plan: "growth",
    status: "active", founding: false, voiceName: "Kore", visualStyle: "cinematic",
  });
  const [videoForm, setVideoForm] = useState({
    clientId: "", title: "", topicDirection: "", keyword: "", format: "long", scheduledDate: "",
  });
  const [changeNotes, setChangeNotes] = useState({});

  const load = useCallback(async () => {
    const response = await fetch("/api/state");
    if (response.status === 401) {
      window.location.href = "/login";
      return;
    }
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not load dashboard.");
    setState(data);
    setVideoForm((form) => ({ ...form, clientId: form.clientId || data.clients[0]?.id || "" }));
  }, []);

  useEffect(() => {
    load().catch((err) => setError(err.message));
  }, [load]);

  useEffect(() => {
    if (tab !== "Settings") return;
    fetch("/api/admin/email-status")
      .then(async (response) => {
        if (response.ok) {
          const status = await response.json();
          setEmailStatus(status);
          setEmailTestTo((current) => current || status.senderEmail || "");
        }
      })
      .catch(() => {});
  }, [tab]);

  async function sendTestEmail() {
    setEmailTestBusy(true);
    setEmailTestResult(null);
    try {
      const response = await fetch("/api/admin/email-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to: emailTestTo.trim() }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Test email request failed.");
      setEmailTestResult(data);
      const statusResponse = await fetch("/api/admin/email-status");
      if (statusResponse.ok) setEmailStatus(await statusResponse.json());
    } catch (err) {
      setEmailTestResult({ sent: false, error: err.message });
    } finally {
      setEmailTestBusy(false);
    }
  }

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

  async function runEngine() {
    setBusy(true);
    setError("");
    setEngineResult("");
    try {
      const response = await fetch("/api/worker/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ limit: 40 }),
      });
      // Read as text first: a platform timeout returns an HTML error
      // page, and the admin must see that exact failure (status +
      // excerpt), never a bare "Engine run failed".
      const raw = await response.text();
      let data = {};
      try { data = JSON.parse(raw); } catch { /* non-JSON below */ }
      if (!response.ok) {
        const excerpt = raw.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
        throw new Error(
          data.error
          || `Engine run failed (HTTP ${response.status})${excerpt ? `: ${excerpt}` : ""}`
          + (response.status >= 504
            ? " — the run timed out; queued jobs stay queued and the next run continues them."
            : ""),
        );
      }
      const r = data.summary;
      const reasons = r.diagnostics?.reasons || [];
      const errors = r.errors || [];
      setEngineResult(
        (r.processed === 0
          ? `Engine ran — nothing to process. ${reasons.map((x) => x.message).join(" ") || "Queue is empty."}`
          : `Engine ran: ${r.processed} stage step(s) — ${r.advanced} advanced, ` +
            `${r.paused} paused for optional creator review, ${r.done} done, ${r.retried} retrying, ${r.failed} failed.` +
            (reasons.length ? ` Still waiting: ${reasons.map((x) => x.message).join(" ")}` : ""))
        + (errors.length
          ? ` Errors: ${errors.map((e) => `"${e.title || `video ${e.videoId}`}" (${STAGE_LABELS[e.stage] || e.stage}): ${e.message}`).join(" | ")}`
          : ""),
      );
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }


  async function inviteCreator(client) {
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`/api/clients/${client.id}/invite`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Invite failed.");
      setInviteLinks((links) => ({ ...links, [client.id]: data.inviteUrl }));
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const clientById = useMemo(
    () => new Map((state?.clients || []).map((c) => [String(c.id), c])),
    [state],
  );

  if (!state) {
    return (
      <div className="content" style={{ marginLeft: 0 }}>
        <main className="main">
          <p className="dim">{error || "Loading dashboard…"}</p>
        </main>
      </div>
    );
  }

  const { clients, videos, summary, mode } = state;
  const ai = state.ai || { connected: false, label: "Mock (no GEMINI_API_KEY)" };
  const jobCounts = state.jobCounts || { queued: 0, running: 0, paused_approval: 0, failed: 0, done: 0 };
  const diagnostics = state.queueDiagnostics || null;
  const activity = state.activity || [];
  const pending = videos.filter((v) => v.approvalStatus === "pending");
  const upcoming = videos
    .filter((v) => v.stage !== "published" && v.scheduledDate)
    .sort((a, b) => a.scheduledDate.localeCompare(b.scheduledDate))
    .slice(0, 6);
  const activeNav = NAV.find((n) => n.id === tab) || NAV[0];
  const toGoal = Math.max(0, summary.mrrGoal - summary.mrr);

  const moveVideo = (video, stage) =>
    act(`/api/videos/${video.id}`, {
      method: "PATCH",
      body: JSON.stringify({ action: "move", stage }),
    });
  const approveVideo = (video) =>
    act(`/api/videos/${video.id}`, {
      method: "PATCH",
      body: JSON.stringify({ action: "approve" }),
    });
  const requestChanges = (video) =>
    act(`/api/videos/${video.id}`, {
      method: "PATCH",
      body: JSON.stringify({ action: "request_changes", note: changeNotes[video.id] || "" }),
    });
  const retryVideo = (video) =>
    act(`/api/videos/${video.id}`, {
      method: "PATCH",
      body: JSON.stringify({ action: "retry" }),
    });
  const selectThumbnail = (video, index) =>
    act(`/api/videos/${video.id}`, {
      method: "PATCH",
      body: JSON.stringify({ action: "thumbnail", index }),
    });

  return (
    <>
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark"><PlayIcon /></span>
          <span>
            <span className="brand-name">Your studio</span>
            <br />
            <span className="brand-sub">George's dashboard</span>
          </span>
        </div>
        <nav className="side-nav" aria-label="Dashboard sections">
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
            <p className="label">MRR toward goal</p>
            <p className="amount">{money(summary.mrr)} / {money(summary.mrrGoal)}</p>
            <div className="progress"><span style={{ width: `${summary.mrrPct}%` }} /></div>
            <p className="founding">
              Founding spots <span className="mono">{summary.foundingUsed}/{FOUNDING_LIMIT}</span> taken
            </p>
          </div>
          <button
            className="btn btn-ghost btn-sm logout-btn"
            onClick={async () => {
              await fetch("/api/auth", { method: "DELETE" });
              window.location.href = "/login";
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
                {mode === "postgres" ? "Postgres connected" : "Demo data"}
              </span>
              <button className="btn btn-ghost" onClick={() => { setShowVideoForm((v) => !v); setTab("Pipeline"); }}>
                + Generate video
              </button>
              <button className="btn btn-primary" onClick={() => { setShowClientForm((v) => !v); setTab("Clients"); }}>
                + Add client
              </button>
            </div>
          </div>
        </header>

        <main className="main">
          {mode === "demo" && (
            <div className="notice">
              <strong>Demo mode:</strong> clients and revenue below are sample data in memory.
              Set <code>DATABASE_URL</code> and run <code>npm run db:migrate</code> for real records.
            </div>
          )}
          {error && <p className="error">{error}</p>}

          {tab === "Overview" && (
            <>
              {clients.length === 0 ? (
                <section className="panel empty-state">
                  <span className="brand-mark"><PlayIcon size={24} /></span>
                  <h2>No clients yet</h2>
                  <p>
                    Add your first creator client and their videos will flow through the
                    8-stage pipeline here — idea to published, hands-off.
                  </p>
                  <button className="btn btn-primary" onClick={() => { setShowClientForm(true); setTab("Clients"); }}>
                    + Add your first client
                  </button>
                </section>
              ) : (
                <>
                  <section className="panel">
                    <p className="hero-label">Monthly recurring revenue</p>
                    <p className="hero-mrr">{money(summary.mrr)}<span className="per">/mo</span></p>
                    <div className="hero-meta">
                      <span className="hero-pct">{summary.mrrPct}%</span>
                      <span className="dim">
                        {toGoal > 0
                          ? <><span className="mono">{money(toGoal)}</span> to the {money(summary.mrrGoal)}/month goal</>
                          : "Goal reached — keep it compounding"}
                      </span>
                    </div>
                    <div className="progress"><span style={{ width: `${summary.mrrPct}%` }} /></div>
                    <div className="stat-tiles">
                      <StatTile label="Active clients" value={summary.activeClients} />
                      <StatTile label="Published this month" value={summary.publishedThisMonth} />
                      <StatTile label="Optional reviews waiting" value={summary.approvalsWaiting} />
                      <StatTile label="Founding spots" value={`${summary.foundingUsed}/${FOUNDING_LIMIT}`} />
                    </div>
                  </section>

                  <section className="panel">
                    <div className="engine-row">
                      <span className="zap-chip"><Icon name="zap" size={20} /></span>
                      <div style={{ flex: 1, minWidth: 220 }}>
                        <strong>Built-in automation engine</strong>
                        <p className="dim small">
                          Queue worker advances each video through multiple stages per pass, hands-off — no approval pause unless a creator opted in to script review. Idea, script, voiceover + keywords stages:{" "}
                          {ai.connected
                            ? `real AI via Gemini (${ai.model} + ${ai.ttsModel || "TTS"}). Scene images: ${ai.imageProvider === "pexels" ? "free Pexels stock photos with photographer credit" : ai.imageProvider === "gemini" ? "Gemini generation (needs billing — no free tier; quota-0 falls back to Pexels/mock)" : "labeled mock placeholders until a free PEXELS_API_KEY is added"}. Editing assembles a real MP4 with FFmpeg (Shorts render here; long-form queues for the worker host). Video generation and publish are still mock — nothing uploads to YouTube yet.`
                            : `mock until GEMINI_API_KEY is set in Vercel. Scene images: ${ai.imageProvider === "pexels" ? "free Pexels stock photos" : "labeled mock placeholders until a free PEXELS_API_KEY is added"}. Editing still assembles a labeled mock-preview MP4 with FFmpeg. Video generation and publish are mock — nothing uploads to YouTube yet.`}
                        </p>
                      </div>
                      <span className={`badge ${ai.connected ? "mint" : "amber"}`}>
                        {ai.connected || ai.pexelsConfigured ? `Script + Voiceover + Keywords AI · Gemini · Images: ${ai.imageLabel || "Mock"} · Editing: FFmpeg MP4` : "Mock providers"}
                      </span>
                      <button className="btn btn-primary" disabled={busy} onClick={runEngine}>
                        {busy ? "Running…" : "Run engine now"}
                      </button>
                    </div>
                    <div className="queue-counts">
                      <span className="badge">Queued <span className="mono">{jobCounts.queued}</span></span>
                      <span className="badge">Running <span className="mono">{jobCounts.running}</span></span>
                      <span className="badge amber">Paused for optional review <span className="mono">{jobCounts.paused_approval}</span></span>
                      <span className={`badge ${jobCounts.failed ? "red" : ""}`}>Failed <span className="mono">{jobCounts.failed}</span></span>
                      <span className="badge mint">Done <span className="mono">{jobCounts.done}</span></span>
                    </div>
                    {diagnostics && diagnostics.counts.runnable === 0 && diagnostics.reasons.length > 0 && (
                      <div className="activity-list">
                        <p className="label" style={{ fontWeight: 700, fontSize: "0.82rem", color: "var(--dim)" }}>
                          Why nothing is running
                        </p>
                        {diagnostics.reasons.map((reason) => (
                          <p className="dim small activity-item" key={reason.code}>{reason.message}</p>
                        ))}
                        {diagnostics.reasons.some((r) => ["client_not_active", "email_unverified"].includes(r.code)) && (
                          <button className="btn btn-ghost btn-sm" onClick={() => setTab("Clients")}>
                            Go to Clients (testing activation)
                          </button>
                        )}
                      </div>
                    )}
                    {engineResult && <p className="engine-result">{engineResult}</p>}
                    {state.engineLastRun && (
                      <div className="activity-list">
                        <p className="label" style={{ fontWeight: 700, fontSize: "0.82rem", color: "var(--dim)" }}>
                          Last engine run · {new Date(state.engineLastRun.at).toLocaleString()}
                        </p>
                        <p className="dim small activity-item">
                          {state.engineLastRun.processed} step(s), {state.engineLastRun.advanced} advanced,{" "}
                          {state.engineLastRun.done} done, {state.engineLastRun.retried} retrying,{" "}
                          {state.engineLastRun.failed} failed, {state.engineLastRun.gated} gated.
                        </p>
                        {state.engineLastRun.fatalError && (
                          <p className="error small activity-item">
                            Run error: {state.engineLastRun.fatalError}
                          </p>
                        )}
                        {(state.engineLastRun.errors || []).map((e, i) => (
                          <p className="error small activity-item" key={i}>
                            &ldquo;{e.title || `video ${e.videoId}`}&rdquo; ({STAGE_LABELS[e.stage] || e.stage}): {e.message}
                          </p>
                        ))}
                      </div>
                    )}
                    {activity.length > 0 && (
                      <div className="activity-list">
                        <p className="label" style={{ fontWeight: 700, fontSize: "0.82rem", color: "var(--dim)" }}>Recent engine activity</p>
                        {activity.slice(0, 5).map((item) => (
                          <p className="dim small activity-item" key={item.id}>{item.message}</p>
                        ))}
                      </div>
                    )}
                  </section>

                  <section className="panel">
                    <h2>Optional creator script reviews</h2>
                    {pending.length === 0 && <p className="dim" style={{ marginTop: "0.6rem" }}>Nothing waiting — and nothing needs your approval. Scripts only pause here if a creator opted in to reviewing them; you may approve as an override, but it is never required.</p>}
                    {pending.map((video) => (
                      <div className="list-row" key={video.id}>
                        <div>
                          <strong>{videoDisplayTitle(video)}</strong>
                          <p className="dim small">
                            {clientById.get(String(video.clientId))?.channelName || "Client"} · {STAGE_LABELS[video.stage]}
                            {` · ${VIDEO_FORMATS[video.format || "long"]?.label || "Long-form"}`}
                            {video.keyword ? ` · ${video.keyword}` : ""}
                          </p>
                        </div>
                        <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => approveVideo(video)}>
                          Approve &amp; send to voiceover
                        </button>
                      </div>
                    ))}
                  </section>

                  <div className="two-col">
                    <section className="panel">
                      <h2>Upcoming publishes</h2>
                      {upcoming.length === 0 && <p className="dim" style={{ marginTop: "0.6rem" }}>Nothing scheduled yet.</p>}
                      {upcoming.map((video) => (
                        <div className="list-row" key={video.id}>
                          <div>
                            <strong>{videoDisplayTitle(video)}</strong>
                            <p className="dim small">
                              {clientById.get(String(video.clientId))?.channelName || "Client"} · {STAGE_LABELS[video.stage]}
                            </p>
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
            </>
          )}

          {tab === "Pipeline" && (
            <>
              {showVideoForm && (
                <form
                  className="panel form"
                  onSubmit={async (event) => {
                    event.preventDefault();
                    if (await act("/api/videos", { method: "POST", body: JSON.stringify(videoForm) })) {
                      setVideoForm({ ...videoForm, title: "", topicDirection: "", keyword: "", scheduledDate: "" });
                      setShowVideoForm(false);
                    }
                  }}
                >
                  <h2>Generate a video</h2>
                  <p className="dim small">
                    No title or idea needed — leave everything blank and the AI picks a fresh
                    idea and title from the channel&apos;s niche, then scripts, voices, edits,
                    and queues it for publishing. Add a topic direction only if you want to
                    steer it.
                  </p>
                  <div className="form-grid">
                    <label>Client
                      <select value={videoForm.clientId} onChange={(e) => setVideoForm({ ...videoForm, clientId: e.target.value })} required>
                        {clients.map((c) => <option key={c.id} value={c.id}>{c.channelName || c.name}</option>)}
                      </select>
                    </label>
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
                    <button className="btn btn-primary" disabled={busy || clients.length === 0}>Generate my video</button>
                  </div>
                  {clients.length === 0 && <p className="dim small">Add a client first — videos belong to a channel.</p>}
                </form>
              )}
              {videos.length === 0 && !showVideoForm && (
                <section className="panel empty-state">
                  <span className="brand-mark"><PlayIcon size={24} /></span>
                  <h2>Pipeline is empty</h2>
                  <p>Generate a video — no title or idea needed. The AI picks the idea and title from the channel niche and moves it through all 8 stages to published.</p>
                  <button className="btn btn-primary" onClick={() => setShowVideoForm(true)}>+ Generate video</button>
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
                        <VideoCard
                          key={video.id}
                          video={video}
                          client={clientById.get(String(video.clientId))}
                          busy={busy}
                          onMove={moveVideo}
                          onApprove={approveVideo}
                          onSelectThumbnail={selectThumbnail}
                          onRetry={retryVideo}
                        />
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
                    This queue is optional: scripts only pause here for
                    creators who opted in to script review. Your approval
                    is an override, never a requirement — subscribed
                    creators generate hands-off.
                  </p>
                </section>
              )}
              <div className="video-grid">
                {pending.map((video) => (
                  <article className="panel video-card" key={video.id}>
                    <p className="title">{videoDisplayTitle(video)}</p>
                    <p className="video-meta">
                      {clientById.get(String(video.clientId))?.channelName || "Client"} · {STAGE_LABELS[video.stage]}
                      {video.keyword ? ` · keyword: ${video.keyword}` : ""}
                    </p>
                    {video.notes && <p className="dim small">{video.notes}</p>}
                    <div className="badge-row">
                      <span className="badge">{VIDEO_FORMATS[video.format || "long"]?.label || "Long-form"}</span>
                      <ProviderBadge video={video} />
                    </div>
                    <ScriptPreview video={video} />
                    <VoiceoverPlayer video={video} />
                    <ImageGallery video={video} busy={busy} onSelectThumbnail={selectThumbnail} />
                    <RenderedVideoPlayer video={video} />
                    <SeoPackage video={video} />
                    <Stepper stage={video.stage} />
                    <label>
                      Note for changes (optional)
                      <textarea
                        rows={2}
                        value={changeNotes[video.id] || ""}
                        onChange={(e) => setChangeNotes({ ...changeNotes, [video.id]: e.target.value })}
                        placeholder="What should change? The script regenerates with this note."
                      />
                    </label>
                    <div className="card-actions">
                      <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => approveVideo(video)}>
                        Approve &amp; send to voiceover
                      </button>
                      <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => requestChanges(video)}>
                        Request changes
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            </>
          )}

          {tab === "Clients" && (
            <>
              {showClientForm && (
                <form
                  className="panel form"
                  onSubmit={async (event) => {
                    event.preventDefault();
                    if (await act("/api/clients", { method: "POST", body: JSON.stringify(clientForm) })) {
                      setClientForm({ name: "", channelName: "", niche: "", email: "", plan: "growth", status: "active", founding: false, voiceName: "Kore" });
                      setShowClientForm(false);
                    }
                  }}
                >
                  <h2>Add client</h2>
                  <div className="form-grid">
                    <Field label="Client name" value={clientForm.name} onChange={(v) => setClientForm({ ...clientForm, name: v })} required />
                    <Field label="Channel name" value={clientForm.channelName} onChange={(v) => setClientForm({ ...clientForm, channelName: v })} />
                    <Field label="Niche" value={clientForm.niche} onChange={(v) => setClientForm({ ...clientForm, niche: v })} />
                    <Field label="Email" type="email" value={clientForm.email} onChange={(v) => setClientForm({ ...clientForm, email: v })} />
                    <label>Voiceover voice
                      <select value={clientForm.voiceName} onChange={(e) => setClientForm({ ...clientForm, voiceName: e.target.value })}>
                        {GEMINI_VOICES.map((voice) => (
                          <option key={voice.name} value={voice.name}>{voice.name} — {voice.characteristic}</option>
                        ))}
                      </select>
                    </label>
                    <label>Visual style (scene images)
                      <select value={clientForm.visualStyle} onChange={(e) => setClientForm({ ...clientForm, visualStyle: e.target.value })}>
                        {Object.entries(VISUAL_STYLES).map(([key, style]) => (
                          <option key={key} value={key}>{style.label}</option>
                        ))}
                      </select>
                    </label>
                    <label>Plan
                      <select value={clientForm.plan} onChange={(e) => setClientForm({ ...clientForm, plan: e.target.value })}>
                        {Object.entries(PLANS).map(([key, plan]) => (
                          <option key={key} value={key}>{plan.label} — {money(plan.price)}/mo · {plan.quota} videos</option>
                        ))}
                      </select>
                    </label>
                    <label>Status
                      <select value={clientForm.status} onChange={(e) => setClientForm({ ...clientForm, status: e.target.value })}>
                        <option value="active">Active</option>
                        <option value="prospect">Prospect</option>
                        <option value="paused">Paused</option>
                      </select>
                    </label>
                  </div>
                  <label className="check">
                    <input type="checkbox" checked={clientForm.founding}
                      onChange={(e) => setClientForm({ ...clientForm, founding: e.target.checked })} />
                    Founding client ($350/mo, setup waived)
                  </label>
                  <div>
                    <button className="btn btn-primary" disabled={busy}>Add client</button>
                  </div>
                </form>
              )}
              {clients.length === 0 && !showClientForm && (
                <section className="panel empty-state">
                  <span className="brand-mark"><PlayIcon size={24} /></span>
                  <h2>No clients yet</h2>
                  <p>Add your first creator client to start their hands-off publishing pipeline.</p>
                  <button className="btn btn-primary" onClick={() => setShowClientForm(true)}>+ Add your first client</button>
                </section>
              )}
              <div className="client-grid">
                {clients.map((client) => {
                  const used = quotaUsed(client.id, videos);
                  return (
                    <article className="panel client-card" key={client.id}>
                      <div className="client-head">
                        <span className="channel">{client.channelName || client.name}</span>
                        <span className={`badge ${client.status === "active" ? "mint" : ["prospect", "pending_payment", "past_due"].includes(client.status) ? "amber" : ""}`}>
                          {client.status === "pending_payment" ? "pending payment" : client.status.replace("_", " ")}
                        </span>
                      </div>
                      <p className="dim small">{client.name} · {client.niche || "No niche set"}</p>
                      <div className="badge-row">
                        <span className="badge red">{PLANS[client.plan]?.label}</span>
                        {client.founding && <span className="badge amber">Founding</span>}
                        <span className="badge mono">{money(client.monthlyPrice)}/mo</span>
                        <span className="badge mono">setup {money(client.setupFee)}</span>
                      </div>
                      <div className="progress">
                        <span style={{ width: `${Math.min(100, (used / client.quota) * 100)}%` }} />
                      </div>
                      <p className="dim small">
                        <span className="mono">{used}/{client.quota}</span> videos started this month
                      </p>
                      {client.notes && <p className="dim small">{client.notes}</p>}
                      <div className="badge-row">
                        <span className={`badge ${client.portalStatus === "active" ? "mint" : client.portalStatus === "invited" ? "amber" : ""}`}>
                          Portal: {client.portalStatus === "active" ? "active" : client.portalStatus === "invited" ? "invited" : "not invited"}
                        </span>
                        {client.emailVerified === false && (
                          <span className="badge amber">Email unverified</span>
                        )}
                        {client.status === "pending_payment" && client.emailVerified && (
                          <span className="badge">Preview — not subscribed</span>
                        )}
                        {(client.loginEmail || client.email) && (
                          <span className="dim small">{client.loginEmail || client.email}</span>
                        )}
                      </div>
                      <label className="dim small">Voiceover voice
                        <select
                          value={client.voiceName || "Kore"}
                          disabled={busy}
                          onChange={(e) => act(`/api/clients/${client.id}`, {
                            method: "PATCH", body: JSON.stringify({ voiceName: e.target.value }),
                          })}
                        >
                          {GEMINI_VOICES.map((voice) => (
                            <option key={voice.name} value={voice.name}>{voice.name} — {voice.characteristic}</option>
                          ))}
                        </select>
                      </label>
                      <label className="dim small">Visual style (scene images)
                        <select
                          value={client.visualStyle || "cinematic"}
                          disabled={busy}
                          onChange={(e) => act(`/api/clients/${client.id}`, {
                            method: "PATCH", body: JSON.stringify({ visualStyle: e.target.value }),
                          })}
                        >
                          {Object.entries(VISUAL_STYLES).map(([key, style]) => (
                            <option key={key} value={key}>{style.label}</option>
                          ))}
                        </select>
                      </label>
                      {inviteLinks[client.id] && (
                        <div className="invite-box">
                          <p className="dim small">
                            Send this invite link to the creator — shown once, expires in 7 days:
                          </p>
                          <input readOnly value={inviteLinks[client.id]} onFocus={(e) => e.target.select()} />
                          <button
                            className="btn btn-ghost btn-sm"
                            onClick={async () => {
                              await navigator.clipboard.writeText(inviteLinks[client.id]).catch(() => {});
                              setCopiedId(client.id);
                            }}
                          >
                            {copiedId === client.id ? "Copied ✓" : "Copy invite link"}
                          </button>
                        </div>
                      )}
                      {client.status !== "active" && (
                        <p className="dim small">
                          This client is {client.status.replace("_", " ")} — the engine will not
                          produce videos for them. Paying subscribers activate
                          automatically via the Polar webhook — you never grant
                          access. “Activate for testing” is pre-launch testing
                          only: it switches them on manually with no payment,
                          e.g. to test your own signup before Polar is live.
                        </p>
                      )}
                      <div className="card-actions">
                        <button
                          className="btn btn-ghost btn-sm"
                          onClick={() => {
                            setVideoForm((form) => ({ ...form, clientId: client.id }));
                            setShowVideoForm(true);
                            setTab("Pipeline");
                          }}
                        >
                          + Generate video
                        </button>
                        {client.status === "active" ? (
                          <button
                            className="btn btn-ghost btn-sm"
                            disabled={busy}
                            onClick={() => {
                              if (window.confirm(`Deactivate ${client.channelName || client.name}? The engine stops producing videos for them (status: paused).`)) {
                                act(`/api/clients/${client.id}`, {
                                  method: "PATCH", body: JSON.stringify({ status: "paused" }),
                                });
                              }
                            }}
                          >
                            Deactivate
                          </button>
                        ) : (
                          <button
                            className="btn btn-primary btn-sm"
                            disabled={busy}
                            onClick={() => {
                              if (window.confirm(`Activate ${client.channelName || client.name} for testing? Testing only — paying subscribers activate automatically. No payment is taken and no subscription is created.`)) {
                                act(`/api/clients/${client.id}`, {
                                  method: "PATCH", body: JSON.stringify({ status: "active" }),
                                });
                              }
                            }}
                          >
                            Activate for testing
                          </button>
                        )}
                        <button
                          className="btn btn-primary btn-sm"
                          disabled={busy || !(client.loginEmail || client.email)}
                          title={client.loginEmail || client.email ? "" : "Add the client's email first"}
                          onClick={() => inviteCreator(client)}
                        >
                          {client.portalStatus === "not_invited" ? "Invite creator" : "Reset invite"}
                        </button>
                      </div>
                      {!(client.loginEmail || client.email) && (
                        <p className="dim small">Add the client's email to invite them to their creator dashboard.</p>
                      )}
                    </article>
                  );
                })}
              </div>
            </>
          )}

          {tab === "Revenue" && (
            <>
              <section className="panel">
                <p className="hero-label">Monthly recurring revenue</p>
                <p className="hero-mrr">{money(summary.mrr)}<span className="per">/mo</span></p>
                <div className="hero-meta">
                  <span className="hero-pct">{summary.mrrPct}%</span>
                  <span className="dim">
                    {toGoal > 0
                      ? <><span className="mono">{money(toGoal)}</span> to the {money(summary.mrrGoal)}/month goal</>
                      : "Goal reached — keep it compounding"}
                  </span>
                </div>
                <div className="progress"><span style={{ width: `${summary.mrrPct}%` }} /></div>
              </section>

              <div className="plan-grid">
                {Object.entries(PLANS).map(([key, plan]) => (
                  <article className={`panel plan-card ${key === "growth" ? "featured" : ""}`} key={key}>
                    <div className="badge-row" style={{ marginBottom: "0.6rem" }}>
                      <span className={`badge ${key === "growth" ? "red" : ""}`}>{plan.label}</span>
                      {key === "growth" && <span className="badge amber">Flagship</span>}
                    </div>
                    <p className="plan-price">{money(plan.price)}<span className="per">/mo</span></p>
                    <p style={{ marginTop: "0.5rem" }}>
                      <span className="mono">{plan.quota}</span> videos/month ·{" "}
                      <span className="mono">{money(Math.round(plan.price / plan.quota))}</span> per video
                    </p>
                    <p className="dim small" style={{ marginTop: "0.3rem" }}>
                      Setup <span className="mono">{money(SETUP_FEE)}</span> one time
                    </p>
                  </article>
                ))}
              </div>

              <section className="panel">
                <h2>Founding offer</h2>
                <p className="dim" style={{ marginTop: "0.5rem" }}>
                  First <span className="mono">{FOUNDING_LIMIT}</span> clients on Growth at{" "}
                  <span className="mono">$350/mo</span> for 3 months, setup waived.{" "}
                  <span className="mono">{summary.foundingUsed}/{FOUNDING_LIMIT}</span> spots taken.
                </p>
                <div className="founding-steps">
                  {Array.from({ length: FOUNDING_LIMIT }, (_, i) => (
                    <span className="founding-step" key={i}>
                      <span className="step-circle" style={i < summary.foundingUsed ? undefined : { background: "var(--surface2)", color: "var(--dim)" }}>
                        {i + 1}
                      </span>
                      {i < summary.foundingUsed ? "Taken" : "Open"}
                    </span>
                  ))}
                </div>
                <p className="dim small" style={{ marginTop: "0.9rem" }}>
                  Path to goal: 2 Growth clients, 1 Scale client, or 3 founding clients.
                  Guarantee output and schedule — never views or subscribers.
                </p>
              </section>

              <section className="panel">
                <h2>Subscriptions</h2>
                {clients.length === 0 && <p className="dim" style={{ marginTop: "0.6rem" }}>No subscriptions yet.</p>}
                {clients.map((client) => (
                  <div className="list-row" key={client.id}>
                    <div>
                      <strong>{client.channelName || client.name}</strong>
                      <p className="dim small">
                        {PLANS[client.plan]?.label}{client.founding ? " · founding" : ""} · {client.status}
                      </p>
                    </div>
                    <span className="mono" style={{ fontWeight: 700 }}>{money(client.monthlyPrice)}/mo</span>
                  </div>
                ))}
              </section>
            </>
          )}

          {tab === "Settings" && (
            <>
              <div className="integration-grid">
                <Integration
                  name="Automation engine"
                  badge={ai.connected || ai.pexelsConfigured
                    ? <span className="badge mint">{`Script + Voiceover + Keywords AI · Gemini · Images: ${ai.imageLabel || "Mock"} · Editing: FFmpeg MP4`}</span>
                    : <span className="badge amber">Mock providers</span>}
                  detail={ai.connected
                    ? `Idea, script, voiceover, and keywords/captions stages call Gemini (${ai.model} + ${ai.ttsModel || "TTS"}): real long-form and Shorts scripts, spoken voiceover in each client's chosen voice, plus an SEO package (title, description with chapters, tags, pinned comment, thumbnail text, SRT captions). Scene images use ${ai.imageProvider === "pexels" ? "free Pexels stock photos (photographer credit shown in the gallery)" : ai.imageProvider === "gemini" ? "Gemini generation — billing required, no free tier; quota-0 falls back to Pexels/mock" : "labeled mock placeholders until a free PEXELS_API_KEY is added"}. Editing assembles a real MP4 with FFmpeg — Ken Burns scenes, crossfades, burned captions, voiceover audio; Shorts render in-serverless, long-form queues for the worker host (npm run worker) past the 60s limit. Video generation and publish are still mock — nothing uploads to YouTube yet. Trigger with Run engine now, daily Vercel Cron, or npm run worker.`
                    : "Postgres job queue with atomic claims, multi-stage hands-off passes (no approval pause by default), and 3-attempt retries. Idea, script, voiceover, and keywords/captions are mock ($0, labeled) until GEMINI_API_KEY is added in Vercel (free key from Google AI Studio); scene images use free Pexels stock photos once PEXELS_API_KEY is added (Gemini image models have no free tier); editing assembles a labeled mock-preview MP4 with FFmpeg; video generation/publish stay mock and nothing uploads to YouTube yet."}
                />
                <Integration
                  name="Media storage"
                  badge={ai.mediaStorage?.configured
                    ? <span className="badge mint">Configured</span>
                    : <span className="badge amber">Not configured</span>}
                  detail={ai.mediaStorage?.configured
                    ? `Voiceover audio and scene images are stored in the private Supabase Storage bucket "${ai.mediaStorage.bucket}" and served only through the authenticated media route — never a public URL.`
                    : "Voiceover audio and scene images fall back to the database for small files (Shorts/mock scenes) only; long-form media needs SUPABASE_SERVICE_ROLE_KEY in Vercel (Supabase → Settings → API → service_role secret) so files land in a private storage bucket."}
                />
                <Integration
                  name="Scene images"
                  badge={ai.imageProvider === "pexels"
                    ? <span className="badge mint">Stock · Pexels</span>
                    : ai.imageProvider === "gemini"
                      ? <span className="badge mint">Real AI · Gemini images</span>
                      : <span className="badge amber">Mock scene images</span>}
                  detail={ai.imageProvider === "pexels"
                    ? `Free Pexels stock photos per scene (IMAGE_PROVIDER=${ai.imageProviderRequested || "auto"}), stored in the private media bucket with photographer credit in the gallery. Free limits: 200 searches/hour, 20,000/month. Set IMAGE_PROVIDER=gemini in Vercel to use paid Gemini image generation instead.`
                    : ai.imageProvider === "gemini"
                      ? "Gemini image generation (IMAGE_PROVIDER=gemini or no Pexels key). Image models have no free tier — quota-0 responses fall back to Pexels stock when PEXELS_API_KEY is set, else labeled mock placeholders."
                      : "Labeled mock placeholders. Add a free PEXELS_API_KEY in Vercel (pexels.com/api → Get started) for real stock scene photos at no cost, or enable Gemini billing and set IMAGE_PROVIDER=gemini for generated images."}
                />
                <Integration
                  name="GitHub"
                  badge={<span className="badge mint">Connected</span>}
                  detail="Code lives in georgekoncept-cmyk/youtube-automation-saas and auto-deploys to Vercel on every push."
                />
                <article className="panel integration-card">
                  <div className="integration-head">
                    <strong>Email sending</strong>
                    {emailStatus?.configured
                      ? <span className="badge mint">Configured</span>
                      : <span className="badge amber">Not configured</span>}
                  </div>
                  <p className="dim small">
                    Provider: {emailStatus?.provider || "none"} · Sender:{" "}
                    {emailStatus?.senderEmail
                      ? `${emailStatus.senderName || "Studio"} <${emailStatus.senderEmail}>`
                      : "not set"}
                  </p>
                  <p className="dim small">
                    Last send: {emailStatus?.lastResult
                      ? `${emailStatus.lastResult}${emailStatus.lastAttemptAt
                          ? ` · ${new Date(emailStatus.lastAttemptAt).toLocaleString()}`
                          : ""}`
                      : "no attempt recorded yet"}
                  </p>
                  {emailStatus?.lastError && (
                    <p className="dim small">Last error: {emailStatus.lastError}</p>
                  )}
                  <p className="dim small">
                    If Brevo rejects sends, check: the sender address is verified
                    in Brevo (Settings → Senders), EMAIL_FROM_EMAIL in Vercel
                    matches that verified address exactly, and BREVO_API_KEY is a
                    transactional API key (starts with xkeysib-), not an SMTP key.
                    After changing Vercel variables, redeploy.
                  </p>
                  <div className="card-actions" style={{ flexWrap: "wrap" }}>
                    <input
                      type="email"
                      value={emailTestTo}
                      onChange={(event) => setEmailTestTo(event.target.value)}
                      placeholder="Send test email to…"
                      aria-label="Test email recipient"
                      style={{ flex: "1 1 12rem" }}
                    />
                    <button
                      className="btn btn-ghost btn-sm"
                      disabled={emailTestBusy || !emailTestTo.trim()}
                      onClick={sendTestEmail}
                    >
                      {emailTestBusy ? "Sending…" : "Send test email"}
                    </button>
                  </div>
                  {emailTestResult && (
                    <p className="dim small">
                      {emailTestResult.sent
                        ? `Test email sent via ${emailTestResult.provider || "provider"} to ${emailTestResult.to}.`
                        : emailTestResult.configured === false
                          ? "Email sending is not configured yet — no test email was sent."
                          : `Test email failed${emailTestResult.providerError
                            ? `: ${[
                              emailTestResult.providerError.status
                                ? `HTTP ${emailTestResult.providerError.status}` : null,
                              emailTestResult.providerError.code,
                              emailTestResult.providerError.message,
                            ].filter(Boolean).join(" · ")}`
                            : emailTestResult.error ? `: ${emailTestResult.error}` : "."}`}
                    </p>
                  )}
                  <p className="dim small">
                    If the test says sent but nothing arrives, check spam/promotions
                    and Brevo → Transactional → Logs for the delivery status.
                  </p>
                </article>
                <Integration
                  name="YouTube"
                  badge={<span className="badge">Not connected</span>}
                  detail="Client channels will connect with OAuth consent for upload/schedule. Never a client's password."
                />
                <Integration
                  name="Polar"
                  badge={<span className="badge">Merchant of record</span>}
                  detail="USD subscriptions worldwide for Launch, Growth, Scale, founding pricing, and setup fees. Set POLAR_ACCESS_TOKEN and POLAR_WEBHOOK_SECRET in Vercel to switch checkout on."
                />
                <Integration
                  name="Database"
                  badge={mode === "postgres"
                    ? <span className="badge mint">Supabase Postgres connected</span>
                    : <span className="badge amber">Demo data (in memory)</span>}
                  detail={mode === "postgres"
                    ? "Clients, videos, jobs, and activity persist in Supabase Postgres."
                    : "Set DATABASE_URL and run npm run db:migrate to persist real records."}
                />
                <article className="panel integration-card">
                  <div className="integration-head"><strong>Profile &amp; defaults</strong></div>
                  <p className="dim small">
                    Studio: George's dashboard · Goal <span className="mono">$1,000/mo</span> ·
                    Setup fee <span className="mono">{money(SETUP_FEE)}</span> (waived for founding clients).
                  </p>
                  <p className="dim small">
                    Secrets (<code>DATABASE_URL</code>, <code>ADMIN_PASSWORD</code>, <code>AUTH_SECRET</code>)
                    live in Vercel environment settings only — never in GitHub.
                  </p>
                  <div className="card-actions">
                    <button
                      className="btn btn-ghost btn-sm"
                      onClick={async () => {
                        await fetch("/api/auth", { method: "DELETE" });
                        window.location.href = "/login";
                      }}
                    >
                      Log out
                    </button>
                  </div>
                </article>
              </div>
            </>
          )}
        </main>
      </div>

      <nav className="bottom-nav" aria-label="Dashboard sections">
        {NAV.map((item) => (
          <button
            key={item.id}
            className={tab === item.id ? "bottom-item active" : "bottom-item"}
            onClick={() => setTab(item.id)}
          >
            <Icon name={item.icon} size={20} />
            {item.id}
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
          className={
            stage === "published" ? "published" : i < index ? "done" : i === index ? "current" : ""
          }
        />
      ))}
    </div>
  );
}

function VideoCard({ video, client, busy, onMove, onApprove, onSelectThumbnail, onRetry }) {
  const index = STAGES.indexOf(video.stage);
  return (
    <article className="panel video-card">
      <p className="title">{videoDisplayTitle(video)}</p>
      <p className="video-meta">
        {client?.channelName || client?.name || "Client"}
        {video.keyword ? ` · ${video.keyword}` : ""}
        {video.topicDirection ? ` · direction: ${video.topicDirection}` : ""}
      </p>
      <div className="badge-row">
        <span className={`badge ${video.stage === "published" ? "mint" : ""}`}>{STAGE_LABELS[video.stage]}</span>
        <span className="badge">{VIDEO_FORMATS[video.format || "long"]?.label || "Long-form"}</span>
        <ProviderBadge video={video} />
        {video.approvalStatus === "pending" && <span className="badge amber">Creator review waiting (optional)</span>}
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
      {(video.jobStatus === "failed" || retryLabel(video)) && onRetry && (
        <div className="card-actions" style={{ marginTop: "0.5rem" }}>
          <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => onRetry(video)}>
            Retry this stage
          </button>
          <span className="dim small">Requeues the job — then click Run engine now.</span>
        </div>
      )}
      <VoiceoverPlayer video={video} />
      <ImageGallery video={video} busy={busy} onSelectThumbnail={onSelectThumbnail} />
                    <RenderedVideoPlayer video={video} />
      <SeoPackage video={video} />
      <div className="card-actions">
        <button
          className="btn btn-ghost btn-sm"
          disabled={busy || index === 0}
          onClick={() => onMove(video, STAGES[index - 1])}
        >
          ← Back
        </button>
        {video.approvalStatus === "pending" ? (
          <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => onApprove(video)}>
            Approve &amp; send to voiceover
          </button>
        ) : (
          <button
            className="btn btn-ghost btn-sm"
            disabled={busy || index === STAGES.length - 1
              || (isPlaceholderVideoTitle(video.title) && isPlaceholderVideoTitle(video.ideaTitle))}
            title={isPlaceholderVideoTitle(video.title)
              ? "Run the engine first — the AI must generate the idea and title"
              : undefined}
            onClick={() => onMove(video, STAGES[index + 1])}
          >
            Next →
          </button>
        )}
      </div>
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
    return <p className="dim small">Script not generated yet — run the engine to create it.</p>;
  }
  return (
    <>
      {video.ideaTitle && <p className="dim small"><strong>Title:</strong> {video.ideaTitle}</p>}
      {(video.titleOptions || []).length > 1 && (
        <p className="dim small">Title options: {video.titleOptions.join(" · ")}</p>
      )}
      {video.hook && <p className="dim small"><strong>Hook:</strong> {video.hook}</p>}
      {(video.outline || []).length > 0 && (
        <ul className="script-outline">
          {video.outline.map((item, i) => <li key={i}>{item}</li>)}
        </ul>
      )}
      {video.scriptText && <div className="script-text">{video.scriptText}</div>}
      {video.scriptTokens ? (
        <p className="dim small">Tokens: <span className="mono">{video.scriptTokens}</span> · cost recorded ${Number(video.scriptCostUsd || 0).toFixed(4)} (free tier)</p>
      ) : null}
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
    queued: "Job queued", running: "Job running",
    paused_approval: "Job paused — optional creator review", failed: "Job failed",
    done: "Job done", cancelled: "Job cancelled",
  };
  const tone = video.jobStatus === "done" ? "mint"
    : video.jobStatus === "failed" ? "red"
    : video.jobStatus === "paused_approval" ? "amber" : "";
  const retry = retryLabel(video);
  return (
    <span className={`badge ${retry ? "amber" : tone}`} title={video.jobError || undefined}>
      {retry || labels[video.jobStatus] || video.jobStatus}
      {video.jobAttempts > 0 ? ` · attempt ${video.jobAttempts}` : ""}
      {video.jobTransientAttempts > 0 ? ` · transient retry ${video.jobTransientAttempts}` : ""}
    </span>
  );
}

function Field({ label, value, onChange, type = "text", required = false, placeholder = undefined }) {
  return (
    <label>
      {label}
      <input type={type} value={value} required={required} placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)} />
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
    users: <><circle cx="9" cy="8.5" r="3.5" /><path d="M3.5 19.5c.6-3 2.8-4.5 5.5-4.5s4.9 1.5 5.5 4.5M16 5.6a3.5 3.5 0 0 1 0 5.8M17.8 15.3c1.5.7 2.4 2 2.7 4.2" /></>,
    dollar: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7v10M15 9.2c-.6-.8-1.7-1.2-3-1.2-1.7 0-3 .9-3 2.1 0 2.9 6.2 1.5 6.2 4 0 1.2-1.4 2.1-3.2 2.1-1.4 0-2.6-.5-3.2-1.4" /></>,
    sliders: <path d="M5 7h9M18 7h1M5 12h3M12 12h7M5 17h11M20 17h-1M16 5v4M10 10v4M18 15v4" />,
    zap: <path d="M13 2.5 4.5 13.5H11L9.8 21.5 18.5 10H12l1-7.5z" />,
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
