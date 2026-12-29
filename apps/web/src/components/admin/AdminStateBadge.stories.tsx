import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import '@/app/admin/admin.css';
import { AdminStateBadge } from './AdminStateBadge';

const meta = {
  title: 'Admin/AdminStateBadge',
  component: AdminStateBadge,
  args: { state: 'importing' },
  argTypes: {
    state: {
      control: 'select',
      options: ['importing', 'stalled', 'reflecting', 'failed', 'removed', 'draft', 'reflected'],
    },
  },
} satisfies Meta<typeof AdminStateBadge>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Importing: Story = {};
export const Reflecting: Story = { args: { state: 'reflecting' } };
export const Failed: Story = { args: { state: 'failed' } };
export const Removed: Story = { args: { state: 'removed' } };
export const Draft: Story = { args: { state: 'draft' } };
export const Reflected: Story = { args: { state: 'reflected' } };
