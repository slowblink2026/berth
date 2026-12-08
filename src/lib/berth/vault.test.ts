import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "berth-vault-"));
process.env.BERTH_VAULT_DIR = dir;
delete process.env.BERTH_VAULT_KEY;
const vault = await import("./vault.server.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

describe("login vault", () => {
  it("saves a login for the whole site and gives it back only for that site", () => {
    const saved = vault.saveLogin("https://www.exhalecoffee.com/account/login", "me@example.com", "s3cret pass!");
    assert.deepEqual([saved.site, saved.username], ["exhalecoffee.com", "me@example.com"]);
    assert.deepEqual(vault.loginFor("https://login.exhalecoffee.com/x"), { username: "me@example.com", password: "s3cret pass!" });
    assert.equal(vault.loginFor("https://exhalecoffee.com.evil.example/login"), null);
    assert.equal(vault.hasLogin("https://shop.exhalecoffee.com"), true);
    assert.equal(vault.hasLogin("https://other.example"), false);
  });
  it("never writes the password in the clear, and keeps its files private", () => {
    const raw = readFileSync(path.join(dir, "berth-vault.json"), "utf8");
    assert.ok(!raw.includes("s3cret"));
    assert.ok(raw.includes("me@example.com"));
    assert.equal(statSync(path.join(dir, "berth-vault.json")).mode & 0o077, 0);
    assert.equal(statSync(path.join(dir, "berth-vault.key")).mode & 0o077, 0);
  });
  it("lists sites and usernames without passwords, replaces and removes", () => {
    vault.saveLogin("example.co.uk", "old", "one");
    vault.saveLogin("www.example.co.uk", "new", "two");
    const listed = vault.listLogins();
    assert.deepEqual(listed.map((l) => [l.site, l.username]), [["example.co.uk", "new"], ["exhalecoffee.com", "me@example.com"]]);
    assert.ok(!JSON.stringify(listed).includes("two"));
    assert.equal(vault.loginFor("https://example.co.uk")?.password, "two");
    assert.equal(vault.removeLogin("example.co.uk"), true);
    assert.equal(vault.removeLogin("example.co.uk"), false);
    assert.equal(vault.loginFor("https://example.co.uk"), null);
  });
  it("refuses a login with no password or no real site", () => {
    assert.throws(() => vault.saveLogin("example.com", "me", ""), /needs a password/);
    assert.throws(() => vault.saveLogin("not a site", "me", "x"), /website address/);
    assert.throws(() => vault.saveLogin("", "me", "x"), /which website/);
  });
});

describe("payment card", () => {
  const good = { number: "4242 4242 4242 4242", cvc: "123", expMonth: 12, expYear: 2099, name: "A Person", maxPence: 5000 };
  it("rejects bad numbers, codes, dates and limits", () => {
    assert.throws(() => vault.saveCard({ ...good, number: "4242 4242 4242 4243" }), /valid card number/);
    assert.throws(() => vault.saveCard({ ...good, cvc: "12" }), /security code/);
    assert.throws(() => vault.saveCard({ ...good, expYear: 2020 }), /expired/);
    assert.throws(() => vault.saveCard({ ...good, expMonth: 13 }), /expiry/);
    assert.throws(() => vault.saveCard({ ...good, maxPence: -1 }), /limit/);
    assert.equal(vault.cardInfo(), null);
  });
  it("stores it sealed and only ever reads back the last four", () => {
    const info = vault.saveCard(good);
    assert.deepEqual([info.last4, info.maxPence, info.expYear], ["4242", 5000, 2099]);
    const raw = readFileSync(path.join(dir, "berth-vault.json"), "utf8");
    assert.ok(!raw.includes("4242424242424242") && !raw.includes('"123"'));
    assert.ok(!JSON.stringify(vault.cardInfo()).includes("4242424242424242"));
    assert.equal(vault.cardSecret()?.number, "4242424242424242");
    assert.equal(vault.loginFor("https://example.co.uk"), null);
  });
  it("removes the card without touching logins", () => {
    assert.equal(vault.removeCard(), true);
    assert.equal(vault.removeCard(), false);
    assert.equal(vault.cardInfo(), null);
    assert.equal(vault.hasLogin("https://shop.exhalecoffee.com"), true);
  });
});
