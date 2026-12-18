"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  FOUNDING_LIMIT,
  PLANS,
  SETUP_FEE,
  STAGES,
  STAGE_LABELS,
  quotaUsed,
} from "../lib/domain.js";

const TABS = ["Overview", "Clients", "Pipeline", "Approvals", "Plans", "Settings"];
const money = (value) => `$${Number(value || 0).toLocaleString()}`;

export default function Dashboard() {
  const [tab, setTab] = useState("Overview");
  const [state, setState] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [clientForm, setClientForm] = useState({
    name: "", channelName: "", niche: "", email: "", plan: "growth",
    status: "active", founding: false,
  });
  const [videoForm, setVideoForm] = useState({
    clientId: "", title: "", keyword: "", scheduledDate: "",
  });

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
      <main className="shell">
        <p className="muted">{error || "Loading dashboard…"}</p>
      </main>
    );
  }

  const { clients, videos, summary, mode } = state;
  const pending = videos.filter((v) => v.approvalStatus === "pending");
  const upcoming = videos
    .filter((v) => v.stage !== "published" && v.scheduledDate)
    .sort((a, b) => a.scheduledDate.localeCompare(b.scheduledDate))
    .slice(0, 6);

  return (
    <main className="shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">Hands-off channel system</p>
          <h1>YouTube Automation</h1>
        </div>
        <div className="top-actions">
          <span className={`badge ${mode === "postgres" ? "ok" : "warn"}`}>
            {mode === "postgres" ? "Postgres connected" : "Demo data — no DATABASE_URL"}
          </span>
          <button
            onClick={async () => {
              await fetch("/api/auth", { method: "DELETE" });
              window.location.href = "/login";
            }}
          >
            Log out
          </button>
        </div>
      </header>

      {mode === "demo" && (
        <div className="notice">
          <strong>Demo mode:</strong> clients and revenue below are sample data in memory.
          Set <code>DATABASE_URL</code> and run <code>npm run db:migrate</code> for real records.
        </div>
      )}
      {error && <p className="error">{error}</p>}

      <nav className="tabs" aria-label="Dashboard sections">
        {TABS.map((name) => (
          <button
            key={name}
            className={tab === name ? "tab active" : "tab"}
            onClick={() => setTab(name)}
          >
            {name}
            {name === "Approvals" && pending.length > 0 ? ` (${pending.length})` : ""}
          </button>
        ))}
      </nav>

      {tab === "Overview" && (
        <section>
          <div className="hero card">
            <div>
              <p className="eyebrow">Monthly recurring revenue</p>
              <p className="big">{money(summary.mrr)} <span>/ {money(summary.mrrGoal)} goal</span></p>
              <div className="progress"><span style={{ width: `${summary.mrrPct}%` }} /></div>
              <p className="muted">{summary.mrrPct}% of the $1,000/month goal</p>
            </div>
            <div className="hero-note">
              Founding spots: <strong>{summary.foundingUsed}/{FOUNDING_LIMIT}</strong> used
              <br />Setup fee {money(SETUP_FEE)} (waived for founding clients)
            </div>
          </div>
          <div className="grid stats">
            <Stat label="Active clients" value={summary.activeClients} />
            <Stat label="Published this month" value={summary.publishedThisMonth} />
            <Stat label="Approvals waiting" value={summary.approvalsWaiting} />
            <Stat label="Upcoming publishes" value={summary.upcomingPublishes} />
          </div>
          <div className="card">
            <h2>Upcoming publishes</h2>
            {upcoming.length === 0 && <p className="muted">Nothing scheduled yet.</p>}
            {upcoming.map((video) => (
              <div className="row" key={video.id}>
                <div>
                  <strong>{video.title}</strong>
                  <p className="muted">{clientById.get(String(video.clientId))?.channelName || "Client"} · {STAGE_LABELS[video.stage]}</p>
                </div>
                <span className="badge">{video.scheduledDate}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {tab === "Clients" && (
        <section className="split">
          <div>
            <h2>Clients & channels</h2>
            <div className="grid">
              {clients.map((client) => {
                const used = quotaUsed(client.id, videos);
                return (
                  <article className="card" key={client.id}>
                    <div className="row">
                      <strong>{client.channelName || client.name}</strong>
                      <span className="badge">{client.status}</span>
                    </div>
                    <p className="muted">{client.name} · {client.niche || "No niche set"}</p>
                    <p>
                      {PLANS[client.plan]?.label} · {money(client.monthlyPrice)}/mo
                      {client.founding ? " · founding" : ""} · setup {money(client.setupFee)}
                    </p>
                    <div className="progress"><span style={{ width: `${Math.min(100, (used / client.quota) * 100)}%` }} /></div>
                    <p className="muted">{used}/{client.quota} videos started this month</p>
                    {client.notes && <p className="muted">{client.notes}</p>}
                  </article>
                );
              })}
            </div>
          </div>
          <form
            className="card form"
            onSubmit={(event) => {
              event.preventDefault();
              act("/api/clients", { method: "POST", body: JSON.stringify(clientForm) });
              setClientForm({ name: "", channelName: "", niche: "", email: "", plan: "growth", status: "active", founding: false });
            }}
          >
            <h2>Add client</h2>
            <Field label="Client name" value={clientForm.name} onChange={(v) => setClientForm({ ...clientForm, name: v })} required />
            <Field label="Channel name" value={clientForm.channelName} onChange={(v) => setClientForm({ ...clientForm, channelName: v })} />
            <Field label="Niche" value={clientForm.niche} onChange={(v) => setClientForm({ ...clientForm, niche: v })} />
            <Field label="Email" type="email" value={clientForm.email} onChange={(v) => setClientForm({ ...clientForm, email: v })} />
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
            <label className="check">
              <input type="checkbox" checked={clientForm.founding}
                onChange={(e) => setClientForm({ ...clientForm, founding: e.target.checked })} />
              Founding client ($350/mo, setup waived)
            </label>
            <button className="primary" disabled={busy}>Add client</button>
          </form>
        </section>
      )}

      {tab === "Pipeline" && (
        <section>
          <form
            className="card form inline-form"
            onSubmit={(event) => {
              event.preventDefault();
              act("/api/videos", { method: "POST", body: JSON.stringify(videoForm) });
              setVideoForm({ ...videoForm, title: "", keyword: "", scheduledDate: "" });
            }}
          >
            <h2>Add video</h2>
            <label>Client
              <select value={videoForm.clientId} onChange={(e) => setVideoForm({ ...videoForm, clientId: e.target.value })} required>
                {clients.map((c) => <option key={c.id} value={c.id}>{c.channelName || c.name}</option>)}
              </select>
            </label>
            <Field label="Title / idea" value={videoForm.title} onChange={(v) => setVideoForm({ ...videoForm, title: v })} required />
            <Field label="Target keyword" value={videoForm.keyword} onChange={(v) => setVideoForm({ ...videoForm, keyword: v })} />
            <Field label="Publish date" type="date" value={videoForm.scheduledDate} onChange={(v) => setVideoForm({ ...videoForm, scheduledDate: v })} />
            <button className="primary" disabled={busy || clients.length === 0}>Add to pipeline</button>
          </form>

          <div className="pipeline">
            {STAGES.map((stage) => (
              <div className="column" key={stage}>
                <h3>{STAGE_LABELS[stage]}</h3>
                {videos.filter((v) => v.stage === stage).map((video) => (
                  <article className="mini-card" key={video.id}>
                    <strong>{video.title}</strong>
                    <p className="muted">
                      {clientById.get(String(video.clientId))?.channelName || "Client"}
                      {video.keyword ? ` · ${video.keyword}` : ""}
                    </p>
                    {video.scheduledDate && <p className="muted">Publishes {video.scheduledDate}</p>}
                    {video.approvalStatus === "pending" && <span className="badge warn">Approval waiting</span>}
                    <label className="move">Move to
                      <select
                        value={video.stage}
                        disabled={busy}
                        onChange={(e) => act(`/api/videos/${video.id}`, {
                          method: "PATCH",
                          body: JSON.stringify({ action: "move", stage: e.target.value }),
                        })}
                      >
                        {STAGES.map((s) => <option key={s} value={s}>{STAGE_LABELS[s]}</option>)}
                      </select>
                    </label>
                  </article>
                ))}
                {videos.every((v) => v.stage !== stage) && <p className="muted small">Empty</p>}
              </div>
            ))}
          </div>
        </section>
      )}

      {tab === "Approvals" && (
        <section>
          <h2>Approvals waiting</h2>
          {pending.length === 0 && <div className="card"><p className="muted">Nothing waiting. Approving a script moves it to voiceover.</p></div>}
          {pending.map((video) => (
            <article className="card row" key={video.id}>
              <div>
                <strong>{video.title}</strong>
                <p className="muted">
                  {clientById.get(String(video.clientId))?.channelName || "Client"} · {STAGE_LABELS[video.stage]}
                  {video.keyword ? ` · keyword: ${video.keyword}` : ""}
                </p>
                {video.notes && <p className="muted">{video.notes}</p>}
              </div>
              <button className="primary" disabled={busy}
                onClick={() => act(`/api/videos/${video.id}`, {
                  method: "PATCH", body: JSON.stringify({ action: "approve" }),
                })}>
                Approve script
              </button>
            </article>
          ))}
        </section>
      )}

      {tab === "Plans" && (
        <section>
          <h2>Plans & revenue</h2>
          <div className="grid three">
            {Object.entries(PLANS).map(([key, plan]) => (
              <article className={`card plan ${key === "growth" ? "featured" : ""}`} key={key}>
                <p className="eyebrow">{plan.label}{key === "growth" ? " · flagship" : ""}</p>
                <p className="big">{money(plan.price)}<span>/mo</span></p>
                <p>{plan.quota} videos/month · {money(Math.round(plan.price / plan.quota))} per video</p>
                <p className="muted">Setup {money(SETUP_FEE)} one time</p>
              </article>
            ))}
          </div>
          <div className="card">
            <h3>Path to $1,000/month</h3>
            <p>2 Growth clients = $1,000/mo · 1 Scale client = $1,000/mo · 3 founding clients at $350 = $1,050/mo.</p>
            <p className="muted">
              Current MRR {money(summary.mrr)} · founding spots {summary.foundingUsed}/{FOUNDING_LIMIT} used.
              Guarantee output and schedule, never views or subscribers.
            </p>
          </div>
        </section>
      )}

      {tab === "Settings" && (
        <section className="grid">
          <Integration name="Automation engine worker" status="In build — not connected yet"
            detail="Next milestone: queue + worker runs each video job through the 8 stages with retries and cost tracking. Stages move by hand until then." />
          <Integration name="YouTube" status="Not connected"
            detail="Client channels will connect with OAuth consent for upload/schedule. Never a client's password." />
          <Integration name="Stripe" status="Not connected"
            detail="Subscriptions for Launch, Growth, Scale, founding pricing, and setup fees." />
          <Integration name="Database" status={mode === "postgres" ? "Postgres connected" : "Demo data (in memory)"}
            detail={mode === "postgres"
              ? "Clients, videos, jobs, and activity persist in Postgres."
              : "Set DATABASE_URL and run npm run db:migrate to persist real records."} />
          <div className="card">
            <h3>Environment checklist</h3>
            <p className="muted">
              <code>DATABASE_URL</code>, <code>ADMIN_PASSWORD</code>, <code>AUTH_SECRET</code> are required
              for production. Provider, YouTube, and Stripe keys come in later milestones.
              Secrets live in environment settings only — never in GitHub.
            </p>
          </div>
        </section>
      )}
    </main>
  );
}

function Stat({ label, value }) {
  return (
    <div className="card stat">
      <p className="big">{value}</p>
      <p className="muted">{label}</p>
    </div>
  );
}

function Field({ label, value, onChange, type = "text", required = false }) {
  return (
    <label>
      {label}
      <input type={type} value={value} required={required}
        onChange={(event) => onChange(event.target.value)} />
    </label>
  );
}

function Integration({ name, status, detail }) {
  return (
    <article className="card">
      <div className="row"><strong>{name}</strong><span className="badge">{status}</span></div>
      <p className="muted">{detail}</p>
    </article>
  );
}
