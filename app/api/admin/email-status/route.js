import { NextResponse } from "next/server";
import { isAuthenticated } from "../../../../lib/auth.js";
import { getEmailStatus } from "../../../../lib/db.js";

export const dynamic = "force-dynamic";

/**
 * Admin-only email diagnostics: provider, sender, configured flag,
 * and the last verification-email attempt (result + sanitized
 * provider error). Never exposes API keys or verification codes.
 */
export async function GET(request) {
  if (!isAuthenticated(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    return NextResponse.json(await getEmailStatus());
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
