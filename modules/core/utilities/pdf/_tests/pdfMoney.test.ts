import {describe, expect, it} from "vitest";
import {pdfMoney, safePdfText} from "@coreModule/utilities/pdf/pdfWriter";

describe("pdfMoney (TD-B38)", () => {
    it("prints two decimals unless told otherwise", () => {
        expect(pdfMoney(1234.5, "EUR")).toBe("EUR 1,234.50");
        expect(pdfMoney(7)).toBe("7.00");
    });

    it("prints the currency's own decimals", () => {
        expect(pdfMoney(1234, "JPY", 0)).toBe("JPY 1,234");
        expect(pdfMoney(1.2345, "KWD", 3)).toBe("KWD 1.235");
    });

    // D215, TD-B299: an Italian quote read "EUR 1,050.00".
    it("writes the amount as the reader's language does", () => {
        expect(pdfMoney(1050, "EUR", 2, "it-IT")).toBe("EUR 1050,00");
        expect(pdfMoney(12345.5, "EUR", 2, "it-IT")).toBe("EUR 12.345,50");
        expect(pdfMoney(1234.5, "EUR", 2, "de-CH")).toBe("EUR 1’234.50");
        expect(pdfMoney(1234.5, "EUR", 2, "sq-AL")).toBe("EUR 1234,50");
        expect(pdfMoney(12345.5, "EUR", 2, "sq-AL")).toBe("EUR 12\u00A0345,50");
        expect(pdfMoney(1234, "JPY", 0, "it-IT")).toBe("JPY 1234");
    });

    it("never prints a character the standard fonts cannot encode", () => {
        // French groups with a narrow no-break space (U+202F); the PDF gets a no-break space instead.
        expect(pdfMoney(1234.5, "EUR", 2, "fr-FR")).toBe("EUR 1\u00A0234,50");
        expect(safePdfText(pdfMoney(1234567.5, "CHF", 2, "fr-FR"))).not.toContain("?");
        expect(safePdfText(pdfMoney(1234567.5, "CHF", 2, "de-CH"))).not.toContain("?");
    });
});
