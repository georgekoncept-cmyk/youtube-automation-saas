import { NextResponse } from "next/server";
import {
  authMode,
  checkPassword,
  clearedSessionCookie,
  createSessionToken,
  isAuthenticated,
  sessionCookie,
} from "../../../lib/auth.js";

export const dynamic = "force-dynamic";

export async function GET(request) {
  return NextResponse.json({ mode: authMode(), authenticated: isAuthenticated(request) });
}

export async function POST(request) {
  const mode = authMode();
  if (mode === "setup-required") {
    return NextResponse.json(
      { error: "Set ADMIN_PASSWORD and AUTH_SECRET in the environment, then redeploy." },
      { status: 503 },
    );
  }
  const body = await request.json().catch(() => ({}));
  const demoEntry = mode === "demo" && body.demo === true;
  if (!demoEntry && !checkPassword(body.password)) {
    return NextResponse.json({ error: "Incorrect password." }, { status: 401 });
  }
  const response = NextResponse.json({ ok: true, mode });
  response.headers.set("Set-Cookie", sessionCookie(createSessionToken()));
  return response;
}

export async function DELETE() {
  const response = NextResponse.json({ ok: true });
  response.headers.set("Set-Cookie", clearedSessionCookie());
  return response;
}
