import "../shims/alias";
import assert from "node:assert/strict";
import test from "node:test";

const { decodeTimeNavigationCatalog: decode } =
  require("../../src/services/api/resources/timeNavigationApi") as typeof import("../../src/services/api/resources/timeNavigationApi");

const catalog = {
  shortcuts: [
    { id: "1D", timeframe: "1m", tooltip: "1 day in 1 minute intervals" },
    { id: "All", timeframe: "1M", tooltip: "All data in 1 month intervals" },
  ],
  goTo: { hotkey: { label: "Alt+G", key: "g", altKey: true }, specificTimeTimeframes: ["1m", "4H"] },
  timeZone: { exchange: "Asia/Ho_Chi_Minh", data: "UTC" },
};

test("the backend's time navigation catalog is kept as it is", () => {
  assert.deepEqual(decode(catalog), catalog);
  const { timeZone: _zone, ...older } = catalog;
  assert.deepEqual(decode(older), older, "an older backend names no exchange zone");
});

test("another answer is an error, not a catalog with holes", () => {
  const { goTo: _goTo, ...withoutGoTo } = catalog;
  const answers = [
    null, "", [], {}, { error: "unavailable" }, withoutGoTo,
    { ...catalog, goTo: {} }, { ...catalog, goTo: { hotkey: catalog.goTo.hotkey } },
    { ...catalog, shortcuts: undefined }, { ...catalog, shortcuts: [null] },
  ];
  for (const answer of answers) assert.throws(() => decode(answer), /Unexpected answer/, JSON.stringify(answer));
});

test("ranges this page does not know are left out", () => {
  const newer = [{ id: "10Y", timeframe: "1M", tooltip: "10 years" }, { id: "5Y", timeframe: "9W", tooltip: "5 years" }];
  assert.deepEqual(decode({ ...catalog, shortcuts: [...newer, ...catalog.shortcuts] }), catalog);
});
