export interface Theme {
  primary: string;
  background: string;
}

export type TokenName =
  | "primary"
  | "on-primary"
  | "primary-ink"
  | "tint"
  | "surface"
  | "surface-dark"
  | "panel"
  | "ink"
  | "ink-muted"
  | "ink-light"
  | "line"
  | "line-soft";

export const DEFAULT_THEME: Theme = { primary: "#7c4a1e", background: "#fdf6ee" };

// Names are shown to shop owners, so they stay short and neutral.
export const THEME_PRESETS: { name: string; theme: Theme }[] = [
  { name: "Walnut", theme: DEFAULT_THEME },
  { name: "Ocean", theme: { primary: "#1f5f99", background: "#fdf6ee" } },
  { name: "Forest", theme: { primary: "#2e6b3a", background: "#fdf6ee" } },
  { name: "Plum", theme: { primary: "#6a2c6e", background: "#fdf6ee" } },
  { name: "Crimson", theme: { primary: "#a3182b", background: "#fdf6ee" } },
  { name: "Slate", theme: { primary: "#46556b", background: "#fdf6ee" } },
  { name: "Olive", theme: { primary: "#5b6b12", background: "#fdf6ee" } },
  { name: "Charcoal", theme: { primary: "#2e2e2e", background: "#fdf6ee" } },
];

const HEX = /^#[0-9a-fA-F]{6}$/;
const BLACK = "#000000";
const WHITE = "#ffffff";

type RGB = [number, number, number];

function parse(hex: string): RGB {
  const h = hex.toLowerCase();
  return [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as RGB;
}

function toHex(c: RGB): string {
  return "#" + c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
}

// Plain sRGB mixing: the results are checked for contrast after rounding, so nothing here needs to be perceptual.
function mix(from: string, to: string, t: number): string {
  const a = parse(from);
  const b = parse(to);
  return toHex(a.map((v, i) => v + (b[i] - v) * t) as RGB);
}

function luminance(hex: string): number {
  const [r, g, b] = parse(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// A shop may pick any colour; only its format can be wrong.
export function themeProblem(t: Theme): string | null {
  return HEX.test(t.primary) && HEX.test(t.background) ? null : "Enter colours as # and six hex digits, such as #7c4a1e.";
}

// Walks white -> primary -> black (on dark grounds the other way) and takes the first step that meets the target on
// every ground. Each step is rounded to #rrggbb before the check, so the target holds
// for the colour shown. The far end always meets the target, so the fallback is unreachable.
function inkFor(primary: string, grounds: string[], target: number, dark = false): string {
  const [near, far] = dark ? [BLACK, WHITE] : [WHITE, BLACK];
  for (let i = 0; i <= 100; i++) {
    const shade = i <= 50 ? mix(near, primary, i / 50) : mix(primary, far, (i - 50) / 50);
    if (grounds.every((ground) => contrast(shade, ground) >= target)) return shade;
  }
  return far;
}

// The shop gives one colour. The greys are the same for every shop; the stored background is not used.
export function themeTokens(t: Theme, dark = false): Record<TokenName, string> {
  const given = t.primary.toLowerCase();
  const night = "#1c1f22";
  // In the dark, a dark main colour is lightened until its buttons stand out.
  const primary = dark && contrast(given, night) < 3 ? inkFor(given, [night], 3, true) : given;
  const onPrimary = contrast(WHITE, primary) >= contrast(BLACK, primary) ? WHITE : BLACK;
  if (dark) {
    const surface = "#121416";
    const tint = mix(night, primary, 0.14);
    return {
      primary,
      "on-primary": onPrimary,
      "primary-ink": inkFor(primary, [night, surface, tint], 4.5, true),
      tint,
      surface,
      "surface-dark": "#2b2f33",
      panel: night,
      ink: "#eceef0",
      "ink-muted": "#b0b7bd",
      "ink-light": "#a8b0b6",
      line: "#3a3f44",
      "line-soft": "#2b2f33",
    };
  }
  const surface = "#f4f5f5";
  // The chosen row.
  const tint = mix(WHITE, primary, 0.1);
  return {
    primary,
    "on-primary": onPrimary,
    // The shop's colour as text, icon, link and focus ring: links stand on all three grounds.
    "primary-ink": inkFor(primary, [WHITE, surface, tint], 4.5),
    tint,
    surface,
    "surface-dark": "#e8eaeb",
    panel: WHITE,
    ink: "#17191c",
    "ink-muted": "#5a6167",
    "ink-light": "#61686f",
    line: "#d9dddf",
    "line-soft": "#eceeef",
  };
}
