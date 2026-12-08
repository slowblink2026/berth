import { createFileRoute } from "@tanstack/react-router";
import { authorized } from "@/lib/berth/auth.server";

export const Route = createFileRoute("/api/stream")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        if (!authorized(request)) return Response.json({ ok: false, error: "Unauthorized." }, { status: 401 });
        const live = await import("@/lib/berth/live.server");
        return live.streamResponse(request);
      },
    },
  },
});
