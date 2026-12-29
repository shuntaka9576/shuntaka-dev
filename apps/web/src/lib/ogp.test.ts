import { describe, expect, test } from 'bun:test';
import { SITE_OG_IMAGE } from '@/lib/constants';
import { chooseOgp } from './ogp';

const ogpUrl = 'https://res.cloudinary.com/example/auto.webp';

describe('chooseOgp', () => {
  test('thumbnail があればそれを使い、カードは small_ogp で決まる', () => {
    expect(chooseOgp({ thumbnail: ' /images/a/cover.png ', smallOgp: false, ogpUrl })).toEqual({
      card: 'summary_large_image',
      image: '/images/a/cover.png',
      source: 'thumbnail',
    });
    expect(chooseOgp({ thumbnail: '/images/a/cover.png', smallOgp: true, ogpUrl }).card).toBe(
      'summary',
    );
  });

  test('small_ogp ならサイト共通の画像の小さいカード', () => {
    expect(chooseOgp({ thumbnail: null, smallOgp: true, ogpUrl })).toEqual({
      card: 'summary',
      image: SITE_OG_IMAGE,
      source: 'site',
    });
  });

  test('どちらも無ければ記事名入りの自動生成の大きいカード', () => {
    expect(chooseOgp({ thumbnail: '  ', ogpUrl })).toEqual({
      card: 'summary_large_image',
      image: ogpUrl,
      source: 'auto',
    });
  });
});
