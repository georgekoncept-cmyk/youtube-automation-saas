import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import Dashboard from "../../components/Dashboard.js";
import { SESSION_COOKIE, verifySessionToken } from "../../lib/auth.js";

export const dynamic = "force-dynamic";

export default async function AdminPage() {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  if (!verifySessionToken(token)) redirect("/login");
  return <Dashboard />;
}
