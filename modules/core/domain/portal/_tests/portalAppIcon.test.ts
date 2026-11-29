import {describe, expect, it} from "vitest";
import sharp from "sharp";
import {appIconSvg, measureNameInk, portalAppManifest, renderAppIcon} from "../portalAppIcon";

describe("portal app icon", () => {
    it("draws the name as large as it fits over the k in shadow, on more lines when that shows more of it, escaped", () => {
        expect(appIconSvg("A <b> & co", "any")).toContain(">A &lt;b&gt;</tspan>");
        expect(appIconSvg("Pronix", "any")).toMatch(/<text[^>]*><tspan[^>]*>Pronix<\/tspan><\/text>/);
        // Two words read larger on two lines.
        expect(appIconSvg("Dental Smile", "any")).toMatch(/>Dental<\/tspan><tspan[^>]*>Smile<\/tspan>/);
        // A long name goes whole on up to three lines rather than cut on one; a single long word is cut.
        expect(appIconSvg("Brigade Ndertimi Shpk Tirane", "any")).toMatch(/>Brigade<\/tspan><tspan[^>]*>Ndertimi<\/tspan><tspan[^>]*>Shpk Tirane<\/tspan>/);
        expect(appIconSvg("Supercalifragilisticexpialidocious", "any")).toContain(">Supercalifragil…</tspan>");
        // Without a name it is the brand's own icon: no text at all.
        expect(appIconSvg(undefined, "any")).not.toContain("<text");
        expect(appIconSvg("  ", "maskable")).not.toContain("<text");
    });

    it("scales the drawn name until its letters fill the icon's name box", async () => {
        for (const name of ["Pronix", "Dental Smile", "Brigade Ndertimi Shpk Tirane"]) {
            const ink = await measureNameInk(name);
            if (!ink) throw new Error(`nothing drawn for ${name}`);
            const scale = Number(/scale\(([\d.]+)\) translate/.exec(appIconSvg(name, "any", ink))?.[1]);
            // One side of the 88 × 76 box is reached, the other is not passed.
            expect(Math.max((ink.width * scale) / 88, (ink.height * scale) / 76)).toBeCloseTo(1, 2);
        }
    });

    it("renders a square PNG of the asked size", async () => {
        const meta = await sharp(await renderAppIcon("Adria", "maskable", 192)).metadata();
        expect([meta.format, meta.width, meta.height]).toEqual(["png", 192, 192]);
    });

    it("opens a company's app on its pages, and keeps them its scope", () => {
        expect(portalAppManifest({name: "Adria", path: "/"})).toMatchObject({id: "/", name: "Adria", short_name: "Adria", start_url: "/", scope: "/", display: "standalone"});
        const apex = portalAppManifest({name: "Dental Smile", path: "/dentists/dental-smile"});
        expect(apex).toMatchObject({id: "/dentists/dental-smile", start_url: "/dentists/dental-smile", scope: "/dentists/dental-smile"});
        expect(apex.icons).toEqual(expect.arrayContaining([expect.objectContaining({purpose: "maskable", sizes: "512x512", src: expect.stringContaining("path=%2Fdentists%2Fdental-smile")})]));
    });
});
