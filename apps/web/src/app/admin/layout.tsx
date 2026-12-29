import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { ADMIN_ENABLED } from '@/lib/admin/paths';
import './admin.css';

// /admin（管理画面）。設計は docs/source/98_tasks/2026-12-29-admin-article-sync/index.md。
// 画面はブラウザでデータを読むだけの静的な殻で、記事や materials の中身は HTML に入らない。
// 解析のタグは読まない（GoogleTagManager.tsx と Clarity.tsx がパスで外す）
export const metadata: Metadata = {
  title: 'admin',
  robots: { index: false, follow: false, nocache: true },
};

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  if (!ADMIN_ENABLED) notFound();
  return children;
}
