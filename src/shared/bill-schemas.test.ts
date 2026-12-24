import { describe, expect, it } from 'vitest';
import { kindsFor } from './bill-schemas.ts';

describe('the kinds of bill a branch can make', () => {
  const b = { gstin: '29ABCDE1234F1Z5', gstStateCode: '29', gstScheme: 'regular' };
  it('follows the GSTIN, the state code and the scheme', () => {
    expect(kindsFor(b)).toEqual(['gst', 'normal']);
    expect(kindsFor({ ...b, gstin: null })).toEqual(['normal']);
    expect(kindsFor({ ...b, gstStateCode: '' })).toEqual(['normal']);
    expect(kindsFor({ ...b, gstScheme: 'composition' })).toEqual(['supply']);
  });
});
