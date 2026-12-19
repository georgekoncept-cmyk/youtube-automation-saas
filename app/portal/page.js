import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import Portal from "../../components/Portal.js";
import {
  CLIENT_SESSION_COOKIE,
  verifyClientSessionToken,
} from "../../lib/portal-auth.js";

export const dynamic = "force-dynamic";

export default async function PortalPage() {
  const store = await cookies();
  const token = store.get(CLIENT_SESSION_COOKIE)?.value;
  if (!verifyClientSessionToken(token)) redirect("/portal/login");
  return <Portal />;
}
