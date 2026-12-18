import { NextResponse } from "next/server";
import { isAuthenticated } from "../../../../lib/auth.js";
import { workerStatus } from "../../../../lib/worker.js";

export const dynamic = "force-dynamic";

export async function GET(request) {
  if (!isAuthenticated(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    return NextResponse.json(await workerStatus());
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
