"use client";

import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import { PLANS, SETUP_FEE, FOUNDING_PRICE } from "../../lib/domain.js";

const money = (value) => `$${Number(value).toLocaleString()}`;

function SignupForm() {
  const params = useSearchParams();
  const initialPlan = ["launch", "growth", "scale"].includes(params.get("plan"))
    ? params.get("plan") : "growth";
  const [form, setForm] = useState({
    name: "", email: "", password: "", channelName: "", channelUrl: "",
    niche: "", plan: initialPlan, founding: false,
  });
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const plan = PLANS[form.plan];
  const founding = form.founding && form.plan === "growth";

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    const response = await fetch("/api/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(form),
    });
    const data = await response.json().catch(() => ({}));
    setBusy(false);
    if (!response.ok) {
      setError(data.error || "Signup failed. Please try again.");
      return;
    }
    if (data.checkoutUrl) {
      window.location.href = data.checkoutUrl;
      return;
    }
    setNotice(
      data.message
      || "Account created. Payments are not connected yet, so your dashboard stays locked until checkout is available — log in to your creator dashboard to complete payment later.",
    );
  }

  return (
    <main className="login-shell">
      <section className="login-card panel" style={{ width: "min(560px, 100%)" }}>
        <span className="brand-mark">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M8 5.5v13l11-6.5-11-6.5z" fill="#fff" />
          </svg>
        </span>
        <p className="hero-label">Get started</p>
        <h1>Create your account</h1>
        <p className="dim">
          Choose a plan and subscribe — your creator dashboard unlocks as
          soon as payment is confirmed. No card details are collected on
          this site; checkout is handled by Stripe.
        </p>
        <form onSubmit={submit}>
          <div className="form-grid">
            <label>Your name
              <input value={form.name} required autoComplete="name"
                onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </label>
            <label>Email
              <input type="email" value={form.email} required autoComplete="email"
                onChange={(e) => setForm({ ...form, email: e.target.value })} />
            </label>
            <label>Password
              <input type="password" value={form.password} required minLength={8}
                autoComplete="new-password"
                onChange={(e) => setForm({ ...form, password: e.target.value })} />
            </label>
            <label>Channel name
              <input value={form.channelName} required
                onChange={(e) => setForm({ ...form, channelName: e.target.value })} />
            </label>
            <label>Channel URL (optional)
              <input value={form.channelUrl} placeholder="https://youtube.com/@yourchannel"
                onChange={(e) => setForm({ ...form, channelUrl: e.target.value })} />
            </label>
            <label>Niche
              <input value={form.niche} placeholder="e.g. Personal finance"
                onChange={(e) => setForm({ ...form, niche: e.target.value })} />
            </label>
          </div>
          <label>Plan
            <select value={form.plan}
              onChange={(e) => setForm({ ...form, plan: e.target.value, founding: e.target.value === "growth" ? form.founding : false })}>
              {Object.entries(PLANS).map(([key, p]) => (
                <option key={key} value={key}>
                  {p.label} — {money(p.price)}/mo · {p.quota} videos/mo
                </option>
              ))}
            </select>
          </label>
          {form.plan === "growth" && (
            <label className="check">
              <input type="checkbox" checked={form.founding}
                onChange={(e) => setForm({ ...form, founding: e.target.checked })} />
              Founding offer: {money(FOUNDING_PRICE)}/mo for 3 months, setup
              waived (first 3 clients, if a spot remains)
            </label>
          )}
          <div className="invite-box">
            <p className="small">
              <strong>{plan.label}</strong> · {plan.quota} videos/mo ·{" "}
              <span className="mono">
                {money(founding ? FOUNDING_PRICE : plan.price)}/mo
              </span>
              {founding
                ? ` for 3 months, then ${money(plan.price)}/mo · setup waived`
                : ` + ${money(SETUP_FEE)} one-time setup`}
            </p>
            <p className="dim small">
              We guarantee consistent publishing work, never views or subscribers.
            </p>
          </div>
          <button className="btn btn-primary" disabled={busy} type="submit">
            {busy ? "Creating account…" : "Create account & subscribe"}
          </button>
        </form>
        {error && <p className="error">{error}</p>}
        {notice && (
          <div className="notice" style={{ marginTop: "1rem" }}>
            {notice}{" "}
            <a href="/portal/login"><strong>Go to creator login</strong></a>
          </div>
        )}
        <p className="dim small" style={{ marginTop: "1rem" }}>
          Already have an account? <a href="/portal/login">Creator login</a>
        </p>
      </section>
    </main>
  );
}

export default function SignupPage() {
  return (
    <Suspense fallback={<main className="login-shell"><p className="dim">Loading…</p></main>}>
      <SignupForm />
    </Suspense>
  );
}
