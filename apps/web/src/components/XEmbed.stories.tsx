import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { XEmbed } from './XEmbed';

// X の widgets.js を読み込むため、表示にはネットワーク接続が要る
const meta = {
  title: 'Components/XEmbed',
  component: XEmbed,
} satisfies Meta<typeof XEmbed>;

export default meta;
type Story = StoryObj<typeof meta>;

export const TextPost: Story = {
  args: { id: '2005455430907216136' },
};

export const VideoPost: Story = {
  args: { id: '2135139540893577598' },
};

// 消えたポストや存在しない ID では、X へのリンクだけを残す
export const MissingPost: Story = {
  args: { id: '1' },
};
