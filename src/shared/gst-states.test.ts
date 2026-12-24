import { describe, expect, it } from 'vitest';
import { GST_STATES, stateText } from './gst-states.ts';

describe('GST state codes', () => {
  it('has 01 to 38 and 97, in order, each once', () => {
    const want = [...Array.from({ length: 38 }, (_, i) => String(i + 1).padStart(2, '0')), '97'];
    expect(GST_STATES.map(([code]) => code)).toEqual(want);
    expect(new Set(GST_STATES.map(([, name]) => name)).size).toBe(39);
  });

  it('writes the code with its name, and an unknown code alone', () => {
    expect(stateText('27')).toBe('27 Maharashtra');
    expect(stateText('99')).toBe('99');
    expect(stateText('')).toBe('');
  });
});
