import { NextResponse } from "next/server";
import { authMode } from "../../../lib/auth.js";
import { dbMode } from "../../../lib/db.js";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({ ok: true, database: dbMode(), auth: authMode() });
}
