// Reads a CSV of products and plans the import. Pure: no database and no request. The route checks the plan again inside its
// transaction, because the shop may have changed since the preview.
import { plainIssue } from './plain-issue.ts';
import { parseQty } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
import { categoryBody, productFields, type ProductFields } from './shared/product-schemas.ts';
import { wholeUnits } from './shared/stock-rules.ts';

export const MAX_IMPORT_ROWS = 2000;
// The report keeps at most this many problems; when it has to leave some out, the last entry says how many.
const MAX_PROBLEMS = 200;
export const HEADINGS = [
  'Name', 'Category', 'Unit', 'Option 1', 'Value 1', 'Option 2', 'Value 2', 'Option 3', 'Value 3', 'Barcode', 'Cost price',
  'Sell price', 'Opening qty', 'Pack size', 'Piece unit', 'Piece price', 'HSN', 'GST rate', 'Low stock level', 'Tracks expiry', 'Expiry date', 'Count stock',
  'Can be returned', 'For own use',
];
// The limits productFields puts on a product: up to 10 details, each label up to 30 characters.
const MAX_DETAILS = 10;
const MAX_LABEL = 30;
const MAX_COLUMNS = HEADINGS.length + MAX_DETAILS;
const example = (values: Record<string, string>) => HEADINGS.map((h) => values[h] ?? '').join(',');
export const IMPORT_TEMPLATE = [
  HEADINGS.join(','),
  example({ Name: 'Sample item', Unit: 'pcs', 'Sell price': '100', 'Opening qty': '10', 'GST rate': '5', 'Tracks expiry': 'No', 'Count stock': 'Yes', 'Can be returned': 'Yes', 'For own use': 'No' }),
  example({ Name: 'Sample weighed item', Unit: 'kg', 'Sell price': '150', 'Opening qty': '2.5', 'GST rate': '5', 'Tracks expiry': 'No', 'Count stock': 'Yes', 'Can be returned': 'Yes', 'For own use': 'No' }),
  '',
].join('\n');

const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const NUL = '\u0000';
// Names, categories and units match on trimmed lower case, as POST /products does. The route uses the same rule.
export const key = (text: string) => text.trim().toLowerCase();
// Headings and detail labels: any run of whitespace, including non-breaking spaces and line breaks, becomes one space.
const squash = (text: string) => text.replace(/\s+/gu, ' ').trim();
const headingKey = (text: string) => squash(text).toLowerCase();
const KNOWN = new Set(HEADINGS.map(headingKey));
// Text from the file, cut to 40 characters, before it goes into a message.
const shown = (text: string) => (text.length > 40 ? `${text.slice(0, 39)}…` : text);
// Numbers a spreadsheet may have changed: scientific notation (12E5 cannot be told apart from it, so it is refused too), thousands
// separators, a long number with decimals, and a leading apostrophe or ="..." wrapper.
const brokenBarcode = (t: string) => /^'|^="/.test(t) || /^\d+([.,]\d+)?E[+-]?\d+$/i.test(t) || /^\d{1,3}(,\d{3})+$/.test(t) || /^\d{8,}[.,]\d+$/.test(t);
const qtyOf = (text: string): bigint | undefined => {
  try {
    return parseQty(text);
  } catch {
    return undefined;
  }
};
// DD-MM-YYYY becomes YYYY-MM-DD; anything else is left for the schema's date rule to report.
const expiryOf = (text: string) => text.replace(/^(\d{2})-(\d{2})-(\d{4})$/, '$3-$2-$1');
// The spreadsheet's column letter for a column index: 0 is A, 26 is AA.
const letterOf = (index: number) => {
  let letters = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  return letters;
};

// Money is written 1250.50, 1,999.00, 1,999,000.50 or 19,99,000.50. A comma counts as grouping only where it fits one of those
// patterns. In a semicolon file any comma is refused, because 1,500 may mean 1.5 there. Undefined means it is not a price.
export function moneyOf(text: string, semicolons: boolean): string | undefined {
  const t = text.replace(/₹/g, '').trim();
  if (t === '') return '';
  if (t.includes(',')) {
    if (semicolons) return undefined;
    if (/^[1-9]\d{0,2}(,\d{3})+(\.\d+)?$/.test(t) || /^[1-9]\d?(,\d{2})*,\d{3}(\.\d+)?$/.test(t)) return t.replace(/,/g, '');
    return undefined;
  }
  return /\s/.test(t) ? undefined : t;
}

export class CsvError extends Error {
  readonly row: number;
  constructor(row: number, message: string) {
    super(message);
    this.row = row;
  }
}

// A row of the spreadsheet: its number, its cells, and a problem when a cell is malformed. A blank row is still a row.
export type CsvRecord = { row: number; cells: string[]; problem?: string; problemCell?: number };

// Length of the line break at i (0 when there is none). CRLF is one break.
const breakAt = (src: string, i: number) => (src[i] === '\r' ? (src[i + 1] === '\n' ? 2 : 1) : src[i] === '\n' ? 1 : 0);

// The separator is the one that appears more often in the heading record, outside quotes. A quote opens a cell only at its start.
function separatorOf(src: string): ',' | ';' {
  let commas = 0;
  let semicolons = 0;
  let quoted = false;
  let atStart = true;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') i++;
        else quoted = false;
      }
      continue;
    }
    if (c === '\r' || c === '\n') break;
    if (c === '"' && atStart) {
      quoted = true;
      atStart = false;
      continue;
    }
    if (c === ',') {
      commas++;
      atStart = true;
    } else if (c === ';') {
      semicolons++;
      atStart = true;
    } else atStart = false;
  }
  return semicolons > commas ? ';' : ',';
}

// Splits the text into rows. A line break inside quotes belongs to the cell and does not start a row.
export function parseCsv(text: string): { delimiter: ',' | ';'; records: CsvRecord[] } {
  const src = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const delimiter = separatorOf(src);
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let cell = '';
  let row = 1;
  let quoted = false;
  let afterQuote = false;
  let problem: string | undefined;
  let problemCell: number | undefined;
  // Whether the row in progress has any character. A break after a row always ends it, so a blank line is a row; only the
  // empty text after the last break is not.
  let consumed = false;
  const endRecord = () => {
    cells.push(cell);
    records.push(problem === undefined ? { row, cells } : { row, cells, problem, problemCell });
    cells = [];
    cell = '';
    afterQuote = false;
    problem = undefined;
    problemCell = undefined;
    consumed = false;
    row = records.length + 1;
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    const brk = breakAt(src, i);
    if (quoted) {
      consumed = true;
      if (c === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
        afterQuote = true;
      } else if (brk) {
        cell += '\n';
        i += brk - 1;
      } else {
        cell += c;
      }
    } else if (brk) {
      endRecord();
      i += brk - 1;
    } else {
      consumed = true;
      if (c === delimiter) {
        cells.push(cell);
        cell = '';
        afterQuote = false;
      } else if (afterQuote) {
        problem ??= 'A closing quote must be followed by a separator or the end of the line.';
        problemCell ??= cells.length;
        afterQuote = false;
        cell += c;
      } else if (c === '"' && cell === '') {
        quoted = true;
      } else {
        cell += c;
      }
    }
  }
  if (quoted) throw new CsvError(row, 'A quote is never closed. Add the closing quote to this row.');
  if (consumed) endRecord();
  return { delimiter, records };
}

export type ImportContext = {
  // The shop's date, in its timezone.
  today: string;
  categories: { id: string; name: string }[];
  units: { id: string; name: string; allowsDecimals: boolean }[];
  // Live names and barcodes in the shop.
  takenNames: string[];
  takenBarcodes: string[];
  // create and stockIn are of goods for sale, ownCreate and ownStockIn of what is for own use.
  can: { lists: boolean; cost: boolean; create: boolean; stockIn: boolean; ownCreate: boolean; ownStockIn: boolean };
};

export type ImportProduct = { row: number; categoryName: string | null; fields: Omit<ProductFields, 'categoryId'> };
export type ImportProblem = { row: number; message: string };
export type ImportPreview = {
  products: number;
  variants: number;
  newCategories: string[];
  detailLabels: string[];
  // At most MAX_PROBLEMS real problems; moreErrors counts the ones left out.
  errors: ImportProblem[];
  moreErrors: number;
  // Rows with an opening quantity above zero: the file needs a branch for it.
  openingRows: number;
};
export type ImportPlan = { products: ImportProduct[]; preview: ImportPreview };

type Row = {
  row: number;
  name: string;
  category: string;
  unit: string;
  options: string[];
  values: string[];
  barcode: string;
  cost: string;
  sell: string;
  opening: string;
  pack: string;
  pieceUnit: string;
  piecePrice: string;
  hsn: string;
  gst: string;
  low: string;
  tracks: string;
  counts: string;
  returnable: string;
  own: string;
  expiry: string;
  expiryCell: string;
  extras: string[];
};

const REQUIRED = ['Name', 'Unit', 'Sell price'];

// Only the first MAX_PROBLEMS are kept; moreErrors says how many were left out.
function capped(errors: ImportProblem[]): Pick<ImportPreview, 'errors' | 'moreErrors'> {
  return { errors: errors.slice(0, MAX_PROBLEMS), moreErrors: Math.max(0, errors.length - MAX_PROBLEMS) };
}

// A message about one column starts with the column's name: "Sell price: enter an amount such as 1999 or 1999.50."
const under = (column: string, message: string) => `${column}: ${/^[A-Z]( |[a-z])/.test(message) ? message[0]!.toLowerCase() + message.slice(1) : message}`;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
// A YYYY-MM-DD that exists: 2027-02-30 is in the right shape and still not a date.
const isRealDate = (iso: string) => {
  const d = new Date(`${iso}T00:00:00Z`);
  return ISO_DATE.test(iso) && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
};
// The value an option value issue is about, from its position in the variant: optionValues[1] is Value 2.
const valueColumn = (path: PropertyKey[]) => `Value ${typeof path[3] === 'number' ? path[3] + 1 : 1}`;
// The column an issue of the shared schema is about, from its path. Undefined when the path names none.
const FIELD_COLUMN: Record<string, string> = { name: 'Name', unitId: 'Unit', hsn: 'HSN', gstRate: 'GST rate', lowStockLevel: 'Low stock level', packSize: 'Pack size', pieceUnitId: 'Piece unit' };
const VARIANT_COLUMN: Record<string, string> = { price: 'Sell price', costPrice: 'Cost price', piecePrice: 'Piece price', barcode: 'Barcode', openingQty: 'Opening qty', openingExpiry: 'Expiry date' };
function columnOfIssue(path: PropertyKey[], detailColumns: string[]): string | undefined {
  const [head, index, field] = path;
  if (head === 'optionNames') return `Option ${typeof index === 'number' ? index + 1 : 1}`;
  if (head === 'details' && typeof index === 'number') return detailColumns[index];
  // Options and their values are one group of columns; a variant issue without a field is about the first value column.
  if (head === 'variants') {
    if (field === 'optionValues') return valueColumn(path);
    return typeof field === 'string' && field in VARIANT_COLUMN ? VARIANT_COLUMN[field] : 'Value 1';
  }
  return typeof head === 'string' ? FIELD_COLUMN[head] : undefined;
}

// The product form calls these variants; to someone with a file they are its rows.
const AS_ROWS: Record<string, string> = {
  'A product can have up to 100 variants.': 'A product can have up to 100 rows.',
  'Two variants have the same combination. Remove one or change a value.': 'Two rows of this product have the same options. Remove one or change a value.',
  'Two variants have the same barcode. Give each variant its own.': 'Barcode: two rows of this product have the same one. Give each row its own.',
};

// Shared-schema messages that would repeat the heading ("HSN: HSN is…"), say nothing useful or speak of variants: worded here, so the shared schema keeps its text for other callers.
function wordedIssue(issue: { code: string; path: PropertyKey[]; message: string }): string | undefined {
  if (Object.hasOwn(AS_ROWS, issue.message)) return AS_ROWS[issue.message];
  const field = issue.path[0] === 'variants' ? issue.path[2] : issue.path[0];
  if (field === 'hsn') return 'HSN: enter 4 to 8 digits, or leave it empty.';
  if (field === 'gstRate') return 'GST rate: enter a number from 0 to 40, without %, such as 5 or 18.';
  if (field === 'optionValues' && issue.code === 'too_small') return `${valueColumn(issue.path)}: enter a value, such as Red.`;
  return undefined;
}

function refused(errors: ImportProblem[], detailLabels: string[] = [], variants = 0): ImportPlan {
  return { products: [], preview: { products: 0, variants, newCategories: [], detailLabels, ...capped(errors), openingRows: 0 } };
}

export function planImport(text: string, ctx: ImportContext): ImportPlan {
  let parsed: ReturnType<typeof parseCsv>;
  try {
    parsed = parseCsv(text);
  } catch (error) {
    if (!(error instanceof CsvError)) throw error;
    return refused([{ row: error.row, message: error.message }]);
  }
  const { delimiter, records } = parsed;
  const [head, ...body] = records;
  const data = body.filter((r) => r.cells.some((c) => c.trim() !== ''));
  if (data.length === 0) return refused([{ row: 1, message: 'This file has no products.' }]);
  if (data.length > MAX_IMPORT_ROWS) {
    throw new AppError('IMPORT_INVALID', `This file has more than ${MAX_IMPORT_ROWS.toLocaleString('en-US')} rows. Split it into smaller files and import each one.`);
  }
  const semicolons = delimiter === ';';

  // The headings are checked before any row is looked at, so a hostile file is refused at once.
  const cellsOfHead = head!.cells.map(squash);
  let width = cellsOfHead.length;
  while (width > 0 && cellsOfHead[width - 1] === '') width--;
  if (width > MAX_COLUMNS) {
    return refused([{ row: 1, message: `The file has ${width} columns. Up to ${MAX_COLUMNS} are allowed: the ${HEADINGS.length} known headings and ${MAX_DETAILS} details.` }]);
  }
  const norm = cellsOfHead.map(headingKey);
  const firstAt = new Map<string, number>();
  norm.forEach((n, i) => {
    if (n !== '' && !firstAt.has(n)) firstAt.set(n, i);
  });
  const col = (name: string) => firstAt.get(headingKey(name)) ?? -1;
  // The column's heading as the file wrote it, or its letter when it has none.
  const columnOf = (j: number) => (cellsOfHead[j] ? cellsOfHead[j]! : `Column ${letterOf(j)}`);
  const errors: ImportProblem[] = [];
  if (head!.problem !== undefined) errors.push({ row: 1, message: under(columnOf(head!.problemCell ?? 0), head!.problem) });
  for (let i = 0; i < width; i++) {
    const h = cellsOfHead[i]!;
    if (norm[i] !== '' && firstAt.get(norm[i]!) !== i) errors.push({ row: 1, message: `The heading "${shown(h)}" appears more than once. Keep one.` });
    if (h.length > MAX_LABEL && !KNOWN.has(norm[i]!)) {
      errors.push({ row: 1, message: `The heading "${shown(h)}" is longer than ${MAX_LABEL} characters. A detail label can be up to ${MAX_LABEL}.` });
    }
    if (h.includes(NUL)) errors.push({ row: 1, message: `Column ${letterOf(i)}: the heading has a character the database can't store. Remove it.` });
  }
  for (const h of REQUIRED) {
    if (col(h) < 0) errors.push({ row: 1, message: `The heading "${h}" is missing.` });
  }
  const detailCols: number[] = [];
  for (let i = 0; i < width; i++) {
    if (norm[i] !== '' && !KNOWN.has(norm[i]!) && firstAt.get(norm[i]!) === i) detailCols.push(i);
  }
  const detailLabels = detailCols.map((i) => cellsOfHead[i]!);
  // A heading problem refuses the file, so its labels are not sent back: one of them may be the huge text.
  if (errors.length > 0) return refused(errors, [], data.length);

  // A column with no heading is fine when no row has anything in it; otherwise it is named by its letter.
  const unnamedUsed = new Set<number>();
  const rows: Row[] = [];
  for (const r of data) {
    r.cells.forEach((c, j) => {
      if (c.includes(NUL)) errors.push({ row: r.row, message: under(columnOf(j), "this cell has a character the database can't store. Remove it.") });
    });
    if (r.problem !== undefined) errors.push({ row: r.row, message: under(columnOf(r.problemCell ?? 0), r.problem) });
    // An unquoted 1,999 splits in two and moves every later cell one column on. Exports pad all rows alike, so blank extras count too.
    if (r.cells.length > cellsOfHead.length) {
      errors.push({ row: r.row, message: under(columnOf(cellsOfHead.length), 'this row has more cells than there are headings. Check for a comma inside a number or a name.') });
    }
    r.cells.forEach((c, j) => {
      if (c.trim() !== '' && norm[j] === '') unnamedUsed.add(j);
    });
    const cell = (name: string) => {
      const i = col(name);
      return i < 0 ? '' : (r.cells[i] ?? '').trim();
    };
    // A harmless value stands in for an unreadable price, so the schema adds no second message for the same cell. The file is refused anyway.
    const price = (label: string, text: string, harmless: string) => {
      const value = moneyOf(text.trim(), semicolons);
      if (value !== undefined) return value;
      errors.push({ row: r.row, message: `${label} "${shown(text.trim())}" isn't a price we can read. Write it like 1250.50, with no spaces or commas.` });
      return harmless;
    };
    const quantity = (label: string, text: string) => {
      const t = text.trim();
      if (t.includes(',')) {
        errors.push({ row: r.row, message: `${label} "${shown(t)}" has a comma. Write quantities with a dot and no commas, like 1.5 or 1500.` });
        return '';
      }
      if (semicolons && /^\d+\.\d{3}$/.test(t)) {
        errors.push({ row: r.row, message: `${label} "${shown(t)}" could mean a thousand in a semicolon file. Write it as 1.5 or 1500.` });
        return '';
      }
      return t;
    };
    const barcode = cell('barcode');
    if (brokenBarcode(barcode)) {
      errors.push({ row: r.row, message: `Barcode: "${shown(barcode)}" can't be read safely. Spreadsheets change numbers written like this. Format the column as text, enter the full number again, and upload.` });
    }
    if (/[\r\n]/.test(cell('name'))) errors.push({ row: r.row, message: 'Name is on more than one line. Put it on one line, and check for a stray quote mark.' });
    rows.push({
      row: r.row,
      name: cell('name'),
      category: cell('category'),
      unit: cell('unit'),
      options: [1, 2, 3].map((n) => cell(`option ${n}`)),
      values: [1, 2, 3].map((n) => cell(`value ${n}`)),
      barcode,
      cost: price('Cost price', cell('cost price'), ''),
      // What is for own use has no selling price.
      sell: key(cell('for own use')) === 'yes' ? '0' : price('Sell price', cell('sell price'), '1'),
      opening: quantity('Opening qty', cell('opening qty')),
      pack: quantity('Pack size', cell('pack size')),
      pieceUnit: cell('piece unit'),
      piecePrice: key(cell('for own use')) === 'yes' ? '' : price('Piece price', cell('piece price'), ''),
      hsn: cell('hsn'),
      gst: cell('gst rate'),
      low: quantity('Low stock level', cell('low stock level')),
      tracks: cell('tracks expiry'),
      counts: cell('count stock'),
      returnable: cell('can be returned'),
      own: cell('for own use'),
      expiryCell: cell('expiry date'),
      expiry: expiryOf(cell('expiry date')),
      extras: detailCols.map((i) => (r.cells[i] ?? '').trim()),
    });
  }
  for (const j of [...unnamedUsed].sort((a, b) => a - b)) {
    errors.push({ row: 1, message: `Column ${letterOf(j)} has data but no heading. Add a heading to it, or clear its cells.` });
  }

  const units = new Map(ctx.units.map((u) => [key(u.name), u]));
  const takenNames = new Set(ctx.takenNames.map(key));
  const takenBarcodes = new Set(ctx.takenBarcodes);
  const categoryKeys = new Set(ctx.categories.map((c) => key(c.name)));
  const newCategories: string[] = [];
  const newCategoryKeys = new Set<string>();
  const barcodeOwner = new Map<string, { row: number; group: string }>();
  const groups = new Map<string, Row[]>();
  let openingRows = 0;

  for (const r of rows) {
    if (r.name === '') {
      errors.push({ row: r.row, message: 'Name is missing.' });
      continue;
    }
    for (let n = 1; n <= 3; n++) {
      const option = r.options[n - 1]!;
      if (option === '' && r.values[n - 1] !== '') errors.push({ row: r.row, message: `Value ${n} has no Option ${n} name to go with it.` });
      if (option !== '' && n > 1 && r.options[n - 2] === '') errors.push({ row: r.row, message: `Option ${n} needs Option ${n - 1} filled in first.` });
    }
    const k = key(r.name);
    const members = groups.get(k);
    if (members) members.push(r);
    else groups.set(k, [r]);
  }

  const products: ImportProduct[] = [];
  for (const [group, members] of groups) {
    const first = members[0]!;
    const columns: [string, (r: Row) => string][] = [
      ['Category', (r) => r.category],
      ['Unit', (r) => r.unit],
      ...[1, 2, 3].map((n): [string, (r: Row) => string] => [`Option ${n}`, (r) => r.options[n - 1]!]),
      ['Pack size', (r) => r.pack],
      ['Piece unit', (r) => r.pieceUnit],
      ['HSN', (r) => r.hsn],
      ['GST rate', (r) => r.gst],
      ['Low stock level', (r) => r.low],
      ['Tracks expiry', (r) => r.tracks],
      ['Count stock', (r) => r.counts],
      ['Can be returned', (r) => r.returnable],
      ['For own use', (r) => r.own],
      ...detailLabels.map((label, j): [string, (r: Row) => string] => [label, (r) => r.extras[j]!]),
    ];
    for (const r of members.slice(1)) {
      for (const [label, pick] of columns) {
        if (pick(r) !== pick(first)) errors.push({ row: r.row, message: `${label} differs from row ${first.row}. Rows for one product must match.` });
      }
    }

    if (takenNames.has(group)) {
      errors.push({ row: first.row, message: under('Name', `A product named "${shown(first.name)}" is already in your shop. Open it, or choose another name.`) });
    }

    let unit: (typeof ctx.units)[number] | undefined;
    if (first.unit === '') errors.push({ row: first.row, message: 'Unit is missing.' });
    else {
      unit = units.get(key(first.unit));
      if (!unit) errors.push({ row: first.row, message: `Unit: "${shown(first.unit)}" isn't in your list. Choose one from the list, or add it in Settings, Products, Lists first.` });
    }
    let pieceUnit: (typeof ctx.units)[number] | undefined;
    if (first.pieceUnit !== '') {
      pieceUnit = units.get(key(first.pieceUnit));
      if (!pieceUnit) errors.push({ row: first.row, message: `Piece unit: "${shown(first.pieceUnit)}" isn't in your list. Choose one from the list, or add it in Settings, Products, Lists first.` });
    }
    const pack = first.pack === '' ? undefined : qtyOf(first.pack);
    if (pack !== undefined && pieceUnit && !pieceUnit.allowsDecimals && !wholeUnits(pack)) {
      errors.push({ row: first.row, message: `Pack size: enter a whole number of ${pieceUnit.name}.` });
    }

    let categoryName: string | null = null;
    if (first.category !== '') {
      categoryName = first.category;
      if (!categoryKeys.has(key(first.category))) {
        if (!ctx.can.lists) {
          errors.push({ row: first.row, message: `Category: "${shown(first.category)}" isn't in your list. Leave it empty, or ask someone who can edit lists to add it.` });
        } else {
          const named = categoryBody.safeParse({ name: first.category });
          if (!named.success) errors.push({ row: first.row, message: under('Category', plainIssue(named.error.issues[0]?.code, named.error.issues[0]?.message)) });
          else if (!newCategoryKeys.has(key(named.data.name))) {
            newCategoryKeys.add(key(named.data.name));
            newCategories.push(named.data.name);
          }
        }
      }
    }

    let tracks = false;
    if (key(first.tracks) === 'yes') tracks = true;
    else if (first.tracks !== '' && key(first.tracks) !== 'no') errors.push({ row: first.row, message: 'Tracks expiry must be Yes or No, or left empty.' });

    // Empty means yes.
    const counts = key(first.counts) !== 'no';
    if (counts && first.counts !== '' && key(first.counts) !== 'yes') errors.push({ row: first.row, message: 'Count stock must be Yes or No, or left empty.' });
    const returnable = key(first.returnable) !== 'no';
    if (returnable && first.returnable !== '' && key(first.returnable) !== 'yes') errors.push({ row: first.row, message: 'Can be returned must be Yes or No, or left empty.' });

    const ownUse = key(first.own) === 'yes';
    if (!ownUse && first.own !== '' && key(first.own) !== 'no') errors.push({ row: first.row, message: 'For own use must be Yes or No, or left empty.' });
    else if (ownUse && !ctx.can.ownCreate) errors.push({ row: first.row, message: "For own use: you can't add products for own use. Leave it empty, or ask the owner." });
    else if (!ownUse && !ctx.can.create) errors.push({ row: first.row, message: 'For own use: you can only add products for own use. Set it to Yes, or ask the owner.' });
    if (ownUse && !counts) errors.push({ row: first.row, message: 'For own use: only a product whose stock is counted can be. Set Count stock to Yes.' });

    const optionNames = first.options.filter((o) => o !== '');
    const optionCount = optionNames.length;
    const filledLabels = detailLabels.filter((_, j) => first.extras[j] !== '');
    for (const r of members) {
      for (const barcode of r.barcode === '' ? [] : [r.barcode]) {
        const owner = barcodeOwner.get(barcode);
        if (takenBarcodes.has(barcode)) errors.push({ row: r.row, message: `Barcode: ${shown(barcode)} already belongs to a product in your shop.` });
        else if (owner !== undefined && owner.group !== group) errors.push({ row: r.row, message: `Barcode: ${shown(barcode)} is also on row ${owner.row}.` });
        barcodeOwner.set(barcode, owner ?? { row: r.row, group });
      }
      const amount = r.opening === '' ? undefined : qtyOf(r.opening);
      if (amount !== undefined && amount > 0n) {
        openingRows++;
        if (!counts) errors.push({ row: r.row, message: "Opening qty: stock isn't counted for this product. Leave it empty, or set Count stock to Yes." });
        if (!(ownUse ? ctx.can.ownStockIn : ctx.can.stockIn)) errors.push({ row: r.row, message: "Opening qty: you can't add opening stock. Leave it empty, or ask the owner." });
        if (unit && (pack !== undefined || !unit.allowsDecimals) && !wholeUnits(amount)) {
          errors.push({ row: r.row, message: `Opening qty must be a whole number of ${pack !== undefined ? 'packs' : unit.name}.` });
        }
      }
      if (r.cost !== '' && !ctx.can.cost) errors.push({ row: r.row, message: "Cost price: you can't set it. Leave it empty, or ask the owner." });
      // A date that is not YYYY-MM-DD (after DD-MM-YYYY is turned around) is named here, and left out of the product so the schema adds no second message.
      if (r.expiry !== '' && !ISO_DATE.test(r.expiry)) errors.push({ row: r.row, message: 'Expiry date: write it as 2027-03-31 or 31-03-2027.' });
      else if (r.expiry !== '' && !isRealDate(r.expiry)) errors.push({ row: r.row, message: `Expiry date: ${r.expiryCell} is not a date. Write it as 2027-03-31 or 31-03-2027.` });
      if (r.expiry !== '') {
        if (!tracks) errors.push({ row: r.row, message: 'Expiry date: needs Tracks expiry set to Yes. Leave it empty, or change Tracks expiry.' });
        else if (amount === undefined || amount === 0n) errors.push({ row: r.row, message: 'Expiry date: needs an opening quantity. Enter how many you have, or leave it empty.' });
        else if (/^\d{4}-\d{2}-\d{2}$/.test(r.expiry) && r.expiry < ctx.today) errors.push({ row: r.row, message: 'Expiry date: that date has already passed.' });
      }
    }
    // A repeated name without options is reported here; the other checks of those rows still run below.
    const repeatedWithoutOptions = members.length > 1 && optionCount === 0;
    if (repeatedWithoutOptions) {
      for (const r of members.slice(1)) {
        errors.push({ row: r.row, message: under('Name', `This name is on row ${first.row} too. Add an option such as Size, or use another name.`) });
      }
    }

    const candidate = {
      name: first.name,
      categoryId: null,
      unitId: unit?.id ?? NIL_UUID,
      hsn: first.hsn,
      gstRate: first.gst === '' ? '0' : first.gst,
      tracksExpiry: tracks,
      countsStock: counts,
      returnable,
      ownUse,
      lowStockLevel: first.low === '' ? null : first.low,
      packSize: first.pack === '' ? null : first.pack,
      pieceUnitId: first.pieceUnit === '' ? null : (pieceUnit?.id ?? NIL_UUID),
      optionNames,
      details: detailLabels.flatMap((label, j) => (first.extras[j] === '' ? [] : [{ label, value: first.extras[j]! }])),
      variants: members.map((r) => ({
        optionValues: r.values.slice(0, optionCount),
        price: r.sell,
        ...(r.cost === '' ? {} : { costPrice: r.cost }),
        piecePrice: r.piecePrice === '' ? null : r.piecePrice,
        barcode: r.barcode,
        ...(r.opening === '' ? {} : { openingQty: r.opening }),
        ...(r.expiry === '' || !isRealDate(r.expiry) ? {} : { openingExpiry: r.expiry }),
      })),
    };
    const parsedProduct = productFields.safeParse(candidate);
    if (!parsedProduct.success) {
      for (const issue of parsedProduct.error.issues) {
        // Without options, the variant rule and the combination rule are the same complaint, already given above.
        if (repeatedWithoutOptions && issue.path.length === 1 && issue.path[0] === 'variants') continue;
        const i = issue.path[0] === 'variants' && typeof issue.path[1] === 'number' ? issue.path[1] : undefined;
        const column = columnOfIssue(issue.path, filledLabels);
        const message = wordedIssue(issue) ?? (column === undefined ? plainIssue(issue.code, issue.message) : under(column, plainIssue(issue.code, issue.message)));
        errors.push({ row: i === undefined ? first.row : members[i]!.row, message });
      }
    } else {
      const { categoryId: _none, ...fields } = parsedProduct.data;
      products.push({ row: first.row, categoryName, fields });
    }
  }

  errors.sort((a, b) => a.row - b.row);
  return {
    products,
    preview: { products: groups.size, variants: rows.length, newCategories, detailLabels, ...capped(errors), openingRows },
  };
}
