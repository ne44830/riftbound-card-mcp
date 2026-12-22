import test from "node:test";
import assert from "node:assert/strict";
import { findCard, findErrata, removeItalicMarks, searchQuery } from "./server.js";

const card = (name, id, over = {}) => ({
  name, oracle_name: name, riftbound_id: id, set: "unl", set_name: "Unleashed", variant: "base",
  rules_text: "printed text", images: { large: "https://images.rifthunt.com/x.webp" }, ...over
});
const pyke = card("Pyke, Returned", "unl-145-219");
const erratum = (text, effectiveDate, language = "EN") =>
  ({ language, correctedRulesText: text, correctedEffectText: null, source: "Doc " + effectiveDate, sourceUrl: "https://example.com/doc", effectiveDate });

function api(t, { cards = [], status = cards.length ? 200 : 404, named, errataStatus = 200 }) {
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "api.rifthunt.com") return { ok: status === 200, status, json: async () => ({ data: cards }) };
    const body = { cards: { id: named ?? { name: url.searchParams.get("exact"), errata: [] } } };
    return { ok: errataStatus === 200, status: errataStatus, json: async () => body };
  });
}

test("either way of writing the name finds the base printing, not alternate art", async t => {
  api(t, { cards: [card("Pyke, Returned (Alternate Art)", "unl-145a", { oracle_name: "Pyke, Returned", variant: "alternate" }), pyke] });
  for (const name of ["Pyke, Returned", "Pyke - Returned", "pyke returned"]) {
    const r = await findCard(name);
    assert.equal(r.riftbound_id, "unl-145-219");
    assert.equal(r.unofficial_source, "RiftHunt");
    assert.equal(r.metadata_snapshot_utc, undefined);
  }
});
test("search operators are removed from the query", () => {
  assert.equal(searchQuery("Pyke - Returned"), "Pyke Returned");
  assert.equal(searchQuery("Fight or Flight"), "Fight Flight");
  assert.equal(searchQuery('-set:rad "Nine-Tailed Fox"!'), "set rad Nine-Tailed Fox");
});
test("only special art gives an error", async t => {
  api(t, { cards: [card("Pyke, Returned", "unl-001a", { variant: "showcase" })] });
  assert.match((await findCard("Pyke, Returned")).error, /No ordinary base printing/);
});
test("set works by ID and by name, and a wrong set gives an error", async t => {
  api(t, { cards: [pyke] });
  assert.ok((await findCard("Pyke, Returned", "UNL")).name);
  assert.ok((await findCard("Pyke, Returned", "Unleashed")).name);
  assert.ok((await findCard("Pyke, Returned", "Origins")).error);
});
test("a regular printing comes before promos, which are listed", async t => {
  api(t, { cards: [card("Pyke, Returned", "opp-145", { set: "opp", set_name: "Promo", variant: null }), pyke] });
  const r = await findCard("Pyke, Returned");
  assert.equal(r.riftbound_id, "unl-145-219");
  assert.deepEqual(r.other_base_printings, [{ riftbound_id: "opp-145", set: "Promo" }]);
});
test("a legend is found by its title alone", async t => {
  api(t, { cards: [card("Ahri, Nine-Tailed Fox", "ogn-255"), card("Ahri, Nine-Tailed Fox (Metal)", "opp-255", { oracle_name: "Ahri, Nine-Tailed Fox", set: "opp", variant: null })] });
  assert.equal((await findCard("Nine-Tailed Fox")).riftbound_id, "ogn-255");
});
test("ambiguous names are not guessed", async t => {
  api(t, { cards: [pyke, card("Pyke, Other", "unl-146")] });
  assert.match((await findCard("Pyke")).error, /ambiguous/);
});
test("a card that only mentions the words is not substituted", async t => {
  api(t, { cards: [pyke] });
  assert.match((await findCard("Bilgewater")).error, /No card with this name/);
});
test("an unknown name is not reported as an outage", async t => {
  api(t, {});
  const r = await findCard("Nope");
  assert.match(r.error, /No card with this name in RiftHunt/);
  assert.equal(r.metadata_snapshot_utc, undefined);
});
test("an outage uses the dated snapshot and still checks errata", async t => {
  api(t, { status: 403, named: { name: "Pyke, Returned", errata: [erratum("new", "2026-01-01")] } });
  const r = await findCard("Pyke - Returned");
  assert.equal(r.riftbound_id, "unl-145-219");
  assert.ok(r.metadata_snapshot_utc);
  assert.equal(r.unofficial_source, "Riftcodex");
  assert.equal(r.errata.text, "new");
  assert.match((await findCard("Forbidden Technique")).error, /unavailable.*newest set/);
});
test("a missing image or another image host is refused", async t => {
  api(t, { cards: [card("X", "x-1", { images: { large: "https://example.com/x.png" } })] });
  assert.match((await findCard("X")).error, /not allowed/);
  api(t, { cards: [card("X", "x-1", { images: null })] });
  assert.match((await findCard("X")).error, /No image/);
});
test("the newest English errata is used", async t => {
  api(t, { named: { name: "X", errata: [erratum("old", "2025-10-21"), erratum("new", "2026-10-09"), erratum("other", "2026-11-11", "TC")] } });
  const r = await findErrata("X");
  assert.equal(r.errata_check, "found");
  assert.deepEqual([r.errata.text, r.errata.date], ["new", "2026-10-09"]);
});
test("no errata and a failed errata check are told apart", async t => {
  api(t, {});
  assert.deepEqual(await findErrata("X"), { errata_check: "none listed" });
  api(t, { errataStatus: 500 });
  assert.deepEqual(await findErrata("X"), { errata_check: "unavailable" });
  api(t, { named: { name: "Different Card", errata: [] } });
  assert.deepEqual(await findErrata("X"), { errata_check: "unavailable" });
});
test("a starter legend's errata are found under OpenRift's name for it", async t => {
  api(t, {
    cards: [card("Annie, Dark Child (Starter)", "ogs-017-024", { oracle_name: "Annie, Dark Child" })],
    named: { name: "Dark Child, Starter", errata: [erratum("new", "2026-01-01")] }
  });
  assert.equal((await findCard("Annie, Dark Child")).errata_check, "found");
  assert.equal(new URL(fetch.mock.calls[1].arguments[0]).searchParams.get("exact"), "Dark Child, Starter");
});
test("only the italic marks around reminder text are removed", () => {
  assert.equal(
    removeItalicMarks("[Hidden] _(Hide for :rb_rune_rainbow: (now).)_\nGive +3 :rb_might:. _(Then :rb_exhaust:.)_"),
    "[Hidden] (Hide for :rb_rune_rainbow: (now).)\nGive +3 :rb_might:. (Then :rb_exhaust:.)");
  const plain = "Pay :rb_energy_1: (or :rb_might:) :rb_rune_fury:.";
  assert.equal(removeItalicMarks(plain), plain);
});
