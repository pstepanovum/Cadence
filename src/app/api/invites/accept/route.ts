// FILE: src/app/api/invites/accept/route.ts
//
// Finishes an invited account from the /welcome page, with a new password or
// a Google sign-in. The contract is in src/lib/server/invites/http.ts.
import { handled } from "@/lib/server/route";
import { handleInviteAcceptPost } from "@/lib/server/invites/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return handled("Accept invite", () => handleInviteAcceptPost(request));
}
