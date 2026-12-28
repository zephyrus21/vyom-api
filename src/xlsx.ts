// A .xlsx writer with no dependency: a ZIP of XML parts written by hand. Each cell is typed by its column: decimal
// text goes into <v> exactly as given, dates become Excel serial numbers, everything else is an inline string.
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import { crc32, deflateRaw } from "node:zlib";
import type { Cell, Column } from "./shared/report-schemas.ts";

export type Sheet = {
  name: string;
  columns: Column[];
  rows: Iterable<Cell[]> | AsyncIterable<Cell[]>;
  total?: Cell[];
  above?: string[];
};

const deflate = promisify(deflateRaw);
const MAX_CELL = 32_767;
const ROW_YIELD = 500;
const MIN_WIDTH = 8;
const MAX_WIDTH = 60;
const DAY_MS = 864e5;
const EPOCH = Date.UTC(1899, 11, 30);

const KINDS = ["text", "money", "qty", "count", "date", "time", "percent"] as const;
// Number format per kind: 0 is General, 1 "0" and 2 "0.00" are built in.
const FORMAT_IDS: Record<Column["kind"], number> = { text: 0, money: 164, qty: 165, count: 1, date: 166, time: 167, percent: 2 };
// cellXfs holds each kind plain (2k) and bold (2k + 1).
const styleOf = (kind: Column["kind"], bold: boolean) => KINDS.indexOf(kind) * 2 + (bold ? 1 : 0);

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="4"><numFmt numFmtId="164" formatCode="#,##0.00"/><numFmt numFmtId="165" formatCode="0.###"/><numFmt numFmtId="166" formatCode="dd-mm-yyyy"/><numFmt numFmtId="167" formatCode="dd-mm-yyyy hh:mm"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="14">${KINDS.flatMap((kind) =>
  [0, 1].map((bold) => `<xf numFmtId="${FORMAT_IDS[kind]}" fontId="${bold}" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>`),
).join("")}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

// Characters XML 1.0 does not allow (lone surrogates are code points D800-DFFF, so they go too).
const INVALID = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;
const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

const clean = (text: string) => text.slice(0, MAX_CELL).replace(INVALID, "");
const escapeXml = (text: string) => text.replace(/[&<>"]/g, (c) => ESCAPES[c]!);

function columnName(index: number): string {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

/** Days since 1899-12-30 for a calendar day, or null if the day does not exist. */
function dayNumber(year: number, month: number, day: number): number | null {
  const ms = Date.UTC(year, month - 1, day);
  const d = new Date(ms);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return (ms - EPOCH) / DAY_MS;
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const MINUTE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/;
const DECIMAL = /^-?\d+(\.\d+)?$/;
const WHOLE = /^-?\d+$/;

function inlineText(ref: string, text: string, style: number): string {
  return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(clean(text))}</t></is></c>`;
}

/** One cell. Anything that does not fit its column's shape is written as text, never as a broken number. */
function cellXml(ref: string, cell: Cell, kind: Column["kind"], bold: boolean): string {
  const style = styleOf(kind, bold);
  if (cell === null) return `<c r="${ref}" s="${style}"/>`;
  if (typeof cell === "number") {
    return Number.isFinite(cell) ? `<c r="${ref}" s="${style}"><v>${cell}</v></c>` : inlineText(ref, String(cell), style);
  }
  const shaped = (v: string) => `<c r="${ref}" s="${style}"><v>${v}</v></c>`;
  if (kind === "money" || kind === "qty" || kind === "percent") {
    if (DECIMAL.test(cell)) return shaped(cell);
  } else if (kind === "count") {
    if (WHOLE.test(cell)) return shaped(cell);
  } else if (kind === "date") {
    const m = DAY.exec(cell);
    const day = m ? dayNumber(+m[1]!, +m[2]!, +m[3]!) : null;
    if (day !== null) return shaped(String(day));
  } else if (kind === "time") {
    const m = MINUTE.exec(cell);
    const day = m ? dayNumber(+m[1]!, +m[2]!, +m[3]!) : null;
    if (m && day !== null && +m[4]! < 24 && +m[5]! < 60) return shaped(String(day + (+m[4]! * 60 + +m[5]!) / 1440));
  }
  return inlineText(ref, cell, style);
}

/** How wide a cell shows, in characters. */
function widthOf(cell: Cell, kind: Column["kind"]): number {
  if (cell === null) return 0;
  if (kind === "date") return 10;
  if (kind === "time") return 16;
  return Math.min(String(cell).length, MAX_WIDTH);
}

async function sheetXml(sheet: Sheet): Promise<string> {
  const columns = sheet.columns;
  const widths = columns.map((c) => c.label.length);
  const body: string[] = [];
  let row = 0;
  for (const line of sheet.above ?? []) {
    row++;
    body.push(`<row r="${row}">${inlineText(`A${row}`, line, 0)}</row>`);
  }
  const headerRow = ++row;
  body.push(`<row r="${headerRow}">${columns.map((c, i) => inlineText(`${columnName(i)}${headerRow}`, c.label, styleOf("text", true))).join("")}</row>`);

  const cells = (values: Cell[], bold: boolean) => {
    const r = ++row;
    const xml = values.map((v, i) => {
      const kind = columns[i]?.kind ?? "text";
      if (i < columns.length) widths[i] = Math.max(widths[i]!, widthOf(v, kind));
      return cellXml(`${columnName(i)}${r}`, v, kind, bold);
    });
    body.push(`<row r="${r}">${xml.join("")}</row>`);
  };

  let count = 0;
  for await (const values of sheet.rows) {
    cells(values, false);
    if (++count % ROW_YIELD === 0) await setImmediate();
  }
  if (sheet.total) cells(sheet.total, true);

  // Widths are known only now, so the <cols> element goes in front of the rows that were built above.
  const cols = columns.map((_, i) => {
    const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, widths[i]! + 2));
    return `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`;
  });
  return [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`,
    `<sheetViews><sheetView workbookViewId="0"><pane ySplit="${headerRow}" topLeftCell="A${headerRow + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`,
    cols.length > 0 ? `<cols>${cols.join("")}</cols>` : "",
    `<sheetData>${body.join("")}</sheetData></worksheet>`,
  ].join("");
}

/** A sheet name Excel accepts, unique without regard to case. */
function sheetNames(sheets: Sheet[]): string[] {
  const cleanName = (name: string) => {
    const text = clean(name).replace(/[[\]:*?\/\\]/g, "").slice(0, 31).replace(/^'+|'+$/g, "");
    return text === "" ? "Sheet" : text;
  };
  const taken = new Set<string>();
  return sheets.map(({ name }) => {
    const base = cleanName(name);
    let candidate = base;
    for (let n = 2; taken.has(candidate.toLowerCase()); n++) {
      const suffix = ` (${n})`;
      candidate = `${cleanName(base.slice(0, 31 - suffix.length))}${suffix}`;
    }
    taken.add(candidate.toLowerCase());
    return candidate;
  });
}

/** A ZIP archive (stored names, deflated data) with fixed timestamps. */
async function zip(files: [string, string][]): Promise<Buffer> {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of files) {
    const raw = Buffer.from(text, "utf8");
    const data = await deflate(raw);
    const nameBytes = Buffer.from(name, "utf8");
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // names are UTF-8
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10); // time 00:00
    local.writeUInt16LE(33, 12); // date 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(33, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** The .xlsx file of the given sheets. */
export async function workbook(sheets: Sheet[]): Promise<Buffer> {
  if (sheets.length === 0) throw new RangeError("A workbook needs at least one sheet");
  const names = sheetNames(sheets);
  const sheetParts: string[] = [];
  for (const sheet of sheets) sheetParts.push(await sheetXml(sheet));

  const contentTypes = [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`,
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`,
    `<Default Extension="xml" ContentType="application/xml"/>`,
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`,
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>`,
    ...sheetParts.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`),
    `</Types>`,
  ].join("");
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  const workbookXml = [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>`,
    ...names.map((name, i) => `<sheet name="${escapeXml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`),
    `</sheets></workbook>`,
  ].join("");
  const relsXml = [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
    ...sheetParts.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`),
    `<Relationship Id="rId${sheetParts.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
    `</Relationships>`,
  ].join("");

  return zip([
    ["[Content_Types].xml", contentTypes],
    ["_rels/.rels", rootRels],
    ["xl/workbook.xml", workbookXml],
    ["xl/_rels/workbook.xml.rels", relsXml],
    ["xl/styles.xml", STYLES],
    ...sheetParts.map((xml, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, xml]),
  ]);
}
