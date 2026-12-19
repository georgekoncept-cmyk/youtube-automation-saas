import assert from "node:assert/strict";
import test from "node:test";
import {
  createClientSessionToken,
  createInviteToken,
  hashInviteToken,
  hashPassword,
  inviteIsValid,
  verifyClientSessionToken,
  verifyPassword,
} from "../lib/portal-auth.js";
import { createSessionToken, verifySessionToken } from "../lib/auth.js";
import {
  acceptClientInvite,
  createClientInvite,
  getPortalState,
  portalApproveVideo,
  updatePortalSettings,
  verifyClientLogin,
} from "../lib/db.js";

// Demo mode: no DATABASE_URL in the test environment.
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;

test("password hashing: scrypt round-trip, wrong password rejected", () => {
  const stored = hashPassword("correct horse battery");
  assert.match(stored, /^scrypt\$/);
  assert.equal(verifyPassword("correct horse battery", stored), true);
  assert.equal(verifyPassword("wrong password", stored), false);
  assert.equal(verifyPassword("correct horse battery", "garbage"), false);
  assert.notEqual(hashPassword("correct horse battery"), stored); // random salt
});

test("invite tokens: hash-only storage, expiry enforced", () => {
  const { token, tokenHash, expiresAt } = createInviteToken(new Date("2026-12-18T00:00:00Z"));
  assert.ok(token.length >= 40);
  assert.equal(tokenHash, hashInviteToken(token));
  assert.notEqual(tokenHash, token);
  assert.equal(inviteIsValid(tokenHash, expiresAt, token, new Date("2026-12-20T00:00:00Z")), true);
  assert.equal(inviteIsValid(tokenHash, expiresAt, token, new Date("2026-12-26T00:00:00Z")), false);
  assert.equal(inviteIsValid(tokenHash, expiresAt, "wrong-token", new Date("2026-12-20T00:00:00Z")), false);
});

test("sessions: client and admin tokens are not interchangeable", () => {
  const clientToken = createClientSessionToken(42);
  assert.deepEqual(verifyClientSessionToken(clientToken), { clientId: 42 });
  assert.equal(verifySessionToken(clientToken), false); // not an admin session

  const adminToken = createSessionToken();
  assert.equal(verifySessionToken(adminToken), true);
  assert.equal(verifyClientSessionToken(adminToken), null); // not a client session

  assert.equal(verifyClientSessionToken(`${clientToken}x`), null);
  assert.equal(verifyClientSessionToken(""), null);
});

test("demo creator login works only with the seeded demo credentials", async () => {
  assert.deepEqual(await verifyClientLogin("maya@demo.local", "demo-creator"), { clientId: 1 });
  assert.equal(await verifyClientLogin("maya@demo.local", "nope-nope"), null);
  assert.equal(await verifyClientLogin("nobody@demo.local", "demo-creator"), null);
});

test("portal state is scoped to the session client only", async () => {
  const state = await getPortalState(1);
  assert.equal(state.client.id, 1);
  assert.ok(state.videos.length > 0);
  assert.ok(state.videos.every((v) => v.clientId === 1));
  assert.equal(state.client.passwordHash, undefined);
  assert.equal(state.summary.approvalsWaiting, 0); // hands-off default: nothing waits
});

test("cross-client access is denied for approve and settings", async () => {
  // Video 7 belongs to demo client 2; client 1 must not touch it.
  await assert.rejects(() => portalApproveVideo(1, 7), /Video not found/);
  const updated = await updatePortalSettings(1, {
    channelName: "Demo Money Lab", channelUrl: "", niche: "Personal finance",
    voiceStyle: "Warm", topicsToAvoid: "Crypto", approvalMode: "script",
  });
  assert.equal(updated.id, 1);
  const other = await getPortalState(2);
  assert.notEqual(other.client.voiceStyle, "Warm");
});

test("invite flow: create, accept once, then login; reuse rejected", async () => {
  // Demo client 2 has no email yet — invite must refuse.
  await assert.rejects(() => createClientInvite(2), /email first/);

  const { demoStore, ensureDemoJobs } = await import("../lib/db.js");
  const store = ensureDemoJobs(demoStore());
  store.clients.find((c) => c.id === 2).email = "jordan@demo.local";

  const invite = await createClientInvite(2);
  assert.ok(invite.token);
  assert.equal(invite.loginEmail, "jordan@demo.local");

  const accepted = await acceptClientInvite(invite.token, "jordan-secret-1");
  assert.equal(accepted.clientId, 2);
  // Invite acceptance verifies the email (link was sent to that inbox).
  const jordan = await getPortalState(2);
  assert.equal(jordan.client.emailVerified, true);
  assert.equal(jordan.verification.required, false);
  assert.deepEqual(await verifyClientLogin("jordan@demo.local", "jordan-secret-1"), { clientId: 2 });

  // Single use: the same token cannot be accepted again.
  await assert.rejects(() => acceptClientInvite(invite.token, "another-password"), /invalid or has expired/);
  // Short passwords rejected.
  const invite2 = await createClientInvite(2);
  await assert.rejects(() => acceptClientInvite(invite2.token, "short"), /at least 8/);
});

test("creator approving own script resumes the job to voiceover", async () => {
  // Opt-in review scenario: put a demo video into pending review.
  const { demoStore, ensureDemoJobs } = await import("../lib/db.js");
  const store = ensureDemoJobs(demoStore());
  const target = store.videos.find((v) => v.clientId === 1 && v.stage === "voiceover");
  target.stage = "script";
  target.approvalStatus = "pending";
  const job = store.jobs.find((j) => j.videoId === target.id);
  job.status = "paused_approval";
  job.currentStage = "script";
  const before = await getPortalState(1);
  const pending = before.videos.find((v) => v.approvalStatus === "pending");
  assert.ok(pending, "opt-in review video is pending");
  const approved = await portalApproveVideo(1, pending.id);
  assert.equal(approved.approvalStatus, "approved");
  assert.equal(approved.stage, "voiceover");
  const after = await getPortalState(1);
  const video = after.videos.find((v) => v.id === pending.id);
  assert.equal(video.jobStatus, "queued");
});
