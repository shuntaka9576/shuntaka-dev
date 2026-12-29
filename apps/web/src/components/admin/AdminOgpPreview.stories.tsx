import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import '@/app/admin/admin.css';
import { SITE_OG_IMAGE } from '@/lib/constants';
import { AdminOgpPreview } from './AdminOgpPreview';

const meta = {
  title: 'Admin/AdminOgpPreview',
  component: AdminOgpPreview,
  args: {
    article: {
      title: 'Aurora DSQL に移した',
      description: 'TiDB から Aurora DSQL へ移したときの記録',
      thumbnail: null,
      smallOgp: false,
      // Storybook では署名付きの自動生成の画像を作れないので、サイト共通の画像で枠だけ見る
      ogpUrl: SITE_OG_IMAGE,
      status: 'published',
    },
  },
} satisfies Meta<typeof AdminOgpPreview>;

export default meta;
type Story = StoryObj<typeof meta>;

export const LargeCard: Story = {};

export const SmallCard: Story = {
  args: { article: { ...meta.args.article, smallOgp: true } },
};

export const Draft: Story = {
  args: { article: { ...meta.args.article, status: 'draft' } },
};
