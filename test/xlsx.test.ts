import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { workbook, type Sheet } from "../src/xlsx.ts";

const dir = mkdtempSync(join(tmpdir(), "vyom-xlsx-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let written = 0;
async function save(sheets: Sheet[]): Promise<string> {
  const file = join(dir, `book${written++}.xlsx`);
  writeFileSync(file, await workbook(sheets));
  return file;
}

const PARTS = [
  "[Content_Types].xml",
  "_rels/.rels",
  "xl/workbook.xml",
  "xl/_rels/workbook.xml.rels",
  "xl/styles.xml",
  "xl/worksheets/sheet1.xml",
];
// unzip reads [ and ] in a name as wildcards, so they are escaped.
const part = (file: string, name: string) =>
  execFileSync("unzip", ["-p", file, name.replace(/[[\]]/g, "\\$&")]).toString("utf8");
const sheet = (file: string, n = 1) => part(file, `xl/worksheets/sheet${n}.xml`);
const cell = (xml: string, ref: string) => xml.match(new RegExp(`<c r="${ref}"[^>]*?(?:/>|>.*?</c>)`))?.[0] ?? null;
const value = (c: string | null) => c?.match(/<v>([^<]*)<\/v>/)?.[1];
const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const text = (c: string | null) => unescape(c?.match(/<t xml:space="preserve">([^]*?)<\/t>/)?.[1] ?? "");

const text1 = { key: "a", label: "Item", kind: "text" as const };
const money = { key: "b", label: "Amount", kind: "money" as const };

describe("xlsx writer", () => {
  it("writes a valid zip whose parts are well-formed XML", async () => {
    const file = await save([{ name: "Sales", columns: [text1, money], rows: [["चावल", "-0.05"]], total: ["Total", "-0.05"] }]);
    expect(spawnSync("unzip", ["-t", file]).status).toBe(0);
    for (const name of PARTS) {
      const check = spawnSync("xmllint", ["--noout", "-"], { input: part(file, name) });
      expect(check.status, name).toBe(0);
    }
  });

  it("writes text as typed, as inline strings, never as formulas", async () => {
    const texts = ["=1+1", "+91 98", "-5 text", '<&">', "a\u0001b", "😀", "चावल"];
    const file = await save([{ name: "Text", columns: [text1], rows: texts.map((t) => [t]) }]);
    const xml = sheet(file);
    expect(xml).not.toContain("<f>");
    texts.forEach((t, i) => {
      const c = cell(xml, `A${i + 2}`);
      expect(c).toContain('t="inlineStr"');
      expect(text(c)).toBe(t.replace(/\u0001/g, ""));
    });
  });

  it("puts decimal strings and dates into <v> exactly", async () => {
    const dateCol = { key: "c", label: "Day", kind: "date" as const };
    const timeCol = { key: "d", label: "At", kind: "time" as const };
    const file = await save([
      {
        name: "Numbers",
        columns: [money, { ...money, key: "e" }, dateCol, timeCol, text1],
        rows: [["999999999.99", "-0.05", "2026-12-28", "2026-12-28 06:00", null]],
      },
    ]);
    const xml = sheet(file);
    expect(value(cell(xml, "A2"))).toBe("999999999.99");
    expect(value(cell(xml, "B2"))).toBe("-0.05");
    expect(value(cell(xml, "C2"))).toBe("46384");
    expect(value(cell(xml, "D2"))).toBe("46384.25");
    expect(cell(xml, "E2")).toMatch(/^<c r="E2" s="\d+"\/>$/);
    expect(xml).not.toContain("<f>");
  });

  it("writes the heading of an empty table", async () => {
    const file = await save([{ name: "Empty", columns: [text1, money], rows: [] }]);
    const xml = sheet(file);
    expect(text(cell(xml, "A1"))).toBe("Item");
    expect(text(cell(xml, "B1"))).toBe("Amount");
    expect(xml).not.toContain('<row r="2"');
  });

  it("gives two sheets with the same long name different names", async () => {
    const file = await save([
      { name: "A".repeat(40), columns: [text1], rows: [] },
      { name: "a".repeat(40), columns: [text1], rows: [] },
    ]);
    const names = [...part(file, "xl/workbook.xml").matchAll(/name="([^"]*)"/g)].map((m) => m[1]!);
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(2);
    expect(names.every((n) => n.length <= 31)).toBe(true);
    expect(names[1]).toBe(`${"a".repeat(27)} (2)`);
  });

  it("removes forbidden characters from sheet names", async () => {
    const file = await save([{ name: "'Pay: Mar/Apr'", columns: [text1], rows: [] }]);
    expect(part(file, "xl/workbook.xml")).toContain('name="Pay MarApr"');
  });

  it("writes a bold total row", async () => {
    const file = await save([{ name: "Total", columns: [text1, money], rows: [["x", "1.00"]], total: ["Total", "1.00"] }]);
    const xml = sheet(file);
    expect(cell(xml, "A3")).toMatch(/ s="1"/);
    expect(cell(xml, "B3")).toMatch(/ s="3"/);
  });

  it("writes the lines above the heading and freezes below the heading", async () => {
    const file = await save([
      { name: "Above", columns: [text1], rows: [["x"]], above: ["Profit report", "28-12-2026"] },
    ]);
    const xml = sheet(file);
    expect(text(cell(xml, "A1"))).toBe("Profit report");
    expect(text(cell(xml, "A2"))).toBe("28-12-2026");
    expect(text(cell(xml, "A3"))).toBe("Item");
    expect(text(cell(xml, "A4"))).toBe("x");
    expect(xml).toContain('ySplit="3"');
    expect(xml).toContain('state="frozen"');
  });

  it("takes rows from an async iterable of 1,200 rows", async () => {
    async function* many() {
      for (let i = 0; i < 1200; i++) yield [`r${i}`];
    }
    const file = await save([{ name: "Long", columns: [text1], rows: many() }]);
    const xml = sheet(file);
    expect(text(cell(xml, "A1201"))).toBe("r1199");
    expect(cell(xml, "A1202")).toBeNull();
  });

  it("sets column widths between 8 and 60", async () => {
    const file = await save([{ name: "Wide", columns: [text1], rows: [["x".repeat(70)]] }]);
    expect(sheet(file)).toContain('width="60"');
  });
});
