import { NextResponse } from "next/server";
import { isAuthenticated } from "../../../lib/auth.js";
import { createClient } from "../../../lib/db.js";

export const dynamic = "force-dynamic";

export async function POST(request) {
  if (!isAuthenticated(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const client = await createClient(await request.json());
    return NextResponse.json({ client }, { status: 201 });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
}
