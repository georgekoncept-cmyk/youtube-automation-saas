"use client";

import { useEffect, useState } from "react";

export default function LoginPage() {
  const [mode, setMode] = useState("loading");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch("/api/auth")
      .then((r) => r.json())
      .then((data) => {
        if (data.authenticated) window.location.href = "/";
        else setMode(data.mode);
      })
      .catch(() => setMode("demo"));
  }, []);

  async function submit(body) {
    setBusy(true);
    setError("");
    const response = await fetch("/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    setBusy(false);
    if (response.ok) window.location.href = "/";
    else setError(data.error || "Login failed.");
  }

  return (
    <main className="login-shell">
      <section className="login-card">
        <p className="eyebrow">YouTube Automation SaaS</p>
        <h1>Admin login</h1>
        <p className="muted">
          Manage clients, the 8-stage video pipeline, approvals, and revenue toward
          $1,000/month.
        </p>

        {mode === "loading" && <p className="muted">Checking setup…</p>}

        {mode === "setup-required" && (
          <div className="notice">
            <strong>Setup required.</strong> Set <code>ADMIN_PASSWORD</code> and{" "}
            <code>AUTH_SECRET</code> in the deployment environment, then redeploy.
            The dashboard stays locked until then.
          </div>
        )}

        {mode === "configured" && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              submit({ password });
            }}
          >
            <label>
              Admin password
              <input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="current-password"
                required
              />
            </label>
            <button className="primary" disabled={busy} type="submit">
              {busy ? "Signing in…" : "Sign in"}
            </button>
          </form>
        )}

        {mode === "demo" && (
          <>
            <div className="notice">
              <strong>Local demo mode.</strong> No <code>ADMIN_PASSWORD</code> is set,
              so this entry is for local development only and uses labeled demo data.
            </div>
            <button className="primary" disabled={busy} onClick={() => submit({ demo: true })}>
              {busy ? "Opening…" : "Enter demo dashboard"}
            </button>
          </>
        )}

        {error && <p className="error">{error}</p>}
      </section>
    </main>
  );
}
