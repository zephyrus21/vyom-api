import { describe, expect, it } from "vitest";
import { ASSET_STATES, STEPS, assetNo, parseAssetNo, stepRight } from "./asset-rules.ts";

describe("asset states", () => {
  it("has the design's table", () => {
    expect(STEPS).toEqual({
      shop: ["person", "repair", "broken", "lost", "gone"],
      person: ["shop", "person", "repair", "broken", "lost"],
      repair: ["shop", "broken", "gone"],
      broken: ["shop", "repair", "gone"],
      lost: ["shop", "gone"],
      gone: ["shop"],
    });
    expect(Object.keys(STEPS)).toEqual([...ASSET_STATES]);
  });

  it("asks for the right of the design for every allowed step", () => {
    const got = ASSET_STATES.flatMap((from) => STEPS[from].map((to) => `${from}>${to} ${stepRight(from, to).slice(7)}`));
    expect(got).toEqual([
      "shop>person assign", "shop>repair maintain", "shop>broken edit", "shop>lost edit", "shop>gone delete",
      "person>shop assign", "person>person assign", "person>repair maintain", "person>broken edit", "person>lost edit",
      "repair>shop maintain", "repair>broken edit", "repair>gone delete",
      "broken>shop edit", "broken>repair maintain", "broken>gone delete",
      "lost>shop edit", "lost>gone delete",
      "gone>shop delete",
    ]);
  });

  it("writes and reads an asset's number", () => {
    expect([assetNo(7), assetNo(12345)]).toEqual(["A-0007", "A-12345"]);
    expect([parseAssetNo("A-0007"), parseAssetNo(" a7 "), parseAssetNo("7"), parseAssetNo("A-"), parseAssetNo("A-99999999999")]).toEqual([7, 7, null, null, null]);
  });
});
