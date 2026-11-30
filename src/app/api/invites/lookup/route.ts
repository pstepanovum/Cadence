// FILE: src/app/api/invites/lookup/route.ts
//
// What an invite link is for, for the /welcome page. The contract is in
// src/lib/server/invites/http.ts.
import { handled } from "@/lib/server/route";
import { handleInviteLookupGet } from "@/lib/server/invites/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return handled("Invite lookup", () => handleInviteLookupGet(request));
}
