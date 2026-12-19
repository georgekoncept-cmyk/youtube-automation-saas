"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// Email confirmation screen: creators enter the 6-digit code we emailed
// after signup, then land in their dashboard preview.
export default function VerifyEmailPage() {
  const [digits, setDigits] = useState(["", "", "", "", "", ""]);
  const [email, setEmail] = useState("");
  const [mode, setMode] = useState("");
  const [sendingConfigured, setSendingConfigured] = useState(true);
  const [demoCode, setDemoCode] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const inputs = useRef([]);

  const load = useCallback(async () => {
    const response = await fetch("/api/portal/state");
    if (response.status === 401) {
      window.location.href = "/portal/login";
      return;
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Could not load confirmation status.");
    if (!data.verification?.required) {
      window.location.href = "/portal";
      return;
    }
    setEmail(data.verification.email || "");
    setSendingConfigured(data.verification.emailSendingConfigured !== false);
    setMode(data.mode || "");
    if (data.mode === "demo") {
      try {
        setDemoCode(sessionStorage.getItem("demoVerificationCode") || "");
      } catch {}
    }
  }, []);

  useEffect(() => {
    load().catch((err) => setError(err.message));
  }, [load]);

  useEffect(() => {
    if (cooldown <= 0) return undefined;
    const timer = setTimeout(() => setCooldown((value) => value - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  function setDigit(index, value) {
    const clean = value.replace(/\D/g, "");
    if (!clean) {
      setDigits((current) => current.map((d, i) => (i === index ? "" : d)));
      return;
    }
    // Typing or pasting several digits fills the boxes from here.
    setDigits((current) => {
      const next = [...current];
      clean.slice(0, 6 - index).split("").forEach((digit, offset) => {
        next[index + offset] = digit;
      });
      return next;
    });
    const target = Math.min(5, index + clean.length);
    inputs.current[target]?.focus();
  }

  function onKeyDown(index, event) {
    if (event.key === "Backspace" && !digits[index] && index > 0) {
      inputs.current[index - 1]?.focus();
    }
  }

  function onPaste(event) {
    const text = event.clipboardData.getData("text").replace(/\D/g, "").slice(0, 6);
    if (!text) return;
    event.preventDefault();
    setDigits(text.padEnd(6, " ").split("").map((d) => (d === " " ? "" : d)));
    inputs.current[Math.min(5, text.length)]?.focus();
  }

  async function submit(event) {
    event.preventDefault();
    const code = digits.join("");
    if (code.length !== 6) {
      setError("Enter the full 6-digit code from your email.");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    const response = await fetch("/api/portal/verify-email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
    const data = await response.json().catch(() => ({}));
    setBusy(false);
    if (!response.ok) {
      setError(data.error || "That code did not work. Please try again.");
      return;
    }
    try {
      sessionStorage.removeItem("demoVerificationCode");
    } catch {}
    window.location.href = data.next || "/portal";
  }

  async function resend() {
    setBusy(true);
    setError("");
    setNotice("");
    const response = await fetch("/api/portal/resend-code", { method: "POST" });
    const data = await response.json().catch(() => ({}));
    setBusy(false);
    if (!response.ok) {
      setError(data.error || "Could not resend the code.");
      if (data.retryAfterSeconds) setCooldown(data.retryAfterSeconds);
      return;
    }
    if (data.alreadyVerified) {
      window.location.href = data.next || "/portal";
      return;
    }
    setNotice(data.message || "A new code is on its way to your email.");
    if (data.demoCode) setDemoCode(data.demoCode);
    setSendingConfigured(data.emailSendingConfigured !== false);
    setCooldown(data.retryAfterSeconds || 60);
    setDigits(["", "", "", "", "", ""]);
    inputs.current[0]?.focus();
  }

  const emailNotConnected = mode !== "demo" && !sendingConfigured;

  return (
    <main className="login-shell">
      <section className="login-card panel">
        <span className="brand-mark">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M8 5.5v13l11-6.5-11-6.5z" fill="#fff" />
          </svg>
        </span>
        <p className="hero-label">Confirm your email</p>
        <h1>Enter your 6-digit code</h1>
        <p className="dim">
          We sent a confirmation code{email ? <> to <strong>{email}</strong></> : ""}.
          Enter it to open your creator dashboard. The code expires in
          10 minutes.
        </p>

        {mode === "demo" && (
          <div className="notice">
            <strong>Demo mode:</strong> no real email is sent.
            {demoCode
              ? <> Your demo confirmation code is <span className="mono">{demoCode}</span>.</>
              : " Use \"Resend code\" to generate a demo code."}
          </div>
        )}
        {emailNotConnected && (
          <div className="notice">
            <strong>Email sending is not connected yet,</strong> so we
            cannot send your confirmation code right now. Your account is
            saved — please contact support and we will get you in.
          </div>
        )}

        <form onSubmit={submit}>
          <div className="code-inputs" onPaste={onPaste}>
            {digits.map((digit, index) => (
              <input
                key={index}
                ref={(element) => { inputs.current[index] = element; }}
                value={digit}
                onChange={(event) => setDigit(index, event.target.value)}
                onKeyDown={(event) => onKeyDown(index, event)}
                inputMode="numeric"
                autoComplete={index === 0 ? "one-time-code" : "off"}
                aria-label={`Digit ${index + 1} of 6`}
                maxLength={6}
              />
            ))}
          </div>
          <button className="btn btn-primary" disabled={busy} type="submit">
            {busy ? "Confirming…" : "Confirm email & open dashboard"}
          </button>
        </form>

        {error && <p className="error">{error}</p>}
        {notice && <div className="notice">{notice}</div>}

        <div style={{ display: "grid", gap: "0.6rem", marginTop: "1.1rem" }}>
          <button
            className="btn btn-ghost"
            disabled={busy || cooldown > 0}
            onClick={resend}
            type="button"
          >
            {cooldown > 0 ? `Resend code in ${cooldown}s` : "Resend code"}
          </button>
          <button
            className="btn btn-ghost"
            type="button"
            onClick={async () => {
              await fetch("/api/portal/auth", { method: "DELETE" });
              window.location.href = "/portal/login";
            }}
          >
            Log out
          </button>
        </div>
        <p className="dim small" style={{ marginTop: "1rem" }}>
          Wrong email? Log out and sign up again with the right address, or
          contact support.
        </p>
      </section>
    </main>
  );
}
