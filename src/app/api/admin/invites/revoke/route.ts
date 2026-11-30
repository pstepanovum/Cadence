// FILE: src/app/api/admin/invites/revoke/route.ts
//
// Revokes a pending invite for the owner's dashboard, `Authorization: Bearer <ADMIN_SECRET>`.
// The contract is in src/lib/server/invites/http.ts.
import { handled } from "@/lib/server/route";
import { handleAdminInviteRevokePost } from "@/lib/server/invites/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return handled("Revoke invite", () => handleAdminInviteRevokePost(request));
}
