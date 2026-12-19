import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import Portal from "../../components/Portal.js";
import { getPortalVerification } from "../../lib/db.js";
import {
  CLIENT_SESSION_COOKIE,
  verifyClientSessionToken,
} from "../../lib/portal-auth.js";

export const dynamic = "force-dynamic";

export default async function PortalPage() {
  const store = await cookies();
  const token = store.get(CLIENT_SESSION_COOKIE)?.value;
  const session = verifyClientSessionToken(token);
  if (!session) redirect("/portal/login");
  // Email confirmation comes before the dashboard.
  const verification = await getPortalVerification(session.clientId).catch(() => null);
  if (verification && !verification.emailVerified) redirect("/verify-email");
  return <Portal />;
}
