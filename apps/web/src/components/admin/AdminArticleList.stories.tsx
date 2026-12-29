import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import '@/app/admin/admin.css';
import type { AdminArticleItem } from '@/lib/admin/articles';
import { AdminArticleList } from './AdminArticleList';

const base: AdminArticleItem = {
  slug: '20261229-example',
  userName: 'shuntaka',
  title: 'Aurora DSQL に移した',
  status: 'published',
  publishedAt: '2026-12-20T00:00:00Z',
  createdAt: '2026-12-20T00:00:00Z',
  updatedAt: '2026-12-29T03:00:00Z',
  sync: null,
};

const meta = {
  title: 'Admin/AdminArticleList',
  component: AdminArticleList,
  args: {
    rows: [
      {
        item: {
          ...base,
          slug: '20261229-new',
          title: null,
          status: null,
          updatedAt: null,
          createdAt: null,
        },
        state: 'importing',
      },
      { item: base, state: 'reflecting' },
      {
        item: { ...base, slug: '20261201-failed', title: '取り込みに失敗した記事' },
        state: 'failed',
      },
      {
        item: { ...base, slug: '20261101-draft', title: '下書きの記事', status: 'draft' },
        state: 'draft',
      },
      { item: { ...base, slug: '20261001-old', title: '前からある記事' }, state: 'reflected' },
    ],
    total: 5,
    selected: '20261229-example',
    onSelect: () => {},
    sort: 'updated',
    onSort: () => {},
    filter: 'all',
    onFilter: () => {},
    activity: ['push 3f9c2e1 を取り込み中（1 本）', '記事ページへの反映を待っています（1 本）'],
  },
} satisfies Meta<typeof AdminArticleList>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Empty: Story = {
  args: { rows: [], filter: 'removed', activity: [] },
};
