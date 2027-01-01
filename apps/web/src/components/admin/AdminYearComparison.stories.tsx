import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import '@/app/admin/admin.css';
import { type AnalyticsArticle, compareYears, fromExternal, yearsOf } from '@/lib/admin/analytics';
import { externalArticles } from '@/lib/admin/externalArticles';
import { AdminYearComparison } from './AdminYearComparison';

const BLOG: Record<number, Record<string, number>> = {
  2021: { typescript: 6, aws: 4, 開発環境: 4, neovim: 3 },
  2022: { 開発環境: 3, neovim: 2, go: 2, zig: 2 },
  2023: { イベント参加: 5, deno: 2, neovim: 1 },
  2024: { rust: 2, neovim: 2, イベント参加: 2 },
  2025: { rust: 4, mcp: 3, 開発環境: 3 },
  2026: { 開発環境: 7, tauri: 5, tidb: 3, kubernetes: 3, rust: 3 },
};

const articles: AnalyticsArticle[] = [
  ...Object.entries(BLOG).flatMap(([year, categories]) =>
    Object.entries(categories).flatMap(([category, count]) =>
      Array.from({ length: count }, (_, i) => ({
        site: 'blog' as const,
        year: Number(year),
        monthDay: `${String(i + 1).padStart(2, '0')}/10`,
        categories: [category],
      })),
    ),
  ),
  ...fromExternal(externalArticles.articles),
];
const AFTER = new Date('2027-01-01T00:00:00Z');

const meta = {
  title: 'Admin/AdminYearComparison',
  component: AdminYearComparison,
  args: {
    comparison: compareYears(articles, 2026, AFTER),
    selectableYears: yearsOf(articles),
    onYear: () => {},
    site: null,
    onSite: () => {},
    syncedAt: externalArticles.syncedAt,
  },
  decorators: [
    (Story) => (
      <div className="admin admin-wrap">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof AdminYearComparison>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const OneSite: Story = {
  args: { site: 'devio', comparison: compareYears(articles, 2026, AFTER, 'devio') },
};

/** 進行中の年は、どの年も同じ月日までで数える */
export const InProgress: Story = {
  args: { comparison: compareYears(articles, 2026, new Date('2026-06-15T00:00:00Z')) },
};
