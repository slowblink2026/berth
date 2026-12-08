import { createFileRoute } from "@tanstack/react-router";
import { authorized } from "@/lib/berth/auth.server";

export const Route = createFileRoute("/api/active")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        if (!authorized(request)) return Response.json({ ok: false, error: "Unauthorized." }, { status: 401 });
        const mod = await import("@/lib/berth/engine.server");
        const id = mod.getActiveDockId();
        return new Response(JSON.stringify({ id }), {
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      },
    },
  },
});
