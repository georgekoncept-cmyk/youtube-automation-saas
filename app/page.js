import { cookies } from "next/headers";
import { PLANS, STAGES, STAGE_LABELS, SETUP_FEE, FOUNDING_PRICE } from "../lib/domain.js";
import { foundingSpotsRemaining } from "../lib/db.js";
import { CLIENT_SESSION_COOKIE, verifyClientSessionToken } from "../lib/portal-auth.js";

export const dynamic = "force-dynamic";

const money = (value) => `$${Number(value).toLocaleString()}`;

const STAGE_BLURBS = {
  idea: "We research topics and keywords your audience is searching for.",
  script: "A full script is written and flows straight into production — review it first only if you opt in.",
  voiceover: "Natural voiceover recorded for your channel's style.",
  images: "Custom visuals generated for every scene.",
  video: "Scenes are turned into moving video.",
  editing: "Edited with pacing, captions, and music.",
  keywords_captions: "Titles, descriptions, tags, and captions optimized for search.",
  published: "Published to your channel on schedule.",
};

export default async function LandingPage() {
  let spotsLeft = 0;
  try {
    spotsLeft = await foundingSpotsRemaining();
  } catch {
    spotsLeft = 0;
  }
  const store = await cookies();
  const isCreator = verifyClientSessionToken(store.get(CLIENT_SESSION_COOKIE)?.value);

  return (
    <main className="landing">
      <header className="landing-nav">
        <span className="brand">
          <span className="brand-mark">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M8 5.5v13l11-6.5-11-6.5z" fill="#fff" />
            </svg>
          </span>
          <span>
            <span className="brand-name">Your studio</span>
            <br />
            <span className="brand-sub">Hands-off YouTube automation</span>
          </span>
        </span>
        <nav className="landing-nav-actions">
          {isCreator
            ? <a className="btn btn-ghost btn-sm" href="/portal">My dashboard</a>
            : <a className="btn btn-ghost btn-sm" href="/portal/login">Creator login</a>}
          <a className="btn btn-primary btn-sm" href="/signup?plan=growth">Get started</a>
        </nav>
      </header>

      <section className="landing-hero panel">
        <p className="hero-label">YouTube automation for creators</p>
        <h1 className="landing-title">Videos published on your channel, hands-off.</h1>
        <p className="landing-lede dim">
          Ideas, scripts, voiceover, visuals, editing, SEO, and publishing —
          handled by our built-in automation engine. Subscribe and your plan
          features unlock automatically — no approvals, no waiting on anyone.
          Just watch your channel publish consistently without touching a timeline.
        </p>
        <div className="landing-cta-row">
          <a className="btn btn-primary" href="/signup?plan=growth">Get started</a>
          <a className="btn btn-ghost" href="#pricing">See pricing</a>
        </div>
        {spotsLeft > 0 && (
          <p className="notice" style={{ marginTop: "1.1rem" }}>
            <strong>Founding offer:</strong> Growth plan at {money(FOUNDING_PRICE)}/mo
            for 3 months, setup fee waived —{" "}
            <span className="mono">{spotsLeft}</span> of 3 spots left.
          </p>
        )}
      </section>

      <section className="panel">
        <h2>How it works — 8 stages, idea to published</h2>
        <div className="landing-stages">
          {STAGES.map((stage, index) => (
            <article className="stat-tile" key={stage}>
              <p className="mono dim small">{index + 1} / 8</p>
              <strong>{STAGE_LABELS[stage]}</strong>
              <p className="dim small" style={{ marginTop: "0.3rem" }}>{STAGE_BLURBS[stage]}</p>
            </article>
          ))}
        </div>
        <p className="dim small" style={{ marginTop: "0.9rem" }}>
          You get your own creator dashboard to track every video and see
          your publish schedule. Generation is fully hands-off by default;
          reviewing scripts first is an option you can switch on.
        </p>
      </section>

      <section id="pricing">
        <h2 className="landing-section-title">Pricing</h2>
        <div className="plan-grid">
          {Object.entries(PLANS).map(([key, plan]) => (
            <article className={`panel plan-card${key === "growth" ? " featured" : ""}`} key={key}>
              <div className="badge-row">
                <strong>{plan.label}</strong>
                {key === "growth" && <span className="badge red">Most popular</span>}
                <span className="badge mono">{plan.quota} videos/mo</span>
              </div>
              <p className="plan-price" style={{ marginTop: "0.6rem" }}>
                {money(plan.price)}<span className="per">/mo</span>
              </p>
              <p className="dim small">
                {plan.quota} hands-off videos a month, idea to published,
                unlocked automatically when you subscribe, with your own dashboard.
              </p>
              <p className="dim small" style={{ marginTop: "0.4rem" }}>
                One-time setup {money(SETUP_FEE)}
                {key === "growth" && spotsLeft > 0
                  ? ` — waived for founding clients (${money(FOUNDING_PRICE)}/mo for 3 months)`
                  : ""}.
              </p>
              <a
                className={`btn ${key === "growth" ? "btn-primary" : "btn-ghost"}`}
                style={{ marginTop: "1rem", width: "100%" }}
                href={`/signup?plan=${key}`}
              >
                Get started with {plan.label}
              </a>
            </article>
          ))}
        </div>
        <p className="dim small" style={{ marginTop: "0.9rem" }}>
          Create your account, confirm your email with a 6-digit code, and
          explore your full creator dashboard right away — the moment you
          subscribe, video production unlocks automatically. Cancel anytime —
          access continues to the end of the paid period. We guarantee
          consistent, on-schedule publishing work; we never guarantee
          views, subscribers, or monetization.
        </p>
      </section>

      <footer className="landing-footer dim small">
        <span>Your studio — hands-off YouTube automation.</span>
        <span>
          <a href="/signup?plan=growth">Get started</a> · <a href="/portal/login">Creator login</a>
        </span>
      </footer>
    </main>
  );
}
