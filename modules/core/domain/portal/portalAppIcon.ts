/**
 * The icon an installed app shows: the Kudoo "k" with a name under it. A company's pages on the portal install under its
 * name, drawn here on request; the panel's "panel" icons are drawn from the same picture once and kept in sinfonia.
 * One picture, so a change to the layout reaches every icon.
 *
 * @module portalAppIcon
 */

import sharp from "sharp";
import {portalAppIconUrl, type PortalAppIconSize, type PortalAppIconVariant, type PortalAppInstall} from "armonia/src/modules/core/helpers/portalAppInstall";

/** The "k" of kudoo_branding/svg/kudoo-cart-app-red.svg, in its own units: x 5.2–60.9, baseline 0, top −71. */
const K_PATH = "M7.8 0Q6.7 0 5.95 -0.75Q5.2 -1.5 5.2 -2.6V-68.4Q5.2 -69.5 5.95 -70.25Q6.7 -71 7.8 -71H22.3Q23.4 -71 24.15 -70.25Q24.9 -69.5 24.9 -68.4V-35.4L36.3 -50.3Q36.7 -50.8 37.4 -51.4Q38.1 -52 39.4 -52H56.2Q57.2 -52 57.85 -51.35Q58.5 -50.7 58.5 -49.7Q58.5 -49.3 58.35 -48.8Q58.2 -48.3 57.9 -48.1L42 -28.6L60.4 -3.8Q60.9 -3 60.9 -2.3Q60.9 -1.3 60.25 -0.65Q59.6 0 58.6 0H41.2Q39.7 0 39.05 -0.65Q38.4 -1.3 37.9 -1.7L24.9 -19.7V-2.6Q24.9 -1.5 24.15 -0.75Q23.4 0 22.3 0Z";
const BRAND_RED = "#D92D20";
/** Past this many characters a line is cut with "…": shorter, its letters would be too small to read at 192px. */
const LINE_MAX_CHARS = 16;
/** A name goes on at most this many lines, split between words. */
const MAX_LINES = 3;
/** Average width of a bold character, in em: enough to keep the name inside the icon without measuring the font. */
const BOLD_CHAR_EM = 0.68;
/** Height of a capital letter, in em: centres the name's lines on what is drawn, not on the font's whole line. */
const CAP_HEIGHT_EM = 0.73;
const LINE_HEIGHT_EM = 1.12;
/** The name's box, in the icon's 100 units: the whole icon inside the rounded corners. Its drawn letters fill it. */
const NAME_WIDTH = 88;
const NAME_HEIGHT = 76;
const NAME_CENTER_Y = 50;
/** The largest letters the first layout tries; the drawn name is then scaled to fill the box exactly. */
const NAME_MAX_SIZE = 40;
/** Pixels per icon unit when the name is drawn to be measured: fine enough to place it to a tenth of a unit. */
const MEASURE_SCALE = 4;
/** How dark the "k" behind the name is: black over the brand red, so it reads as a shadow, not as a second word. */
const SHADOW_K_OPACITY = 0.16;
/** DejaVu Sans is the font the maestro image installs; Verdana is its look-alike on a Mac. */
const NAME_FONT = "DejaVu Sans, Verdana, sans-serif";

function escapeXml(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function round(value: number): number {
    return Math.round(value * 10) / 10;
}

function cutLine(line: string): string {
    const characters = [...line];
    return characters.length > LINE_MAX_CHARS ? `${characters.slice(0, LINE_MAX_CHARS - 1).join("").trimEnd()}…` : line;
}

/** The largest size at which `lines` fit the name's box, both across and down. */
function fittingSize(lines: string[]): number {
    const longest = Math.max(...lines.map((line) => [...line].length), 1);
    const across = NAME_WIDTH / (longest * BOLD_CHAR_EM);
    const down = NAME_HEIGHT / ((lines.length - 1) * LINE_HEIGHT_EM + CAP_HEIGHT_EM);
    return Math.min(NAME_MAX_SIZE, across, down);
}

/** Every way to put `words` on 1 to {@link MAX_LINES} lines, in order. */
function lineSplits(words: string[], lines: number = MAX_LINES): string[][] {
    if (lines === 1 || words.length === 1) return [[words.join(" ")]];
    const splits: string[][] = [[words.join(" ")]];
    for (let first = 1; first < words.length; first++) {
        for (const rest of lineSplits(words.slice(first), lines - 1)) splits.push([words.slice(0, first).join(" "), ...rest]);
    }
    return splits;
}

/**
 * `name` laid out to show as much of it as possible, then as large as possible: on one to three lines split between
 * words. A line past {@link LINE_MAX_CHARS} is cut, so a long name goes on more lines whole rather than on one cut short.
 */
function fittedName(name: string): {lines: string[]; fontSize: number} {
    let best: {lines: string[]; fontSize: number; shown: number} | null = null;
    for (const split of lineSplits(name.trim().split(/\s+/))) {
        const lines = split.map(cutLine);
        const candidate = {lines, fontSize: fittingSize(lines), shown: lines.join("").replace(/[\s…]/g, "").length};
        if (!best || candidate.shown > best.shown || (candidate.shown === best.shown && candidate.fontSize > best.fontSize)) best = candidate;
    }
    return best ? {lines: best.lines, fontSize: round(best.fontSize)} : {lines: [], fontSize: 0};
}

/** The name's lines, centred together on {@link NAME_CENTER_Y} whatever their number and size. */
function nameText(name: string): string {
    const {lines, fontSize} = fittedName(name);
    const lineHeight = fontSize * LINE_HEIGHT_EM;
    const blockHeight = (lines.length - 1) * lineHeight + fontSize * CAP_HEIGHT_EM;
    const firstBaseline = NAME_CENTER_Y - blockHeight / 2 + fontSize * CAP_HEIGHT_EM;
    const spans = lines.map((line, index) => `<tspan x="50" y="${round(firstBaseline + index * lineHeight)}">${escapeXml(line)}</tspan>`).join("");
    return `<text text-anchor="middle" font-family="${NAME_FONT}" font-weight="700" font-size="${fontSize}" fill="#FFFFFF">${spans}</text>`;
}

/** Where the name's letters fall, in the icon's units. */
export type NameInk = {left: number; top: number; width: number; height: number};

/**
 * Draws the name alone and measures its letters: the layout is estimated from an average letter width, so the real
 * drawing (each font, each name) tells how much larger it can go. Null when nothing was drawn.
 */
export async function measureNameInk(name: string): Promise<NameInk | null> {
    const side = 300 * MEASURE_SCALE;
    // A canvas well past the icon on every side, so no estimate is ever clipped before it is measured.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-100 -100 300 300" width="${side}" height="${side}">${nameText(name)}</svg>`;
    const {info} = await sharp(Buffer.from(svg)).trim({threshold: 0}).png().toBuffer({resolveWithObject: true});
    if (info.trimOffsetLeft === undefined || info.trimOffsetTop === undefined || info.width >= side) return null;
    return {
        left: -100 - info.trimOffsetLeft / MEASURE_SCALE,
        top: -100 - info.trimOffsetTop / MEASURE_SCALE,
        width: info.width / MEASURE_SCALE,
        height: info.height / MEASURE_SCALE,
    };
}

/** The name, scaled and moved so its measured letters fill the name's box and sit in its middle. */
function filledName(name: string, ink: NameInk | null): string {
    if (!ink) return nameText(name);
    const scale = Math.min(NAME_WIDTH / ink.width, NAME_HEIGHT / ink.height);
    const centerX = ink.left + ink.width / 2;
    const centerY = ink.top + ink.height / 2;
    return `<g transform="translate(50 ${NAME_CENTER_Y}) scale(${Math.round(scale * 1000) / 1000}) translate(${round(-centerX)} ${round(-centerY)})">${nameText(name)}</g>`;
}

/**
 * The icon as SVG in a 100-unit box; without a label it is the brand's own app icon. With `ink` (see
 * {@link measureNameInk}) the name fills its box exactly; without, it keeps its estimated size.
 */
export function appIconSvg(label: string | undefined, variant: PortalAppIconVariant, ink: NameInk | null = null): string {
    const name = label?.trim();
    const content = name
        // The name as large as it fits, over the brand's "k" in shadow.
        ? `<g transform="translate(23 79) scale(0.8169)"><path d="${K_PATH}" fill="#000000" fill-opacity="${SHADOW_K_OPACITY}"/></g>${filledName(name, ink)}`
        : `<g transform="translate(23 79) scale(0.8169)"><path d="${K_PATH}" fill="#FFFFFF"/></g>`;
    const background = variant === "any"
        ? `<rect width="100" height="100" rx="22.5" fill="${BRAND_RED}"/>`
        : `<rect width="100" height="100" fill="${BRAND_RED}"/>`;
    // Maskable icons keep their content inside the centre circle (radius 40), which a launcher never crops.
    const body = variant === "maskable" ? `<g transform="translate(50 50) scale(${name ? 0.7 : 0.84}) translate(-50 -50)">${content}</g>` : content;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">${background}${body}</svg>`;
}

/** The icon as a `size`-pixel PNG, its name measured first so it fills the icon. */
export async function renderAppIcon(label: string | undefined, variant: PortalAppIconVariant, size: PortalAppIconSize): Promise<Buffer> {
    const name = label?.trim();
    const ink = name ? await measureNameInk(name) : null;
    // The SVG is 100px wide; the density scales it up before rasterizing, so the edges stay sharp.
    return sharp(Buffer.from(appIconSvg(label, variant, ink)), {density: (72 * size) / 100}).resize(size, size).png().toBuffer();
}

/**
 * The install manifest of a company's app: its name, its icons with the name under the "k", and where it opens. On the
 * apex its pages' base is also its scope, so the company's pages stay in the app and the rest of the portal does not.
 */
export function portalAppManifest(install: PortalAppInstall): Record<string, unknown> {
    return {
        id: install.path,
        name: install.name,
        short_name: install.name,
        start_url: install.path,
        scope: install.path,
        display: "standalone",
        background_color: "#ffffff",
        theme_color: "#ffffff",
        icons: [
            {src: portalAppIconUrl(install, "any", 192), sizes: "192x192", type: "image/png", purpose: "any"},
            {src: portalAppIconUrl(install, "any", 512), sizes: "512x512", type: "image/png", purpose: "any"},
            {src: portalAppIconUrl(install, "maskable", 512), sizes: "512x512", type: "image/png", purpose: "maskable"},
        ],
    };
}
