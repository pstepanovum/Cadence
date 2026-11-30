// FILE: src/app/api/admin/invites/route.ts
//
// Account invites for the owner's dashboard, `Authorization: Bearer <ADMIN_SECRET>`.
// The contract is in src/lib/server/invites/http.ts.
import { handled } from "@/lib/server/route";
import { handleAdminInvitesGet, handleAdminInvitesPost } from "@/lib/server/invites/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return handled("Invites", () => handleAdminInvitesGet(request));
}

export function POST(request: Request) {
  return handled("Invite", () => handleAdminInvitesPost(request));
}
