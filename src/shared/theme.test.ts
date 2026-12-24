import { describe, expect, it } from "vitest";
import { DEFAULT_THEME, THEME_PRESETS, contrast, themeProblem, themeTokens, type Theme } from "./theme.ts";

const HEX = /^#[0-9a-f]{6}$/;

// The contrast rules every accepted theme must meet, whether it is a preset or not.
function expectReadable(theme: Theme): void {
  expect(themeProblem(theme)).toBeNull();
  const t = themeTokens(theme);
  for (const value of Object.values(t)) expect(value).toMatch(HEX);
  expect(contrast(t["on-primary"], t.primary)).toBeGreaterThanOrEqual(4.5);
  expect(contrast(t.ink, t.surface)).toBeGreaterThanOrEqual(10);
  expect(contrast(t["ink-muted"], t.surface)).toBeGreaterThanOrEqual(5.5);
  expect(contrast(t["ink-light"], t.surface)).toBeGreaterThanOrEqual(4.5);
  expect(contrast(t.ink, t.surface)).toBeGreaterThan(contrast(t["ink-muted"], t.surface));
  expect(contrast(t["ink-muted"], t.surface)).toBeGreaterThan(contrast(t["ink-light"], t.surface));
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

describe("default ink shades", () => {
  it("gives muted and light ink shades that differ from the primary and from each other", () => {
    const t = themeTokens(DEFAULT_THEME);
    expect(t["ink-muted"]).not.toBe(t.primary);
    expect(t["ink-light"]).not.toBe(t.primary);
    expect(t["ink-muted"]).not.toBe(t["ink-light"]);
  });
});

describe("theme validation", () => {
  it("rejects a dark background", () => {
    expect(themeProblem({ primary: "#ffffff", background: "#222222" })).toBe("Choose a lighter background.");
  });

  it("rejects a primary close to the background", () => {
    expect(themeProblem({ primary: "#fff3d6", background: "#ffffff" })).toBe(
      "Main colour is too close to the background.",
    );
  });

  // Pins each limit: the closest accepted and rejected values on either side.
  it("accepts a background at luminance 0.7 and rejects one just below", () => {
    expect(themeProblem({ primary: "#000000", background: "#dadada" })).toBeNull();
    expect(themeProblem({ primary: "#000000", background: "#d9d9d9" })).toBe("Choose a lighter background.");
  });

  it("accepts a primary at contrast 3 and rejects one just below", () => {
    expect(themeProblem({ primary: "#949494", background: "#ffffff" })).toBeNull();
    expect(themeProblem({ primary: "#959595", background: "#ffffff" })).toBe(
      "Main colour is too close to the background.",
    );
  });

  it("rejects a value that is not a hex colour", () => {
    expect(themeProblem({ primary: "red", background: "#ffffff" })).not.toBeNull();
  });
});

describe("theme tokens", () => {
  it("reads well with a pure yellow-green primary on white", () => {
    const t = themeTokens({ primary: "#5f8700", background: "#ffffff" });
    expect(contrast(t["on-primary"], t.primary)).toBeGreaterThanOrEqual(4.5);
  });

  it("matches known ratios", () => {
    expect(contrast("#000000", "#ffffff")).toBe(21);
    expect(contrast("#767676", "#ffffff")).toBeCloseTo(4.54, 2);
  });

  it("returns readable, well-formed tokens for a spread of accepted themes", () => {
    const primaries = [
      "#000000", "#0a0a0a", "#202020", "#4a4a4a", "#7a7a7a", "#8a8a8a",
      "#7c4a1e", "#1f5f99", "#0000ff", "#ff0000", "#00ff00", "#00ffff", "#ff00ff", "#ffff00",
      "#5f8700", "#2e6b3a", "#a3182b",
    ];
    const backgrounds = ["#ffffff", "#fdf6ee", "#f5f5f5", "#e8f5e9", "#ffff99", "#eeeeee"];
    const accepted = primaries.flatMap((primary) =>
      backgrounds.map((background) => ({ primary, background })).filter((t) => themeProblem(t) === null),
    );
    // Guards against the loop passing only because nothing was accepted.
    expect(accepted.length).toBeGreaterThanOrEqual(30);
    for (const theme of accepted) expectReadable(theme);
  });
});
