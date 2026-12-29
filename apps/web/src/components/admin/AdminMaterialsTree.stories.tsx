import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import '@/app/admin/admin.css';
import { buildTree } from '@/lib/admin/materials';
import { AdminMaterialsTree } from './AdminMaterialsTree';

const nodes = buildTree([
  {
    path: '20261229-paper-notes/README.md',
    size: 2_400,
    html: '20261229-paper-notes/README.md.html',
  },
  { path: '20261229-paper-notes/ja.pdf', size: 18_802_771 },
  { path: '20261229-paper-notes/figures/fig1.png', size: 420_000 },
  { path: '20261229-paper-notes/figures/fig2.svg', size: 12_000 },
  { path: '20261229-paper-notes/slides.html', size: 64_000 },
  { path: '20261201-older-notes/notes.txt', size: 300 },
]);

const meta = {
  title: 'Admin/AdminMaterialsTree',
  component: AdminMaterialsTree,
  args: {
    nodes,
    expanded: new Set(['20261229-paper-notes', '20261229-paper-notes/figures']),
    selected: '20261229-paper-notes/ja.pdf',
    onToggle: () => {},
    onSelect: () => {},
  },
  decorators: [
    (Story) => (
      <div className="admin-list">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof AdminMaterialsTree>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Expanded: Story = {};

export const Collapsed: Story = {
  args: { expanded: new Set(), selected: null },
};
