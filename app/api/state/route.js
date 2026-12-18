import { NextResponse } from "next/server";
import { isAuthenticated } from "../../../lib/auth.js";
import { getState } from "../../../lib/db.js";

export const dynamic = "force-dynamic";

export async function GET(request) {
  if (!isAuthenticated(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    return NextResponse.json(await getState());
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
