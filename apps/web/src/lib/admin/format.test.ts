import { describe, expect, test } from 'bun:test';
import { formatDateTime, initialOf } from './format';

describe('formatDateTime', () => {
  test('日本時間の YYYY/MM/DD HH:mm', () => {
    expect(formatDateTime('2026-12-29T03:04:00Z')).toBe('2026/12/29 12:04');
    expect(formatDateTime(new Date('2026-12-31T15:30:00Z'))).toBe('2027/01/01 00:30');
  });

  test('読めない値は空文字', () => {
    expect(formatDateTime(null)).toBe('');
    expect(formatDateTime('not a date')).toBe('');
  });
});

describe('initialOf', () => {
  test('頭文字を大文字で返し、無ければ ?', () => {
    expect(initialOf('shuntaka')).toBe('S');
    expect(initialOf('  ')).toBe('?');
    expect(initialOf(undefined)).toBe('?');
  });
});
