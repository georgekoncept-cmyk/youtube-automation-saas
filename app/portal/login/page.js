"use client";

import { useState } from "react";

export default function PortalLoginPage() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const response = await fetch("/api/portal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    const data = await response.json().catch(() => ({}));
    setBusy(false);
    if (response.ok) window.location.href = data.next || "/portal";
    else setError(data.error || "Login failed.");
  }

  return (
    <main className="login-shell">
      <section className="login-card panel">
        <span className="brand-mark">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M8 5.5v13l11-6.5-11-6.5z" fill="#fff" />
          </svg>
        </span>
        <p className="hero-label">Creator dashboard</p>
        <h1>Welcome back</h1>
        <p className="dim">
          See your videos move from idea to published, approve scripts, and
          check your schedule — hands-off.
        </p>
        <form onSubmit={submit}>
          <label>
            Email
            <input
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              autoComplete="email"
              required
            />
          </label>
          <label>
            Password
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              required
            />
          </label>
          <button className="btn btn-primary" disabled={busy} type="submit">
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </form>
        {error && <p className="error">{error}</p>}
        <p className="dim small" style={{ marginTop: "1rem" }}>
          New here? <a href="/signup?plan=growth">Create your account</a> —
          or use the invite link your studio sent you to set your password.
        </p>
      </section>
    </main>
  );
}
