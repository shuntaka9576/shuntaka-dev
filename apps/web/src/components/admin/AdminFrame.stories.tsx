import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import '@/app/admin/admin.css';
import { AdminFrame } from './AdminFrame';

const meta = {
  title: 'Admin/AdminFrame',
  component: AdminFrame,
  args: {
    userName: 'shuntaka',
    onSignOut: () => {},
    children: <p className="admin-muted">本文</p>,
  },
  parameters: {
    layout: 'fullscreen',
    nextjs: { navigation: { pathname: '/admin' } },
  },
} satisfies Meta<typeof AdminFrame>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Articles: Story = {};

export const Account: Story = {
  parameters: { nextjs: { navigation: { pathname: '/admin/account' } } },
};

/** ログインを確かめている間はヘッダーに利用者を出さない */
export const Checking: Story = {
  args: { userName: null, children: <p className="admin-muted">確かめています…</p> },
};
