import { describe, expect, it } from "vitest";
import { DEFAULT_THEME, THEME_PRESETS, contrast, themeProblem, themeTokens, type Theme } from "./theme.ts";

const HEX = /^#[0-9a-f]{6}$/;

const MAIN_COLOURS = ["#ffffff", "#000000", "#ffe680", "#808080", "#1f5f99", "#a3182b", "#00ff00"];

// Text must be readable for any main colour a shop can choose.
function expectReadable(theme: Theme, dark = false): void {
  expect(themeProblem(theme)).toBeNull();
  const t = themeTokens(theme, dark);
  for (const value of Object.values(t)) expect(value).toMatch(HEX);
  expect(contrast(t["on-primary"], t.primary)).toBeGreaterThanOrEqual(4.5);
  for (const ink of ["primary-ink", "ink", "ink-muted", "ink-light"] as const) {
    for (const ground of ["panel", "surface", "tint"] as const) {
      expect(contrast(t[ink], t[ground]), `${ink} on ${ground}`).toBeGreaterThanOrEqual(4.5);
    }
  }
}

describe("theme presets", () => {
  it("has eight presets, starting with the default", () => {
    expect(THEME_PRESETS).toHaveLength(8);
    expect(THEME_PRESETS[0].theme).toEqual(DEFAULT_THEME);
  });

  it.each(THEME_PRESETS)("$name is readable", ({ theme }) => {
    expectReadable(theme);
  });
});

describe("any main colour", () => {
  it.each(MAIN_COLOURS)("%s is readable", (primary) => {
    expectReadable({ primary, background: "#fdf6ee" });
  });

  it("keeps the greys the same for every shop, whatever background is stored", () => {
    for (const theme of [{ primary: "#1f5f99", background: "#202020" }, { primary: "#000000", background: "#ffff99" }]) {
      expect(themeTokens(theme)).toMatchObject({
        surface: "#f4f5f5",
        "surface-dark": "#e8eaeb",
        panel: "#ffffff",
        ink: "#17191c",
        "ink-muted": "#5a6167",
        "ink-light": "#61686f",
        line: "#d9dddf",
        "line-soft": "#eceeef",
      });
    }
  });

  it("works out the tint as 10 % of the main colour on white", () => {
    expect(themeTokens({ primary: "#000000", background: "#ffffff" }).tint).toBe("#e6e6e6");
  });
});

describe("in the dark", () => {
  it.each([...MAIN_COLOURS, "#ffee00", "#2e2e2e", ...THEME_PRESETS.map((p) => p.theme.primary)])("%s is readable, and its buttons stand out from the page", (primary) => {
    const theme = { primary, background: "#fdf6ee" };
    expectReadable(theme, true);
    const t = themeTokens(theme, true);
    expect(contrast(t.primary, t.panel)).toBeGreaterThanOrEqual(3);
    expect(contrast(t.panel, "#000000")).toBeLessThan(1.5);
  });

  it("keeps a main colour that already stands out", () => {
    expect(themeTokens({ primary: "#ffe680", background: "#fdf6ee" }, true).primary).toBe("#ffe680");
  });
});

describe("theme validation", () => {
  it("accepts any well-formed colour", () => {
    expect(themeProblem({ primary: "#ffffff", background: "#222222" })).toBeNull();
  });

  it("rejects a value that is not a hex colour", () => {
    expect(themeProblem({ primary: "red", background: "#ffffff" })).not.toBeNull();
    expect(themeProblem({ primary: "#ffffff", background: "#fff" })).not.toBeNull();
  });
});

describe("theme tokens", () => {
  it("matches known ratios", () => {
    expect(contrast("#000000", "#ffffff")).toBe(21);
    expect(contrast("#767676", "#ffffff")).toBeCloseTo(4.54, 2);
  });
});
