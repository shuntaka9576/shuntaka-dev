import { SITE_OG_IMAGE } from '@/lib/constants';

export type TwitterCard = 'summary' | 'summary_large_image';

/** OGP の画像の出どころ。thumbnail: 記事の frontmatter、site: サイト共通の正方形、auto: 記事名入りの自動生成 */
export type OgpImageSource = 'thumbnail' | 'site' | 'auto';

export interface OgpInput {
  thumbnail?: string | null;
  smallOgp?: boolean;
  /** blog-api が返す、記事名入りの自動生成の画像（Cloudinary の署名付き URL） */
  ogpUrl: string;
}

export interface OgpChoice {
  card: TwitterCard;
  image: string;
  source: OgpImageSource;
}

/**
 * 記事の OGP の画像とカードの大きさを選ぶ。記事ページの generateMetadata と /admin の OGP のプレビューが使う。
 * thumbnail があればそれ、small_ogp ならサイト共通の正方形、どちらでもなければ記事名入りの自動生成。
 * カードは small_ogp だけで決まる
 */
export function chooseOgp({ thumbnail, smallOgp, ogpUrl }: OgpInput): OgpChoice {
  const card: TwitterCard = smallOgp ? 'summary' : 'summary_large_image';
  const trimmed = thumbnail?.trim();
  if (trimmed) return { card, image: trimmed, source: 'thumbnail' };
  if (smallOgp) return { card, image: SITE_OG_IMAGE, source: 'site' };
  return { card, image: ogpUrl, source: 'auto' };
}
