import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pickCardImage } from "../src/lib.js";

// Regression (2026-12-19): McDonald's Promos 2014/2017 Pikachu 005/012
// showed the Celebrations Pikachu 005/025 image. TCGdex has no image for
// either McDonald's printing, and ingest's old global name+number fallback
// normalized both numbers to "5", found Celebrations as the unique
// Pikachu #5 with an image, and assigned it to both. Collector numbers
// repeat across sets, so that fallback must never come back: a card with
// no TCGdex image from its own joined set uses its TCGplayer product
// image (correct by productId) or the placeholder.
test("ingest has no global name+number image fallback", () => {
  const ingest = readFileSync(new URL("../scripts/ingest.mjs", import.meta.url), "utf8");
  assert.ok(!ingest.includes("dexGlobalImage"), "global image map removed");
  assert.ok(!ingest.includes("global-unique"), "global-unique method removed");
});

test("McDonald's Pikachu without TCGdex image uses its own TCGplayer image", () => {
  for (const productId of [110410, 152685]) {
    assert.deepEqual(
      pickCardImage(null, { productId, imageCount: 1,
        imageUrl: `https://tcgplayer-cdn.tcgplayer.com/product/${productId}_200w.jpg` }),
      { url: `https://tcgplayer-cdn.tcgplayer.com/product/${productId}_200w.jpg`,
        source: "tcgplayer" });
  }
});
