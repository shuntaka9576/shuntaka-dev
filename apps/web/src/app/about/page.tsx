import type { Metadata } from 'next';
import Image from 'next/image';
import { BaseLayout } from '@/components/BaseLayout';
import { HashiMascot } from '@/components/HashiMascot';
import { PageReady } from '@/components/PageReady';
import { SITE_URL } from '@/lib/constants';

export const metadata: Metadata = {
  alternates: {
    canonical: `${SITE_URL}/about`,
    types: {
      'application/rss+xml': '/feed',
    },
  },
};

const links = [
  {
    icon: '/assets/github.svg',
    name: 'shuntaka9576',
    href: 'https://github.com/shuntaka9576',
  },
  {
    icon: '/assets/x.svg',
    name: 'shuntaka_dev',
    href: 'https://x.com/shuntaka_dev',
  },
  {
    icon: '/assets/zenn.svg',
    name: 'shuntaka',
    href: 'https://zenn.dev/shuntaka',
  },
  {
    icon: '/assets/sd.svg',
    name: 'shuntaka',
    href: 'https://speakerdeck.com/shuntaka',
  },
  {
    icon: '/assets/ochaIcon.svg',
    name: 'shuntaka.dev',
    href: 'https://shuntaka.dev',
  },
  {
    icon: '/assets/devio.svg',
    name: 'shuntaka',
    href: 'https://dev.classmethod.jp/author/takahashi-shunichi/',
  },
  {
    icon: '/assets/bluesky.svg',
    name: 'shuntaka.bsky.social',
    href: 'https://bsky.app/profile/shuntaka.bsky.social',
  },
];

export default function AboutPage() {
  return (
    <BaseLayout showTypeHeader currentTab="about" narrow>
      <main className="w-full">
        <div className="flex items-center gap-2 pb-2">
          <span>Shunichi Takahashi a.k.a shuntaka</span>
          <HashiMascot width={32} height={42} />
        </div>
        <div className="flex pb-4">
          {links.map((link) => (
            <a
              key={link.href}
              href={link.href}
              className="pr-2 pb-2"
              target="_blank"
              rel="noreferrer"
            >
              <Image src={link.icon} alt={link.name} width={24} height={24} />
            </a>
          ))}
        </div>
        <div className="pb-4">
          <div>Career</div>
          <div className="p-2">
            <p>201204 TDU EC</p>
            <p>201604 QUICK Corp.</p>
            <p>201908 Classmethod, Inc.</p>
          </div>
        </div>
        <div>
          <div>Like</div>
          <div className="p-2">
            <p>TypeScript</p>
            <p>Go</p>
            <p>Rust</p>
            <p>Neovim</p>
            <p>AWS(Serverless, ECS, etc..)</p>
            <p>Cloudflare</p>
          </div>
        </div>
        <div className="pt-4">
          <div>Site Policy</div>
          <div className="p-2 text-sm text-[var(--color-text-muted)]">
            <p>
              本サイトはアクセス解析のため Google Analytics / Microsoft Clarity を使用しています。
            </p>
          </div>
        </div>
        <PageReady />
      </main>
    </BaseLayout>
  );
}
