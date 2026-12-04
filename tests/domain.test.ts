import { describe, expect, it } from "vitest";
import {
  allocateInvoiceDiscount,
  allocateProportionally,
  allocateReturnValue,
  calculateInventoryIssueValue,
  calculateLineMinor,
  compileArabicFuzzyQuery,
  extractTokenVariants,
  matchesArabicGuessing,
  normalizeArabicSearch,
  roundHalfUp,
  scoreArabicFuzzyMatch,
} from "@nabta/domain";

describe("money and quantity rules", () => {
  it("rounds half up exactly without floating point", () => {
    expect(roundHalfUp(1n, 2n)).toBe(1n);
    expect(roundHalfUp(4n, 3n)).toBe(1n);
    expect(roundHalfUp(5n, 3n)).toBe(2n);
    expect(roundHalfUp(-1n, 2n)).toBe(-1n);
  });

  it("prices weighted goods at integer milli-units", () => {
    expect(calculateLineMinor(16_000n, 375n)).toBe(6_000n);
    expect(calculateLineMinor(333n, 1n)).toBe(0n);
    expect(calculateLineMinor(500n, 1n)).toBe(1n);
  });

  it("distributes invoice discount deterministically", () => {
    const lines = [
      { lineId: "b", unitPriceMinor: 100n, qtyMilli: 1_000n },
      { lineId: "a", unitPriceMinor: 100n, qtyMilli: 1_000n },
      { lineId: "c", unitPriceMinor: 100n, qtyMilli: 1_000n },
    ];
    const result = allocateInvoiceDiscount(lines, 2n);
    expect(result.map((line) => [line.lineId, line.discountMinor])).toEqual([["b", 1n], ["a", 1n], ["c", 0n]]);
    expect(result.reduce((sum, line) => sum + line.discountMinor, 0n)).toBe(2n);
    expect(result.reduce((sum, line) => sum + line.netMinor, 0n)).toBe(298n);
  });

  it("rejects discounts above the invoice", () => {
    expect(() => allocateInvoiceDiscount([{ lineId: "1", unitPriceMinor: 100n, qtyMilli: 1_000n }], 101n)).toThrow();
  });
});

describe("partial return allocation", () => {
  it("makes repeated partial returns add exactly to the original line", () => {
    const first = allocateReturnValue({ originalValueMinor: 100n, soldQtyMilli: 3_000n, previouslyReturnedQtyMilli: 0n, previouslyRefundedMinor: 0n, returnQtyMilli: 1_000n });
    const second = allocateReturnValue({ originalValueMinor: 100n, soldQtyMilli: 3_000n, previouslyReturnedQtyMilli: 1_000n, previouslyRefundedMinor: first, returnQtyMilli: 1_000n });
    const last = allocateReturnValue({ originalValueMinor: 100n, soldQtyMilli: 3_000n, previouslyReturnedQtyMilli: 2_000n, previouslyRefundedMinor: first + second, returnQtyMilli: 1_000n });
    expect([first, second, last]).toEqual([33n, 34n, 33n]);
    expect(first + second + last).toBe(100n);
  });

  it("rejects a return above remaining quantity", () => {
    expect(() => allocateReturnValue({ originalValueMinor: 100n, soldQtyMilli: 1_000n, previouslyReturnedQtyMilli: 500n, previouslyRefundedMinor: 50n, returnQtyMilli: 501n })).toThrow();
  });
});

describe("stock valuation", () => {
  it("uses moving weighted value and clears final residual", () => {
    expect(calculateInventoryIssueValue(1_000n, 3_000n, 1_000n)).toBe(333n);
    expect(calculateInventoryIssueValue(667n, 2_000n, 2_000n)).toBe(667n);
  });

  it("allocates landed expense to the exact original amount", () => {
    const result = allocateProportionally(5n, [{ id: "a", weight: 10n }, { id: "b", weight: 20n }]);
    expect(result.get("a")).toBe(2n);
    expect(result.get("b")).toBe(3n);
    expect([...result.values()].reduce((sum, value) => sum + value, 0n)).toBe(5n);
  });
});

describe("Arabic search", () => {
  it("normalizes common Arabic spelling variants but not barcodes", () => {
    expect(normalizeArabicSearch("  أَرُزّ  مصري  ")).toBe("ارز مصري");
    expect(normalizeArabicSearch("جبنة بيضاء")).toBe(normalizeArabicSearch("جبنه بيضاء"));
    expect(normalizeArabicSearch("06221000000011")).toBe("06221000000011");
  });

  it("extracts Arabic token variants without prefixes", () => {
    expect(extractTokenVariants("الجبنة")).toContain("الجبنة");
    expect(extractTokenVariants("الجبنة")).toContain("جبنة");
    expect(extractTokenVariants("بالشوكولاتة")).toContain("شوكولاتة");
    expect(extractTokenVariants("كيس")).toContain("اكياس");
    expect(extractTokenVariants("ابيض")).toContain("بيضه");
  });

  it("matches products by middle word, last word, or out-of-order guessing", () => {
    const product = "شيبسي بطاطس عائلي بالجبنة المتبلة 50 جم";
    expect(matchesArabicGuessing(product, "متبلة")).toBe(true);
    expect(matchesArabicGuessing(product, "جبنة")).toBe(true);
    expect(matchesArabicGuessing(product, "جبنة متبلة")).toBe(true);
    expect(matchesArabicGuessing(product, "متبلة شيبسي")).toBe(true);
    expect(matchesArabicGuessing(product, "50 عائلي")).toBe(true);
    expect(matchesArabicGuessing(product, "طماطم")).toBe(false);
  });

  it("matches common retail singular/plural and color wording", () => {
    expect(matchesArabicGuessing("اكياس بيضة صغيرة", "كيس ابيض")).toBe(true);
    expect(scoreArabicFuzzyMatch("اكياس بيضة صغيرة", "كيس ابيض")).toBeGreaterThanOrEqual(0.52);
  });

  it("scores a short Arabic typo but rejects an unrelated product", () => {
    expect(scoreArabicFuzzyMatch("شيبسي بطاطس بالجبنة", "شبس")).toBeGreaterThanOrEqual(0.7);
    expect(scoreArabicFuzzyMatch("شيبسي بطاطس بالجبنة", "طماطم")).toBe(0);
  });
});

// Reference copy of the original (pre-memoization) fuzzy scorer. The fast
// compiled matcher must return bit-identical scores for every pair.
function referenceFuzzyScore(text: string, query: string): number {
  const isSub = (needle: string, haystack: string): boolean => {
    let i = 0;
    for (const ch of haystack) { if (ch === needle[i]) i += 1; if (i === needle.length) return true; }
    return false;
  };
  const lev = (left: string, right: string, maximum: number): number => {
    if (Math.abs(left.length - right.length) > maximum) return maximum + 1;
    let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
    for (let row = 1; row <= left.length; row += 1) {
      const current = [row];
      let rowMinimum = current[0]!;
      for (let column = 1; column <= right.length; column += 1) {
        const value = Math.min(previous[column]! + 1, current[column - 1]! + 1, previous[column - 1]! + (left[row - 1] === right[column - 1] ? 0 : 1));
        current.push(value);
        rowMinimum = Math.min(rowMinimum, value);
      }
      if (rowMinimum > maximum) return maximum + 1;
      previous = current;
    }
    return previous[right.length]!;
  };
  const normalizedText = normalizeArabicSearch(text);
  const normalizedQuery = normalizeArabicSearch(query);
  if (!normalizedText || !normalizedQuery || normalizedQuery.length < 3) return 0;
  if (normalizedText.includes(normalizedQuery)) return 1;
  const textTokens = normalizedText.split(/\s+/).filter((token) => token.length >= 2);
  const queryTokens = normalizedQuery.split(/\s+/).filter((token) => token.length >= 3);
  if (!textTokens.length || !queryTokens.length) return 0;
  const tokenScores = queryTokens.map((queryToken) => {
    const variants = extractTokenVariants(queryToken).filter((variant) => variant.length >= 3);
    let best = 0;
    for (const textToken of textTokens) for (const variant of variants) {
      if (textToken.includes(variant) || variant.includes(textToken)) { best = Math.max(best, Math.min(variant.length, textToken.length) / Math.max(variant.length, textToken.length)); continue; }
      if (isSub(variant, textToken) || isSub(textToken, variant)) { best = Math.max(best, 0.72 + 0.12 * Math.min(variant.length, textToken.length) / Math.max(variant.length, textToken.length)); continue; }
      const length = Math.max(variant.length, textToken.length);
      const maxDistance = length <= 4 ? 1 : length <= 8 ? 2 : 3;
      const distance = lev(variant, textToken, maxDistance);
      if (distance <= maxDistance) best = Math.max(best, 1 - distance / length);
    }
    return best;
  });
  const average = tokenScores.reduce((sum, score) => sum + score, 0) / tokenScores.length;
  const strongest = Math.max(...tokenScores);
  if (queryTokens.length === 1) return strongest >= 0.7 ? strongest : 0;
  return strongest >= 0.82 && average >= 0.52 ? average : 0;
}

describe("compiled fuzzy matcher", () => {
  const texts = [
    "شيبسي بطاطس بالجبنة", "اكياس بيضة صغيرة", "زيت عباد الشمس كريستال 1 لتر", "لبن جهينة كامل الدسم",
    "بسكويت شاي ماري", "مكرونة الملكة اسباجتي", "صابون لوكس", "أرز الضحى مصري 5 كيلو", "قهوة بن محوج", "x",
    "", "عصير جهينه مانجو", "جبنه رومي المراعي", "بيبسي كانز", "كيس ابيض كبير",
  ];
  const queries = ["شبس", "طماطم", "كيس ابيض", "بسكوتت", "زيت كرستال", "لبن جهينه", "الضحي ارز", "مكرونه", "قهوه بن", "اب", "بالجبنه", "عصيرر مانجا", "1 لتر"];
  it("matches the reference scorer exactly for every text/query pair", () => {
    for (const query of queries) {
      const compiled = compileArabicFuzzyQuery(query);
      for (const text of texts) {
        const expected = referenceFuzzyScore(text, query);
        expect(scoreArabicFuzzyMatch(text, query), `${text} / ${query}`).toBe(expected);
        expect(compiled(normalizeArabicSearch(text)), `${text} / ${query} (compiled)`).toBe(expected);
      }
    }
  });
});
