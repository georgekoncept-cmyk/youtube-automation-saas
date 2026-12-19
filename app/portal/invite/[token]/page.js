"use client";

import { useState } from "react";
import { useParams } from "next/navigation";

export default function PortalInvitePage() {
  const params = useParams();
  const token = params?.token;
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event) {
    event.preventDefault();
    if (password !== confirm) {
      setError("Passwords do not match.");
      return;
    }
    setBusy(true);
    setError("");
    const response = await fetch("/api/portal/invite", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, password }),
    });
    const data = await response.json().catch(() => ({}));
    setBusy(false);
    if (response.ok) window.location.href = "/portal";
    else setError(data.error || "Could not accept this invite.");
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
        <h1>Set your password</h1>
        <p className="dim">
          You have been invited to your creator dashboard. Choose a password
          (at least 8 characters) and you are in. This link works once and
          expires in 7 days.
        </p>
        <form onSubmit={submit}>
          <label>
            New password
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="new-password"
              minLength={8}
              required
            />
          </label>
          <label>
            Confirm password
            <input
              type="password"
              value={confirm}
              onChange={(event) => setConfirm(event.target.value)}
              autoComplete="new-password"
              minLength={8}
              required
            />
          </label>
          <button className="btn btn-primary" disabled={busy} type="submit">
            {busy ? "Setting up…" : "Set password & open dashboard"}
          </button>
        </form>
        {error && <p className="error">{error}</p>}
      </section>
    </main>
  );
}
