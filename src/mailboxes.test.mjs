// Needs Node 22.18 or later, which reads TypeScript directly.
import assert from "node:assert/strict";
import test from "node:test";
import { addressOf, blockPattern, boxForAddress, newBox, patternsFor } from "./mailboxes.ts";

const boxes = ["main", "others", "cloudflare_accounts", "help", "security"];
const box = (address) => boxForAddress(address, boxes);

test("each address reaches its mailbox", () => {
  assert.equal(box("contact@lumaris.fr.eu.org"), "main");
  assert.equal(box("team@help.lumaris.fr.eu.org"), "help");
  assert.equal(box("bot@alerts.security.lumaris.fr.eu.org"), "security");
  assert.equal(box("yoan@yoan.cloudflare.account.lumaris.fr.eu.org"), "cloudflare_accounts");
  assert.equal(box("a@unknown.lumaris.fr.eu.org"), "others");
  // Another domain that only looks like ours.
  assert.equal(box("a@notlumaris.fr.eu.org"), "others");
  assert.equal(box("a@help.lumaris.fr.eu.org.example.com"), "others");
});

test("an internal table name is never a mailbox", () => {
  const all = [...boxes, "blocked_senders"];
  assert.equal(boxForAddress("a@blocked-senders.lumaris.fr.eu.org", all), "others");
  for (const name of ["mailboxes", "blocked-senders", "emails", "main", "sqlite-x", "d1-x"]) assert.throws(() => newBox(name), /subdomain_reserved/);
});

test("new subdomains are checked", () => {
  assert.deepEqual(newBox("Alerts.Security.lumaris.fr.eu.org"), { subdomain: "alerts.security", table: "security" });
  assert.deepEqual(newBox("yoan.cloudflare.account"), { subdomain: "yoan.cloudflare.account", table: "cloudflare_accounts" });
  assert.equal(newBox("legal-notices").table, "legal_notices");
  assert.throws(() => newBox("a.b.c.help"), /subdomain_too_deep/);
  for (const name of ["", "1a", "-a", "a_b", 'x"; DROP TABLE main', "é"]) assert.throws(() => newBox(name), /subdomain_invalid/);
});

test("senders are read and blocked by address or domain", () => {
  assert.equal(addressOf("Yoan <Yoan@Example.com>"), "yoan@example.com");
  assert.equal(addressOf("nothing"), "");
  assert.deepEqual(patternsFor("a@mail.example.com"), ["a@mail.example.com", "@mail.example.com", "@example.com"]);
  assert.equal(blockPattern(" @Example.com "), "@example.com");
  assert.throws(() => blockPattern("@com"), /sender_invalid/);
});
