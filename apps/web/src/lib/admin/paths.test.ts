import { describe, expect, test } from 'bun:test';
import { ADMIN_PATH_GUARD_JS, isAdminPath } from './paths';

const cases: [string, boolean][] = [
  ['/admin', true],
  ['/admin/', true],
  ['/admin/login', true],
  ['/admin/materials', true],
  ['/administrator', false],
  ['/', false],
  ['/shuntaka/articles/admin', false],
];

describe('isAdminPath', () => {
  test.each(cases)('%s → %p', (pathname, expected) => {
    expect(isAdminPath(pathname)).toBe(expected);
  });
});

describe('ADMIN_PATH_GUARD_JS', () => {
  test('isAdminPath と同じ正規表現で、/admin なら何もせずに返る', () => {
    expect(ADMIN_PATH_GUARD_JS).toBe('if(/^\\/admin(?:\\/|$)/.test(location.pathname))return;');
  });
});
