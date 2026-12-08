/**
 * The live view against a real Chromium and a local page that never stops changing.
 * Run with: npm run test:e2e   (needs a Chromium; set BERTH_CHROME_PATH to use a system one)
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { rm } from "node:fs/promises";
import path from "node:path";

process.env.NODE_ENV = "test";
process.env.BERTH_TEST_ALLOW_LOOPBACK = "1";
process.env.BERTH_HEADLESS = "1";
process.env.LLM_VISION = "0";
process.env.BERTH_VAULT_DIR = path.join(process.cwd(), ".local", "live-e2e-vault");

const PAGES: Record<string, string> = {
  // A counter that changes every 50 ms, a button and a box at known places on the 1100x720 view.
  "/live": `<title>Live test</title><style>body{font:28px sans-serif}
    #btn{position:fixed;left:100px;top:200px;width:240px;height:70px;font-size:26px}
    #box{position:fixed;left:100px;top:320px;width:300px;font-size:26px}</style>
    <h1 id="n">0</h1><button id="btn" onclick="document.getElementById('out').textContent='clicked'">Click me</button>
    <p id="out"></p><input id="box" autofocus>
    <script>let i=0;setInterval(()=>{document.getElementById('n').textContent=++i;},50);
    document.getElementById('box').addEventListener('keydown',e=>{if(e.key==='Enter')document.getElementById('out').textContent='submitted:'+e.target.value;});</script>`,
  "/card": `<title>Pay</title><input name="ccname" id="n"><iframe id="f" srcdoc="<input name='cardnumber'><input name='exp-date'><input name='cvc'>"></iframe>`,
  "/pay": `<title>Checkout</title><button onclick="document.body.append(' Order placed, reference EX-1')">Pay now</button>`,
};

let base = "";
let engine: typeof import("./engine.server.ts");
let live: typeof import("./live.server.ts");
const servers: { close(): void }[] = [];
const ID = "livetest01";
const PAY = "livetest02";
const CARD = "livetest03";

// The view is 1100x720; gestures take fractions of it.
const at = (x: number, y: number) => ({ x: x / 1100, y: y / 720 });

before(async () => {
  const pages = createServer((req, res) => {
    const body = PAGES[(req.url ?? "").split("?")[0] ?? ""];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html" }).end(body ?? "missing");
  });
  await new Promise<void>((r) => pages.listen(0, "127.0.0.1", r));
  servers.push(pages);
  base = `http://127.0.0.1:${(pages.address() as AddressInfo).port}`;
  engine = await import("./engine.server.ts");
  live = await import("./live.server.ts");
});

after(async () => {
  for (const id of [ID, PAY, CARD]) await engine.closeDock(id);
  servers.forEach((s) => s.close());
  await rm(path.join(process.cwd(), ".local", "berth-profiles"), { recursive: true, force: true }).catch(() => undefined);
});

const post = (body: unknown, id = ID) =>
  live.gestureResponse(
    new Request("http://127.0.0.1:8080/api/gesture", {
      method: "POST",
      body: JSON.stringify(typeof body === "object" && body ? { id, ...body } : body),
    }),
  );
const state = async (id = ID) =>
  (await (await live.stateResponse(new Request(`http://127.0.0.1:8080/api/state?id=${id}`))).json()) as Record<string, unknown>;
const jpeg = (frame: Buffer) => frame.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("berth live view", () => {
  it("says nothing is open before a browser is, and refuses to open one by gesture", async () => {
    assert.equal((await state()).open, false);
    assert.deepEqual(await (await live.stateResponse(new Request("http://127.0.0.1:8080/api/state"))).json(), {
      ok: true, open: false, steps: [], pending: null,
    });
    assert.equal((await post({ kind: "click", x: 0.5, y: 0.5 })).status, 404);
    assert.equal((await live.streamResponse(new Request(`http://127.0.0.1:8080/api/stream?id=${ID}`))).status, 404);
    assert.equal((await live.streamResponse(new Request("http://127.0.0.1:8080/api/stream"))).status, 404);
    assert.equal((await live.stateResponse(new Request("http://127.0.0.1:8080/api/state?id=bad"))).status, 400);
  });

  it("reports an open browser: where it is, and that nothing is waiting", async () => {
    const opened = await engine.viewDock(ID, `${base}/live`, `${base}/live`);
    assert.ok(opened.ok);
    const s = await state();
    assert.equal(s.open, true);
    assert.equal(s.url, `${base}/live`);
    assert.equal(s.title, "Live test");
    assert.equal(s.pending, null);
    assert.equal(s.running, false);
    assert.equal(engine.lastDockId(), ID);
  });

  it("streams the page as it changes, several frames a second", async () => {
    const frames: Buffer[] = [];
    const sub = await engine.subscribeFrames(ID, (f) => frames.push(f));
    assert.ok(sub);
    await pause(1500);
    sub.stop();
    assert.ok(frames.length >= 6, `only ${frames.length} frames in 1.5 s`);
    assert.ok(frames.every(jpeg));
    assert.ok(new Set(frames.map((f) => f.toString("base64"))).size >= 4, "the frames were all the same");
  });

  it("shares one screencast between viewers and stops it when the last one leaves", async () => {
    const a = await engine.subscribeFrames(ID, () => undefined);
    const b = await engine.subscribeFrames(ID, () => undefined);
    assert.equal(engine.__test.hubCount(), 1);
    a!.stop();
    assert.equal(engine.__test.hubCount(), 1);
    b!.stop();
    assert.equal(engine.__test.hubCount(), 0);
  });

  it("serves a multipart stream a browser plays as video, and ends it when the viewer leaves", async () => {
    const abort = new AbortController();
    const res = await live.streamResponse(new Request(`http://127.0.0.1:8080/api/stream?id=${ID}`, { signal: abort.signal }));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), `multipart/x-mixed-replace; boundary=${live.BOUNDARY}`);
    const reader = res.body!.getReader();
    let raw = Buffer.alloc(0);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && raw.toString("latin1").split(`--${live.BOUNDARY}`).length < 5) {
      const { value, done } = await reader.read();
      if (done) break;
      raw = Buffer.concat([raw, value]);
    }
    abort.abort();
    // Each part names its own length, and that length is exactly a JPEG followed by CRLF.
    let offset = 0;
    let parts = 0;
    for (;;) {
      const head = raw.indexOf(`--${live.BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: `, offset, "latin1");
      if (head < 0) break;
      const lenStart = raw.indexOf("Content-Length: ", head, "latin1") + "Content-Length: ".length;
      const lenEnd = raw.indexOf("\r\n\r\n", lenStart, "latin1");
      const length = Number(raw.subarray(lenStart, lenEnd).toString("latin1"));
      const body = raw.subarray(lenEnd + 4, lenEnd + 4 + length);
      if (body.length < length) break; // the last part was cut when we stopped listening
      assert.ok(jpeg(body));
      assert.equal(raw.subarray(lenEnd + 4 + length, lenEnd + 6 + length).toString("latin1"), "\r\n");
      parts += 1;
      offset = lenEnd + 4 + length;
    }
    assert.ok(parts >= 3, `only ${parts} whole frames`);
    for (let i = 0; i < 30 && engine.__test.hubCount() > 0; i += 1) await pause(100);
    assert.equal(engine.__test.hubCount(), 0, "the screencast kept running after the viewer left");
  });

  it("lets a person click, type and press a key, and shows that it was them", async () => {
    let r = await post({ kind: "click", ...at(220, 235) });
    assert.equal(r.status, 200);
    let page = await engine.viewDock(ID, `${base}/live`, `${base}/live`);
    assert.ok(page.ok && /clicked/.test(page.surface.text));
    // The pointer is drawn where the click landed, so a viewer can see it.
    assert.deepEqual(await engine.__test.cursor(ID), { x: 220, y: 235 });

    assert.equal((await post({ kind: "click", ...at(250, 338) })).status, 200);
    assert.equal((await post({ kind: "type", text: "hello world" })).status, 200);
    r = await post({ kind: "press", key: "Enter" });
    assert.equal(r.status, 200);
    page = await engine.viewDock(ID, `${base}/live`, `${base}/live`);
    assert.ok(page.ok && /submitted:hello world/.test(page.surface.text));

    const steps = (await state()).steps as string[];
    assert.deepEqual(steps.slice(-4), ["You: Clicked the view.", "You: Clicked the view.", "You: Sent keystrokes to the page.", "You: Pressed Enter."]);
  });

  it("scrolls the view", async () => {
    const r = await post({ kind: "scroll", dy: 400 });
    assert.equal(r.status, 200);
    assert.deepEqual(((await r.json()) as { steps: string[] }).steps, ["Scrolled down the view."]);
  });

  it("refuses what it should: odd keys, unknown gestures, bad bodies, too much", async () => {
    assert.equal((await post({ kind: "press", key: "Control+A" })).status, 409);
    assert.equal((await post({ kind: "press", key: "" })).status, 409);
    assert.equal((await post({ kind: "type", text: "" })).status, 409);
    assert.equal((await post({ kind: "teleport" })).status, 400);
    assert.equal((await post("not json at all")).status, 400);
    assert.equal((await post("[1,2]")).status, 400);
    assert.equal((await post({ kind: "type", text: "x".repeat(3000) })).status, 413);
    assert.equal((await post({ kind: "approve" })).status, 409); // nothing is waiting
  });

  it("shows what is waiting for approval, approves exactly that, and lets a person decline it", async () => {
    const opened = await engine.viewDock(PAY, `${base}/pay`, `${base}/pay`);
    assert.ok(opened.ok);
    engine.__test.hold(PAY, "Pay now");
    const waiting = await state(PAY);
    assert.match(String(waiting.pending), /Pay now/);
    assert.match(String(waiting.pending), /Approve it/);

    const approved = await post({ kind: "approve" }, PAY);
    assert.equal(approved.status, 200);
    const page = await engine.viewDock(PAY, `${base}/pay`, `${base}/pay`);
    assert.ok(page.ok && /Order placed/.test(page.surface.text));
    assert.equal((await state(PAY)).pending, null);
    assert.equal((await post({ kind: "approve" }, PAY)).status, 409); // it was used up

    engine.__test.hold(PAY, "Pay now");
    assert.equal((await post({ kind: "dismiss" }, PAY)).status, 200);
    assert.equal((await state(PAY)).pending, null);
    assert.ok(((await state(PAY)).steps as string[]).includes("You: Dismissed the paused action."));
  });

  it("follows the browser to a new page when its tab is replaced", async () => {
    const frames: Buffer[] = [];
    const sub = await engine.subscribeFrames(ID, (f) => frames.push(f));
    await pause(600);
    const before = frames.length;
    await engine.__test.crash(ID); // the page dies; the next use opens a fresh one
    await engine.viewDock(ID, `${base}/live`, `${base}/live`);
    await pause(2500);
    sub!.stop();
    assert.ok(frames.length > before + 3, "no frames from the replacement page");
  });

  it("fills the saved card into payment boxes, including inside a frame, and never into the model", async () => {
    const vault = await import("./vault.server.ts");
    vault.saveCard({ number: "4242424242424242", cvc: "737", expMonth: 11, expYear: 2099, name: "A Person", maxPence: 5000 });
    await engine.viewDock(CARD, `${base}/card`, `${base}/card`);
    await engine.__test.fillCard(CARD);
    const read = async (sel: string, inFrame: boolean) =>
      engine.__test.read(CARD, sel, inFrame);
    assert.equal(await read("#n", false), "A Person");
    assert.equal(await read("[name=cardnumber]", true), "4242424242424242");
    assert.equal(await read("[name=exp-date]", true), "1199");
    assert.equal(await read("[name=cvc]", true), "737");
    assert.ok(!JSON.stringify(await state(CARD)).includes("4242424242424242"));
    vault.removeCard();
    await assert.rejects(engine.__test.fillCard(CARD), /No saved card/);
  });
});
