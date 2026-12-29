import { describe, expect, it } from 'vitest';
import { IMPORT_TEMPLATE, parseCsv, planImport, type ImportContext } from './import.ts';

const PCS = '11111111-1111-4111-8111-111111111111';
const KG = '22222222-2222-4222-8222-222222222222';
const M = '33333333-3333-4333-8333-333333333333';
const STAFF_CAT = '44444444-4444-4444-8444-444444444444';

// A shop with the Any shop units and one category.
function ctx(over: Partial<ImportContext> = {}): ImportContext {
  return {
    today: '2026-12-23',
    categories: [{ id: STAFF_CAT, name: 'Staples' }],
    units: [
      { id: PCS, name: 'pcs', allowsDecimals: false },
      { id: KG, name: 'kg', allowsDecimals: true },
      { id: M, name: 'm', allowsDecimals: true },
    ],
    takenNames: [],
    takenBarcodes: [],
    can: { lists: true, stockIn: true, cost: true, create: true, ownCreate: true, ownStockIn: true },
    ...over,
  };
}

const rowsOf = (errors: { row: number }[]) => [...new Set(errors.map((e) => e.row))].sort((a, b) => a - b);

describe('parseCsv', () => {
  it('strips a byte-order mark from the first heading', () => {
    expect(parseCsv('\uFEFFName,Unit\nRice,pcs').records[0]!.cells).toEqual(['Name', 'Unit']);
  });

  it('takes ";" as the separator when the heading uses semicolons', () => {
    expect(parseCsv('Name;Unit\nRice;pcs').records[1]!.cells).toEqual(['Rice', 'pcs']);
  });

  it('chooses the separator from the whole heading record, respecting quotes, not from its first physical line', () => {
    const { records } = parseCsv('Name;"Unit,\nx,y"\nRice;pcs');
    expect(records[0]!.cells).toEqual(['Name', 'Unit,\nx,y']);
    expect(records[1]).toEqual({ row: 2, cells: ['Rice', 'pcs'] });
  });

  it('keeps separators, doubled quotes and line breaks inside quotes; the row is where the record starts', () => {
    const { records } = parseCsv('Name,Note\n"Rice, basmati","say ""hi""\nthere"\nSugar,x');
    expect(records[1]).toEqual({ row: 2, cells: ['Rice, basmati', 'say "hi"\nthere'] });
    expect(records[2]).toEqual({ row: 3, cells: ['Sugar', 'x'] });
  });

  it('reads CRLF line endings as one break each', () => {
    const { records } = parseCsv('Name,Unit\r\nRice,pcs\r\n');
    expect(records).toEqual([
      { row: 1, cells: ['Name', 'Unit'] },
      { row: 2, cells: ['Rice', 'pcs'] },
    ]);
  });

  it('numbers blank rows as the spreadsheet does, and a line break inside quotes does not count as a row', () => {
    const { records } = parseCsv('Name,Unit\n\nRice,pcs\n"a\nb",x\n\n\nSugar,kg\n');
    expect(records.map((r) => r.row)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(records[3]!.cells).toEqual(['a\nb', 'x']);
  });

  it('marks a cell whose closing quote is followed by anything but a separator or a line break', () => {
    expect(parseCsv('Name,Unit\n"Rice"x,pcs').records[1]!.problem).toBeDefined();
    expect(parseCsv('Name,Unit\n"Rice" ,pcs').records[1]!.problem).toBeDefined();
    expect(parseCsv('Name,Unit\n"Rice", pcs').records[1]!.problem).toBeUndefined();
    expect(parseCsv('Name,Unit\n"Rice",pcs').records[1]!.problem).toBeUndefined();
  });

  it('reports an unclosed quote with the row it starts on', () => {
    let caught: unknown;
    try {
      parseCsv('Name\n"Rice\nx');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { row: number }).row).toBe(2);
  });
});

describe('planImport', () => {
  it('makes rows that share a name one product with one variant each', () => {
    const plan = planImport('Name,Unit,Sell price,Option 1,Value 1\nShoe,pcs,1999,Size,6\nShoe,pcs,1999,Size,7', ctx());
    expect(plan.preview.errors).toEqual([]);
    expect(plan.products).toHaveLength(1);
    expect(plan.products[0]!.fields.variants.map((v) => v.optionValues)).toEqual([['6'], ['7']]);
    expect(plan.preview.products).toBe(1);
    expect(plan.preview.variants).toBe(2);
  });

  it('names both rows when a product-level cell differs between rows of one product', () => {
    const plan = planImport('Name,Unit,Category,Sell price,Option 1,Value 1\nShoe,pcs,Men,1,Size,6\nShoe,pcs,Women,1,Size,7', ctx());
    expect(plan.preview.errors).toHaveLength(1);
    expect(plan.preview.errors[0]!.row).toBe(3);
    expect(plan.preview.errors[0]!.message).toContain('row 2');
  });

  it('refuses two rows with one name and no options, naming the row they repeat', () => {
    const plan = planImport('Name,Unit,Sell price\nShoe,pcs,1\nShoe,pcs,1', ctx());
    expect(plan.preview.errors).toEqual([
      { row: 3, message: 'Name: this name is on row 2 too. Add an option such as Size, or use another name.' },
    ]);
  });

  it('reports a missing Name, Unit or Sell price on its own row', () => {
    const plan = planImport('Name,Unit,Sell price\n,pcs,1\nRice,,1\nSugar,kg,', ctx());
    expect(rowsOf(plan.preview.errors)).toEqual([2, 3, 4]);
  });

  it('says exactly what is missing from a row, in plain words', () => {
    const plan = planImport('Name,Unit,Sell price\n,pcs,1\nRice,,1', ctx());
    expect(plan.preview.errors).toEqual([
      { row: 2, message: 'Name is missing.' },
      { row: 3, message: 'Unit is missing.' },
    ]);
  });

  it('refuses a Tracks expiry that is not Yes or No', () => {
    expect(rowsOf(planImport('Name,Unit,Sell price,Tracks expiry\nRice,pcs,1,maybe', ctx()).preview.errors)).toEqual([2]);
  });

  it('refuses a column with data but no heading, at row 1, naming the column by its letter', () => {
    const plan = planImport('Name,Unit,Sell price,,\nRice,pcs,1,,x', ctx());
    expect(plan.preview.errors).toHaveLength(1);
    expect(plan.preview.errors[0]).toMatchObject({ row: 1 });
    expect(plan.preview.errors[0]!.message).toContain('Column E');
  });

  it('ignores a column with no heading when no row has data in it', () => {
    expect(planImport('Name,Unit,Sell price,\nRice,pcs,1,', ctx()).preview.errors).toEqual([]);
  });

  it('refuses an option value with no option name, and an option with no option before it', () => {
    expect(rowsOf(planImport('Name,Unit,Sell price,Option 1,Value 1,Value 2\nTee,pcs,1,Size,M,Red', ctx()).preview.errors)).toEqual([2]);
    const gap = planImport('Name,Unit,Sell price,Option 1,Value 1,Option 2,Value 2\nTee,pcs,1,,,Colour,Red', ctx());
    expect(gap.preview.errors.map((e) => e.message)).toContain('Option 2 needs Option 1 filled in first.');
  });

  it('reports an unknown unit on its row', () => {
    const plan = planImport('Name,Unit,Sell price\nRice,bag,10', ctx());
    expect(plan.preview.errors).toHaveLength(1);
    expect(plan.preview.errors[0]).toMatchObject({ row: 2 });
    expect(plan.preview.errors[0]!.message).toContain('bag');
  });

  it('lists an unknown category in newCategories when the person may edit lists, and refuses it otherwise', () => {
    const csv = 'Name,Category,Unit,Sell price\nRice,Dairy,pcs,10';
    const allowed = planImport(csv, ctx());
    expect(allowed.preview.newCategories).toEqual(['Dairy']);
    expect(allowed.preview.errors).toEqual([]);
    const refused = planImport(csv, ctx({ can: { lists: false, stockIn: true, cost: true, create: true, ownCreate: true, ownStockIn: true } }));
    expect(refused.preview.newCategories).toEqual([]);
    expect(rowsOf(refused.preview.errors)).toEqual([2]);
  });

  it('refuses a name or barcode already in the shop, and a barcode twice in the file', () => {
    expect(rowsOf(planImport('Name,Unit,Sell price\nRice,pcs,10', ctx({ takenNames: ['rice'] })).preview.errors)).toEqual([2]);
    expect(rowsOf(planImport('Name,Unit,Sell price,Barcode\nSugar,kg,10,123', ctx({ takenBarcodes: ['123'] })).preview.errors)).toEqual([2]);
    expect(rowsOf(planImport('Name,Unit,Sell price,Barcode\nA,pcs,1,9\nB,pcs,1,9', ctx()).preview.errors)).toEqual([3]);
  });

  it('refuses a barcode that a spreadsheet shortened to scientific notation, and says how to fix it', () => {
    const plan = planImport('Name,Unit,Sell price,Barcode\nRice,pcs,1,8.90123E+12', ctx());
    expect(rowsOf(plan.preview.errors)).toEqual([2]);
    expect(plan.preview.errors[0]!.message).toContain('Format the column as text');
  });

  it('accepts expiry dates as YYYY-MM-DD or DD-MM-YYYY', () => {
    const plan = planImport(
      'Name,Unit,Sell price,Tracks expiry,Opening qty,Expiry date\nMilk,pcs,30,Yes,2,2027-04-01\nCurd,pcs,30,Yes,2,01-05-2027',
      ctx(),
    );
    expect(plan.preview.errors).toEqual([]);
    expect(plan.products.map((p) => p.fields.variants[0]!.openingExpiry)).toEqual(['2027-04-01', '2027-05-01']);
  });

  it('refuses an expiry date that has passed, or one on a product that does not track expiry', () => {
    const passed = planImport('Name,Unit,Sell price,Tracks expiry,Opening qty,Expiry date\nMilk,pcs,30,Yes,2,2026-01-01', ctx());
    expect(rowsOf(passed.preview.errors)).toEqual([2]);
    const untracked = planImport('Name,Unit,Sell price,Tracks expiry,Opening qty,Expiry date\nMilk,pcs,30,No,2,2027-01-01', ctx());
    expect(rowsOf(untracked.preview.errors)).toEqual([2]);
  });

  it('refuses an expiry date with no opening quantity', () => {
    const none = planImport('Name,Unit,Sell price,Tracks expiry,Expiry date\nMilk,pcs,30,Yes,2027-04-01', ctx());
    expect(rowsOf(none.preview.errors)).toEqual([2]);
    const zero = planImport('Name,Unit,Sell price,Tracks expiry,Opening qty,Expiry date\nMilk,pcs,30,Yes,0,2027-04-01', ctx());
    expect(rowsOf(zero.preview.errors)).toEqual([2]);
  });

  // Prices: the same cell text, read in a comma-separated file and in a semicolon-separated one.
  const priceCases: [string, string | null][] = [
    ['12,50', null],
    ['1,5', null],
    ['12,5', null],
    ['12 50', null],
    ['1.234,50', null],
    ['₹1,999.00', '1999.00'],
    ['19,99,000', '1999000.00'],
    ['1,999,000.50', '1999000.50'],
    ['  ₹ 12.50 ', '12.50'],
  ];
  for (const [cell, expected] of priceCases) {
    for (const semicolons of [false, true]) {
      const sep = semicolons ? ';' : ',';
      // In a semicolon file any comma is refused, so only the cells without one can be read.
      const want = semicolons && cell.includes(',') ? null : expected;
      it(`reads the sell price ${cell} as ${want ?? 'a refusal'} in a ${semicolons ? 'semicolon' : 'comma'} file`, () => {
        const plan = planImport(`Name${sep}Unit${sep}Sell price\nRice${sep}pcs${sep}"${cell}"`, ctx());
        if (want === null) {
          expect(rowsOf(plan.preview.errors)).toEqual([2]);
          expect(plan.preview.errors[0]!.message).toContain('1250.50');
        } else {
          expect(plan.preview.errors).toEqual([]);
          expect(plan.products[0]!.fields.variants[0]!.price).toBe(want);
        }
      });
    }
  }

  it('refuses any comma in a price in a semicolon file, because 1,500 may mean 1.5 there', () => {
    expect(rowsOf(planImport('Name;Unit;Sell price\nRice;pcs;1,500', ctx()).preview.errors)).toEqual([2]);
    expect(rowsOf(planImport('Name;Unit;Sell price\nRice;pcs;19,99,000', ctx()).preview.errors)).toEqual([2]);
    expect(rowsOf(planImport('Name;Unit;Sell price\nRice;pcs;1999.50', ctx()).preview.errors)).toEqual([]);
  });

  it('applies the same price rule to cost price and piece price', () => {
    expect(rowsOf(planImport('Name,Unit,Sell price,Cost price\nRice,pcs,10,"1,5"', ctx()).preview.errors)).toEqual([2]);
    expect(rowsOf(planImport('Name,Unit,Sell price,Piece unit,Piece price\nRice,kg,10,pcs,"12,50"', ctx()).preview.errors)).toEqual([2]);
  });

  it('turns an unknown column into a detail and lists its name in detailLabels', () => {
    const plan = planImport('Name,Unit,Sell price,Brand\nShoe,pcs,1,Acme', ctx());
    expect(plan.preview.detailLabels).toEqual(['Brand']);
    expect(plan.products[0]!.fields.details).toEqual([{ label: 'Brand', value: 'Acme' }]);
  });

  it('stores a detail label with any run of whitespace as one space', () => {
    const plan = planImport('Name,Unit,Sell price,"Brand\u00A0\n  name"\nShoe,pcs,1,Acme', ctx());
    expect(plan.preview.detailLabels).toEqual(['Brand name']);
  });

  it('recognises a heading that has a non-breaking space, so it is not read as a detail', () => {
    const plan = planImport('Name,Unit,Sell price,Cost\u00A0price\nRice,pcs,1,0.5', ctx({ can: { lists: true, stockIn: true, cost: false, create: true, ownCreate: true, ownStockIn: true } }));
    expect(plan.preview.detailLabels).toEqual([]);
    expect(rowsOf(plan.preview.errors)).toEqual([2]);
  });

  it('refuses a repeated heading', () => {
    const plan = planImport('Name,Unit,Sell price,Unit\nRice,pcs,1,pcs', ctx());
    expect(plan.preview.errors).toHaveLength(1);
    expect(plan.preview.errors[0]).toMatchObject({ row: 1 });
    expect(plan.preview.errors[0]!.message).toContain('more than once');
  });

  it('refuses opening stock without stock.in, and a cost without items.cost', () => {
    const noStock = planImport('Name,Unit,Sell price,Opening qty\nRice,pcs,1,5', ctx({ can: { lists: true, stockIn: false, cost: true, create: true, ownCreate: true, ownStockIn: true } }));
    expect(rowsOf(noStock.preview.errors)).toEqual([2]);
    const noCost = planImport('Name,Unit,Sell price,Cost price\nRice,pcs,1,0.5', ctx({ can: { lists: true, stockIn: true, cost: false, create: true, ownCreate: true, ownStockIn: true } }));
    expect(rowsOf(noCost.preview.errors)).toEqual([2]);
  });

  it('reports the problems of every row, not only the first', () => {
    const plan = planImport('Name,Unit,Sell price\n,pcs,1\nRice,bag,1\nSugar,kg,', ctx());
    expect(rowsOf(plan.preview.errors)).toEqual([2, 3, 4]);
  });

  it('pairs Option N with Value N and matches headings without case or outer spaces', () => {
    const plan = planImport(' name ,UNIT,sell PRICE,Option 1,Value 1,Option 2,Value 2\nTee,pcs,10,Size,M,Colour,Red', ctx());
    expect(plan.preview.errors).toEqual([]);
    expect(plan.products[0]!.fields.optionNames).toEqual(['Size', 'Colour']);
    expect(plan.products[0]!.fields.variants[0]!.optionValues).toEqual(['M', 'Red']);
  });

  it('refuses a fraction of a unit that takes whole numbers, and accepts it for a unit with decimals', () => {
    expect(rowsOf(planImport('Name,Unit,Sell price,Opening qty\nRice,pcs,10,2.5', ctx()).preview.errors)).toEqual([2]);
    expect(planImport('Name,Unit,Sell price,Opening qty\nRice,kg,10,2.5', ctx()).preview.errors).toEqual([]);
  });

  it('refuses a fractional pack size with a whole piece unit, and accepts the others', () => {
    const head = 'Name,Unit,Sell price,Pack size,Piece unit\n';
    expect(rowsOf(planImport(`${head}Rice,kg,10,2.5,pcs`, ctx()).preview.errors)).toEqual([2]);
    expect(planImport(`${head}Rice,kg,10,2.5,kg`, ctx()).preview.errors).toEqual([]);
    expect(planImport(`${head}Rice,kg,10,100,pcs`, ctx()).preview.errors).toEqual([]);
  });

  it('refuses a NUL character in a cell as a row error, not a refusal at import', () => {
    const plan = planImport('Name,Unit,Sell price,Brand\nRice\u0000,pcs,1,Acme\nSugar,kg,2,Bad\u0000', ctx());
    expect(rowsOf(plan.preview.errors)).toEqual([2, 3]);
    expect(plan.preview.errors[0]!.message).toContain("can't store");
  });

  it('refuses a file with only headings, or an empty file, as having no products', () => {
    for (const text of ['', 'Name,Unit,Sell price\n', 'Name,Unit,Sell price\n\n\n']) {
      expect(planImport(text, ctx()).preview.errors).toEqual([{ row: 1, message: 'This file has no products.' }]);
    }
  });

  it('accepts the template in a shop that has the Any shop units', () => {
    const plan = planImport(IMPORT_TEMPLATE, ctx({
      units: [
        { id: PCS, name: 'pcs', allowsDecimals: false },
        { id: '55555555-5555-4555-8555-555555555555', name: 'box', allowsDecimals: false },
        { id: KG, name: 'kg', allowsDecimals: true },
        { id: M, name: 'm', allowsDecimals: true },
      ],
      categories: [],
    }));
    expect(plan.preview.errors).toEqual([]);
    expect(plan.products.length).toBeGreaterThan(0);
  });

  it('refuses more than 2,000 rows', () => {
    const rows = Array.from({ length: 2001 }, (_, i) => `Item ${i},pcs,1`).join('\n');
    let caught: unknown;
    try {
      planImport(`Name,Unit,Sell price\n${rows}`, ctx());
    } catch (error) {
      caught = error;
    }
    expect((caught as { code?: string }).code).toBe('IMPORT_INVALID');
  });

  it('refuses more columns than the headings plus 10 details, at row 1, and stops there', () => {
    const extra = (n: number) => Array.from({ length: n }, (_, i) => `Extra ${i}`).join(',');
    expect(planImport(`Name,Unit,Sell price,${extra(34 - 3)}\nRice,pcs,1`, ctx()).preview.errors).toEqual([]);
    const plan = planImport(`Name,Unit,Sell price,${extra(32)}\nRice,pcs,1`, ctx());
    expect(plan.preview.errors).toHaveLength(1);
    expect(plan.preview.errors[0]).toMatchObject({ row: 1 });
    expect(plan.preview.errors[0]!.message).toContain('35 columns');
  });

  it('refuses a heading longer than 30 characters as a detail label, at row 1', () => {
    expect(planImport(`Name,Unit,Sell price,${'x'.repeat(30)}\nRice,pcs,1`, ctx()).preview.errors).toEqual([]);
    const plan = planImport(`Name,Unit,Sell price,${'x'.repeat(31)}\nRice,pcs,1`, ctx());
    expect(plan.preview.errors).toHaveLength(1);
    expect(plan.preview.errors[0]).toMatchObject({ row: 1 });
  });

  it('refuses a hostile file of 3,000 extra columns and 2,000 rows with one error, without looking at the rows', () => {
    const head = ['Name', 'Unit', 'Sell price', ...Array.from({ length: 3000 }, (_, i) => `Extra ${i}`)].join(',');
    const rows = Array.from({ length: 2000 }, (_, i) => `Item ${i},pcs,1${',' .repeat(3000)}`);
    const plan = planImport([head, ...rows].join('\n'), ctx());
    expect(plan.preview.errors).toHaveLength(1);
    expect(plan.preview.errors[0]).toMatchObject({ row: 1 });
  });

  it('keeps the answer small when a heading is huge, so the file text is not sent back', () => {
    const plan = planImport(`Name,Unit,Sell price,${'x'.repeat(400 * 1024)}\nRice,pcs,1`, ctx());
    expect(plan.preview.errors).toHaveLength(1);
    expect(JSON.stringify(plan.preview).length).toBeLessThan(2000);
  });

  it('shortens text from the file to 40 characters inside a message', () => {
    const long = 'x'.repeat(100);
    const plan = planImport(`Name,Unit,Sell price\nRice,${long},1`, ctx());
    expect(plan.preview.errors).toHaveLength(1);
    const message = plan.preview.errors[0]!.message;
    expect(message).not.toContain('x'.repeat(41));
    expect(message).toContain('x'.repeat(39));
  });

  it('reports at most 200 real problems, and counts the rest in moreErrors', () => {
    const rows = Array.from({ length: 300 }, (_, i) => `Item ${i},bag,1`).join('\n');
    const plan = planImport(`Name,Unit,Sell price\n${rows}`, ctx());
    expect(plan.preview.errors).toHaveLength(200);
    expect(plan.preview.moreErrors).toBe(100);
    expect(plan.preview.errors.every((e) => !e.message.includes('more problems'))).toBe(true);
  });

  it('counts no more errors when there are 200 or fewer', () => {
    const rows = Array.from({ length: 200 }, (_, i) => `Item ${i},bag,1`).join('\n');
    const plan = planImport(`Name,Unit,Sell price\n${rows}`, ctx());
    expect(plan.preview.errors).toHaveLength(200);
    expect(plan.preview.moreErrors).toBe(0);
  });

  it('counts the opening stock rows, so the screen knows whether to name a branch', () => {
    const plan = planImport('Name,Unit,Sell price,Opening qty\nA,pcs,1,5\nB,pcs,1,\nC,pcs,1,0\nD,pcs,1,2', ctx());
    expect(plan.preview.openingRows).toBe(2);
    expect(planImport('Name,Unit,Sell price\nA,pcs,1', ctx()).preview.openingRows).toBe(0);
  });
});

// Each column's message starts with its heading, so the person knows which column to fix. One case per column.
describe('fix round 1: every message names its column', () => {
  const cases: [string, string, string][] = [
    ['Sell price', 'Name,Unit,Sell price\nRice,pcs,abc', 'Sell price: enter an amount such as 1999 or 1999.50'],
    ['Cost price', 'Name,Unit,Sell price,Cost price\nRice,pcs,1,abc', 'Cost price: enter an amount such as 1999 or 1999.50'],
    ['Piece price', 'Name,Unit,Sell price,Pack size,Piece unit,Piece price\nRice,pcs,1,10,pcs,abc', 'Piece price: enter an amount such as 1999 or 1999.50'],
    ['Opening qty', 'Name,Unit,Sell price,Opening qty\nRice,pcs,1,abc', 'Opening qty: enter a quantity such as 2 or 2.5'],
    ['Pack size', 'Name,Unit,Sell price,Pack size,Piece unit\nRice,pcs,1,abc,pcs', 'Pack size: a pack must hold more than 1'],
    ['Low stock level', 'Name,Unit,Sell price,Low stock level\nRice,pcs,1,abc', 'Low stock level: enter a level such as 5 or 2.5'],
    ['GST rate', 'Name,Unit,Sell price,GST rate\nRice,pcs,1,abc', 'GST rate: enter a number from 0 to 40, without %'],
    ['HSN', 'Name,Unit,Sell price,HSN\nRice,pcs,1,12', 'HSN: enter 4 to 8 digits'],
    ['Barcode', `Name,Unit,Sell price,Barcode\nRice,pcs,1,${'9'.repeat(70)}`, 'Barcode: barcodes can be up to 64 characters'],
    ['Name', `Name,Unit,Sell price\n${'x'.repeat(121)},pcs,1`, 'Name: use up to 120 characters for the product name'],
    ['Expiry date', 'Name,Unit,Sell price,Tracks expiry,Opening qty,Expiry date\nRice,pcs,1,Yes,5,2027/03/31', 'Expiry date: write it as 2027-03-31 or 31-03-2027.'],
    ['Expiry date', 'Name,Unit,Sell price,Tracks expiry,Opening qty,Expiry date\nRice,pcs,1,Yes,5,2027-02-30', 'Expiry date: 2027-02-30 is not a date'],
    ['Option 1', 'Name,Unit,Sell price,Option 1,Value 1\nRice,pcs,1,' + 'o'.repeat(31) + ',x', 'Option 1: use up to 30 characters for the option name'],
    ['Colour', `Name,Unit,Sell price,Colour\nRice,pcs,1,${'c'.repeat(201)}`, 'Colour: use up to 200 characters for the detail value'],
  ];
  it.each(cases)('%s: its message starts with the heading', (column, csv, start) => {
    const messages = planImport(csv, ctx()).preview.errors.map((e) => e.message);
    expect(messages.find((m) => m.startsWith(start)), messages.join(' | ')).toBeDefined();
    expect(messages.some((m) => m.startsWith(`${column}:`))).toBe(true);
  });

  it('names the column of a quote fault in a cell', () => {
    const plan = planImport('Name,Unit,Sell price\nRice,pcs,"1"x', ctx());
    expect(plan.preview.errors[0]!.message.startsWith('Sell price: a closing quote')).toBe(true);
  });

  it('names the column of a character the database cannot store', () => {
    const plan = planImport('Name,Unit,Sell price\nRice\u0000,pcs,1', ctx());
    expect(plan.preview.errors[0]!.message.startsWith("Name: this cell has a character the database can't store.")).toBe(true);
  });

  it('names the first column with no heading when a row has more cells than headings', () => {
    const plan = planImport('Name,Unit,Sell price\nRice,pcs,1,extra', ctx());
    expect(plan.preview.errors[0]!.message.startsWith('Column D: this row has more cells')).toBe(true);
  });

  it('names the column of a name taken in the shop', () => {
    const plan = planImport('Name,Unit,Sell price\nRice,pcs,1', ctx({ takenNames: ['Rice'] }));
    expect(plan.preview.errors[0]!.message.startsWith('Name: a product named "Rice" is already in your shop.')).toBe(true);
  });
});

describe('fix round 2', () => {
  it('refuses a row with more cells than the heading row, so an unquoted 1,999 cannot shift the columns after it', () => {
    const { preview } = planImport('Name,Unit,Sell price,Opening qty,Barcode\nTea,kg,1,999,1,', ctx());
    expect(preview.errors).toEqual([
      { row: 2, message: 'Column F: this row has more cells than there are headings. Check for a comma inside a number or a name.' },
    ]);
    expect(planImport('Name,Unit,Sell price,,\nTea,kg,1,,', ctx()).preview.errors).toEqual([]);
  });

  // Every value goes in quoted, so a comma inside it is not a separator.
  const quoted = (value: string) => `"${value.replace(/"/g, '""')}"`;

  it('counts only rows with data toward the 2,000-row limit, and still numbers the blank rows', () => {
    const blanks = ',,\n'.repeat(2500);
    const plan = planImport(`Name,Unit,Sell price\nRice,pcs,10\n${blanks}Sugar,bag,1`, ctx());
    expect(plan.preview.errors).toEqual([{ row: 2503, message: expect.stringContaining('bag') }]);
    expect(() => planImport(`Name,Unit,Sell price\nRice,pcs,10\n${blanks}`, ctx())).not.toThrow();
  });

  it('refuses a barcode that a spreadsheet changes, and keeps codes that stay as typed', () => {
    for (const code of ['8.90123E+12', '8,9e12', "'8.90123E+12", '8,901,234,567,890', '8901234567890.00', "'123", '="123"', '12E5']) {
      const plan = planImport(`Name,Unit,Sell price,Barcode\nRice,pcs,1,${quoted(code)}`, ctx());
      expect(rowsOf(plan.preview.errors), code).toEqual([2]);
      expect(plan.preview.errors[0]!.message, code).toContain('Format the column as text');
    }
    for (const code of ['00123', 'AB-12', '8901234567890', '123']) {
      expect(planImport(`Name,Unit,Sell price,Barcode\nRice,pcs,1,${quoted(code)}`, ctx()).preview.errors, code).toEqual([]);
    }
  });

  it('refuses a quantity in a semicolon file that may mean a thousand, and shows both ways to write it', () => {
    for (const column of ['Opening qty', 'Low stock level', 'Pack size']) {
      const plan = planImport(`Name;Unit;Sell price;${column}\nRice;kg;1;12.500`, ctx());
      expect(rowsOf(plan.preview.errors), column).toEqual([2]);
      expect(plan.preview.errors[0]!.message).toContain('Write it as 1.5 or 1500.');
    }
    expect(planImport('Name;Unit;Sell price;Opening qty\nRice;kg;1;1.5', ctx()).preview.errors).toEqual([]);
  });

  it('reads 1.500 as 1.5 in a comma file, and refuses a quantity with a comma', () => {
    const ok = planImport('Name,Unit,Sell price,Opening qty\nRice,kg,1,1.500', ctx());
    expect(ok.preview.errors).toEqual([]);
    expect(ok.products[0]!.fields.variants[0]!.openingQty).toBe('1.5');
    const comma = planImport('Name,Unit,Sell price,Opening qty\nRice,kg,1,"1,5"', ctx());
    expect(rowsOf(comma.preview.errors)).toEqual([2]);
    expect(comma.preview.errors[0]!.message).toContain('no commas');
  });

  it('refuses a grouped price that starts with 0', () => {
    expect(rowsOf(planImport('Name,Unit,Sell price\nRice,pcs,"0,500"', ctx()).preview.errors)).toEqual([2]);
    expect(planImport('Name,Unit,Sell price\nRice,pcs,"10,000"', ctx()).preview.errors).toEqual([]);
  });

  it('gives one message for a bad sell price and still refuses the file', () => {
    const plan = planImport('Name,Unit,Sell price\nRice,pcs,"12,50"', ctx());
    expect(plan.preview.errors).toHaveLength(1);
    expect(plan.preview.errors[0]!.message).toContain('1250.50');
  });

  it('gives one message for a bad cost price when the person may not set cost', () => {
    const plan = planImport('Name,Unit,Sell price,Cost price\nRice,pcs,10,"1,5"', ctx({ can: { lists: true, stockIn: true, cost: false, create: true, ownCreate: true, ownStockIn: true } }));
    expect(plan.preview.errors).toHaveLength(1);
    expect(plan.preview.errors[0]!.message).toContain('1250.50');
  });

  it('keeps the other errors of rows that repeat a name without options', () => {
    const plan = planImport('Name,Unit,Sell price,Opening qty\nShoe,pcs,1,\nShoe,pcs,1,abc', ctx());
    const messages = plan.preview.errors.map((e) => `${e.row}: ${e.message}`);
    expect(messages).toContain('3: Name: this name is on row 2 too. Add an option such as Size, or use another name.');
    expect(plan.preview.errors.some((e) => e.row === 3 && !e.message.startsWith('Name: this name is on row'))).toBe(true);
  });

  it('refuses a line break inside Name, which is what two stray quotes do', () => {
    expect(rowsOf(planImport('Name,Unit,Sell price\n"Rice\nBasmati",pcs,1', ctx()).preview.errors)).toEqual([2]);
    expect(rowsOf(planImport('Name,Unit,Sell price\n"Rice,pcs,1\nSugar,kg,2\n"', ctx()).preview.errors)).toEqual([2]);
  });

  it('reports a quote fault in the heading row at row 1', () => {
    const stray = planImport('"Name"x,Unit,Sell price\nRice,pcs,1', ctx());
    expect(rowsOf(stray.preview.errors)).toEqual([1]);
    expect(stray.preview.errors[0]!.message).toContain('closing quote');
    expect(stray.products).toEqual([]);
    expect(rowsOf(planImport('"Name,Unit,Sell price\nRice,pcs,1', ctx()).preview.errors)).toEqual([1]);
  });
});

// Fix round 2: wording of column messages, and the two surviving mutations.
describe('fix round 2: wording', () => {
  it('names the extra column when an earlier extra column is empty', () => {
    const messages = planImport(`Name,Unit,Sell price,Colour,Size\nRice,pcs,1,,${'s'.repeat(201)}`, ctx()).preview.errors.map((e) => e.message);
    expect(messages).toEqual(['Size: use up to 200 characters for the detail value.']);
  });

  it('gives a badly written expiry date one message, the format it accepts', () => {
    const errors = planImport('Name,Unit,Sell price,Tracks expiry,Opening qty,Expiry date\nRice,pcs,1,Yes,5,2027/03/31', ctx()).preview.errors;
    expect(errors.map((e) => e.message)).toEqual(['Expiry date: write it as 2027-03-31 or 31-03-2027.']);
  });

  it('says what an empty option value should be, with an example', () => {
    const messages = planImport('Name,Unit,Sell price,Option 1,Value 1\nRice,pcs,1,Size,', ctx()).preview.errors.map((e) => e.message);
    expect(messages).toContain('Value 1: enter a value, such as Red.');
  });

  it('keeps the shared text for an option value that is too long', () => {
    const messages = planImport(`Name,Unit,Sell price,Option 1,Value 1\nRice,pcs,1,Size,${'v'.repeat(41)}`, ctx()).preview.errors.map((e) => e.message);
    expect(messages).toEqual(['Value 1: use up to 40 characters for the option value.']);
  });

  it('names GST without a percent sign, and HSN once', () => {
    const gst = planImport('Name,Unit,Sell price,GST rate\nRice,pcs,1,5%', ctx()).preview.errors.map((e) => e.message);
    expect(gst).toEqual(['GST rate: enter a number from 0 to 40, without %, such as 5 or 18.']);
    const hsn = planImport('Name,Unit,Sell price,HSN\nRice,pcs,1,12', ctx()).preview.errors.map((e) => e.message);
    expect(hsn).toEqual(['HSN: enter 4 to 8 digits, or leave it empty.']);
  });
});

// Fix round 3: the value column comes from the position, and a date that does not exist is named as typed.
describe('fix round 3', () => {
  const values = (csv: string) => planImport(csv, ctx()).preview.errors.map((e) => e.message);
  it('names Value 2 for an empty second value, and Value 3 for a long third value', () => {
    expect(values('Name,Unit,Sell price,Option 1,Value 1,Option 2,Value 2\nRice,pcs,1,Size,S,Colour,')).toContain('Value 2: enter a value, such as Red.');
    expect(values(`Name,Unit,Sell price,Option 1,Value 1,Option 2,Value 2,Option 3,Value 3\nRice,pcs,1,Size,S,Colour,Red,Band,${'v'.repeat(41)}`)).toEqual([
      'Value 3: use up to 40 characters for the option value.',
    ]);
  });
  it('names Value 2 for a long second value', () => {
    expect(values(`Name,Unit,Sell price,Option 1,Value 1,Option 2,Value 2\nRice,pcs,1,Size,S,Colour,${'v'.repeat(41)}`)).toEqual([
      'Value 2: use up to 40 characters for the option value.',
    ]);
  });
  it('names a date that does not exist as typed, with one message', () => {
    expect(values('Name,Unit,Sell price,Tracks expiry,Opening qty,Expiry date\nRice,pcs,1,Yes,5,30-02-2027')).toEqual([
      'Expiry date: 30-02-2027 is not a date. Write it as 2027-03-31 or 31-03-2027.',
    ]);
  });
});

// What a person reads about an imported file speaks of rows and options, and of where Lists is.
describe('import wording', () => {
  const messages = (csv: string) => planImport(csv, ctx()).preview.errors.map((e) => e.message);
  const head = 'Name,Unit,Sell price,Option 1,Value 1,Barcode\n';

  it('says where to add a unit', () => {
    expect(messages('Name,Unit,Sell price\nRice,bag,1')).toEqual(['Unit: "bag" isn\'t in your list. Choose one from the list, or add it in Settings, Products, Lists first.']);
    expect(messages('Name,Unit,Sell price,Pack size,Piece unit\nRice,pcs,1,10,bit')).toContain('Piece unit: "bit" isn\'t in your list. Choose one from the list, or add it in Settings, Products, Lists first.');
  });

  it('speaks of rows where the shared rules speak of variants', () => {
    expect(messages(`${head}Shoe,pcs,1,Size,6,\nShoe,pcs,1,Size,6,`)).toEqual(['Two rows of this product have the same options. Remove one or change a value.']);
    expect(messages(`${head}Shoe,pcs,1,Size,6,111\nShoe,pcs,1,Size,7,111`)).toEqual(['Barcode: two rows of this product have the same one. Give each row its own.']);
    const many = Array.from({ length: 101 }, (_, i) => `Shoe,pcs,1,Size,${i},`).join('\n');
    expect(messages(head + many)).toEqual(['A product can have up to 100 rows.']);
  });
});
