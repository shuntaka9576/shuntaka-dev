import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import '@/app/admin/admin.css';
import { AdminMaterialView } from './AdminMaterialView';

// Storybook には /materials が無いので、iframe と画像の中身は空になる。見出しの行と枠の大きさを見る
const meta = {
  title: 'Admin/AdminMaterialView',
  component: AdminMaterialView,
  args: {
    file: {
      path: '20261229-paper-notes/README.md',
      size: 2_400,
      html: '20261229-paper-notes/README.md.html',
    },
  },
  decorators: [
    (Story) => (
      <div className="admin-detail">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof AdminMaterialView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Markdown: Story = {};

export const Pdf: Story = {
  args: { file: { path: '20261229-paper-notes/ja.pdf', size: 18_802_771 } },
};

export const Unsupported: Story = {
  args: { file: { path: '20261229-paper-notes/archive.zip', size: 1_200_000 } },
};
