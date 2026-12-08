import { createFileRoute } from "@tanstack/react-router";
import { authorized } from "@/lib/berth/auth.server";

const denied = () => Response.json({ ok: false, error: "Unauthorized." }, { status: 401 });
const bad = (error: unknown) =>
  Response.json({ ok: false, error: error instanceof Error ? error.message : "The card could not be saved." }, { status: 400 });
const noStore = { "Cache-Control": "no-store" };

/**
 * One saved payment card. The number and security code go in and never come
 * out: GET returns the last four digits, expiry, name and spending limit.
 */
export const Route = createFileRoute("/api/card")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        if (!authorized(request)) return denied();
        const vault = await import("@/lib/berth/vault.server");
        return Response.json({ ok: true, card: vault.cardInfo() }, { headers: noStore });
      },
      POST: async ({ request }) => {
        if (!authorized(request)) return denied();
        const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
        try {
          const vault = await import("@/lib/berth/vault.server");
          const card = vault.saveCard({
            number: typeof body?.number === "string" ? body.number : "",
            cvc: typeof body?.cvc === "string" ? body.cvc : "",
            name: typeof body?.name === "string" ? body.name : "",
            expMonth: Number(body?.expMonth),
            expYear: Number(body?.expYear),
            maxPence: Number(body?.maxPence),
          });
          return Response.json({ ok: true, card }, { headers: noStore });
        } catch (error) {
          return bad(error);
        }
      },
      DELETE: async ({ request }) => {
        if (!authorized(request)) return denied();
        const vault = await import("@/lib/berth/vault.server");
        return Response.json({ ok: true, removed: vault.removeCard() }, { headers: noStore });
      },
    },
  },
});
