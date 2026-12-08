/**
 * Live view for a person who wants to watch Berth's browser, and step in.
 *
 * Handlers only. The routes check the API key first (authorized()) and then
 * call these, which keeps the key check in one place and these testable
 * without the web framework.
 */

export const GESTURES = ["click", "type", "press", "scroll", "approve", "dismiss"] as const;
type GestureKind = (typeof GESTURES)[number];

const STREAM_MAX_MS = 10 * 60 * 1000; // a viewer reconnects; a forgotten tab does not hold Chrome busy forever
const KEEPALIVE_MS = 1500; // repeat the last frame so proxies and phones keep the connection open
export const BOUNDARY = "berthframe";

function json(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

const noBrowser = () => json({ ok: false, error: "No browser is open." }, 404);

async function engine() {
  return import("./engine.server.ts");
}

async function resolveId(raw: string | null | undefined): Promise<string> {
  return (raw || "").trim() || (await engine()).lastDockId() || "";
}

/** One frame as a part of a multipart/x-mixed-replace stream (what <img> plays as video). */
export function part(jpeg: Uint8Array): Uint8Array {
  const head = new TextEncoder().encode(
    `--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`,
  );
  const out = new Uint8Array(head.length + jpeg.length + 2);
  out.set(head, 0);
  out.set(jpeg, head.length);
  out.set([13, 10], head.length + jpeg.length);
  return out;
}

export async function stateResponse(request: Request): Promise<Response> {
  const mod = await engine();
  const id = await resolveId(new URL(request.url).searchParams.get("id"));
  if (!id) return json({ ok: true, open: false, steps: [], pending: null });
  try {
    return json({ ok: true, ...(await mod.dockState(id)) });
  } catch {
    return json({ ok: false, error: "Unknown browser." }, 400);
  }
}

export async function gestureResponse(request: Request): Promise<Response> {
  const raw = await request.text();
  if (raw.length > 2000) return json({ ok: false, error: "Request too large." }, 413);
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ ok: false, error: "Send a JSON body." }, 400);
  }
  const kind = body.kind as GestureKind;
  if (!GESTURES.includes(kind)) return json({ ok: false, error: "Unknown gesture." }, 400);
  const mod = await engine();
  const id = await resolveId(typeof body.id === "string" ? body.id : "");
  if (!id) return noBrowser();
  let state;
  try {
    state = await mod.dockState(id);
  } catch {
    return json({ ok: false, error: "Unknown browser." }, 400);
  }
  // A gesture steers a browser that is already open; it never opens one.
  if (!state.open) return noBrowser();
  const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
  const result = await mod.gesture({
    id: state.id,
    homeUrl: state.homeUrl || state.url,
    currentUrl: state.url || state.homeUrl,
    kind,
    x: num(body.x),
    y: num(body.y),
    dy: num(body.dy),
    text: typeof body.text === "string" ? body.text : undefined,
    key: typeof body.key === "string" ? body.key : undefined,
  });
  if (!result.ok) return json({ ok: false, error: result.error }, 409);
  return json({
    ok: true,
    status: result.status,
    summary: result.summary,
    steps: result.steps.map((step) => step.label),
    pending: result.pendingLabel,
    url: result.surface.url,
  });
}

export async function streamResponse(request: Request): Promise<Response> {
  const mod = await engine();
  const id = await resolveId(new URL(request.url).searchParams.get("id"));
  if (!id) return noBrowser();
  let latest: Buffer | null = null;
  let wake: (() => void) | null = null;
  let sub: Awaited<ReturnType<typeof mod.subscribeFrames>>;
  try {
    sub = await mod.subscribeFrames(id, (jpeg) => {
      latest = jpeg;
      wake?.();
    });
  } catch {
    return json({ ok: false, error: "Unknown browser." }, 400);
  }
  if (!sub) return noBrowser();
  latest = latest ?? sub.last;

  let closed = false;
  const stop = () => {
    if (closed) return;
    closed = true;
    sub!.stop();
    wake?.();
  };
  request.signal.addEventListener("abort", stop);

  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        void (async () => {
          const until = Date.now() + STREAM_MAX_MS;
          let sent: Buffer | null = null;
          let wrote = 0;
          try {
            while (!closed && Date.now() < until) {
              const frame = latest;
              // Only write when the viewer has caught up: a slow phone sees the
              // newest frame, not a queue of old ones.
              const ready = (controller.desiredSize ?? 1) > 0;
              if (frame && ready && (frame !== sent || Date.now() - wrote > KEEPALIVE_MS)) {
                controller.enqueue(part(frame));
                sent = frame;
                wrote = Date.now();
              }
              await new Promise<void>((resolve) => {
                wake = resolve;
                setTimeout(resolve, 100);
              });
            }
          } catch {
            // The viewer went away mid-write.
          } finally {
            stop();
            try {
              controller.close();
            } catch {
              // Already closed by the viewer.
            }
          }
        })();
      },
      cancel: stop,
    },
    { highWaterMark: 1 },
  );
  return new Response(body, {
    headers: {
      "Content-Type": `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    },
  });
}
