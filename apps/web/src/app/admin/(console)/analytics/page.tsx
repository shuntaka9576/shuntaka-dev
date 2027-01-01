import type { Metadata } from 'next';
import { AdminAnalytics } from '@/components/admin/AdminAnalytics';

export const metadata: Metadata = { title: 'analytics | admin' };

// ログインを確かめてから描く（(console)/layout.tsx）
export const instant = false;

export default function AdminAnalyticsPage() {
  return <AdminAnalytics />;
}
