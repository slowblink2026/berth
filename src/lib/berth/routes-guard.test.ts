/**
 * Every HTTP route answers only callers with the API key (or on localhost with
 * no key set). Two viewer routes once did not; this fails if a route forgets.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const dir = path.join(process.cwd(), "src", "routes", "api");

describe("api routes", () => {
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));

  it("finds the routes", () => {
    for (const name of ["task", "vault", "stream", "state", "gesture", "screenshot", "active", "watch"]) {
      assert.ok(files.includes(`${name}.ts`), `${name}.ts is missing`);
    }
  });

  for (const file of files) {
    it(`${file} checks the API key before it does anything`, () => {
      const source = readFileSync(path.join(dir, file), "utf8");
      assert.match(source, /import \{ authorized \} from "@\/lib\/berth\/auth\.server"/);
      // The check comes before the first thing the handler does with the engine.
      const check = source.indexOf("authorized(request)");
      const engine = source.search(/import\("@\/lib\/berth\/(engine|live)\.server"\)|vault\(/);
      assert.ok(check > 0, "no authorized(request) call");
      assert.ok(engine < 0 || check < engine, "the engine is reached before the key is checked");
    });
  }
});
