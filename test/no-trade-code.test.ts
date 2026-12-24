import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { STARTER_KEYS } from '../src/shared/starter-lists.ts';

// No trade may be named in code: only the starter list data (src/shared/starter-lists.ts) and tests may name one.
// Starter keys other than 'any', plus the trade words the design names and their plurals.
const TRADE_WORDS = [
  ...new Set([...STARTER_KEYS.filter((key) => key !== 'any'), 'bakery', 'bakeries', 'grocery', 'groceries', 'footwear', 'hardware']),
];
const WORD = new RegExp(`\\b(${TRADE_WORDS.join('|')})\\b`, 'i');

// Names are split at camelCase humps and underscores first, so BakeryCard, isFootwear and IS_HARDWARE match too.
const spaced = (text: string): string =>
  text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .replace(/_/g, ' ');

// The trade word in a piece of text (a line or a file's relative path), or undefined.
function wordIn(text: string): string | undefined {
  return spaced(text).match(WORD)?.[0];
}

// Lines of text that name a trade, as 'line: word' entries. Used on every file read below, and on a planted sample.
function tradeWordsIn(text: string): string[] {
  return text.split('\n').flatMap((line, i) => {
    const hit = wordIn(line);
    return hit ? [`${i + 1}: ${hit}`] : [];
  });
}

// Every file under a folder, except tests and the one starter-list file that may name trades.
function codeFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((name) => !/\.(test|spec)\.[a-z]+$/.test(name) && !name.endsWith('starter-lists.ts'))
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile());
}

// Each hit as 'relative/path: word' for a file name, and as 'relative/path:line: word' for a line of its text.
function tradeHitsIn(root: string): string[] {
  return codeFiles(root).flatMap((file) => {
    const name = relative(root, file);
    const nameHit = wordIn(name) ? [`${name}: file name names "${wordIn(name)}"`] : [];
    const lineHits = tradeWordsIn(readFileSync(file, 'utf8')).map((hit) => `${name}:${hit}`);
    return [...nameHit, ...lineHits];
  });
}

const API_SRC = fileURLToPath(new URL('../src', import.meta.url));
// The UI repository sits next to the API. Without it, the UI part is skipped, and the test says so.
const UI_SRC = fileURLToPath(new URL('../../vyom-ui/src', import.meta.url));
const uiPresent = existsSync(UI_SRC);
if (!uiPresent) process.stderr.write(`\nNOTE: ${UI_SRC} not found, so the UI part of the trade-word check is SKIPPED.\n`);

describe('no trade in code', () => {
  it('finds a trade word in a sample, so the scan below can fail', () => {
    expect(tradeWordsIn('ok\nconst list = "Bakery";\nFootwear here')).toEqual(['2: Bakery', '3: Footwear']);
    expect(tradeWordsIn('const kind = "any";\nconst store = "retail";')).toEqual([]);
    expect(tradeWordsIn('const c = BakeryCard;\nconst f = isFootwear;\nconst H = IS_HARDWARE;')).toEqual([
      '1: Bakery',
      '2: Footwear',
      '3: HARDWARE',
    ]);
    expect(tradeWordsIn('const b = "bakeries";\nconst g = groceries;')).toEqual(['1: bakeries', '2: groceries']);
  });

  it('finds a trade word in a file name, the relative path too', () => {
    expect(wordIn('components/BakeryCard.tsx')).toBe('Bakery');
    expect(wordIn('lib/product-hardware-list.ts')).toBe('hardware');
    expect(wordIn('routes/lists.ts')).toBeUndefined();
  });

  it('API src names no trade outside starter-lists.ts and tests', () => {
    expect(tradeHitsIn(API_SRC)).toEqual([]);
  });

  it.skipIf(!uiPresent)('UI src names no trade outside starter-lists.ts and tests', () => {
    expect(tradeHitsIn(UI_SRC)).toEqual([]);
  });
});
