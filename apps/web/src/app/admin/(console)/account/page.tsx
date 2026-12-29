import type { Metadata } from 'next';
import { AdminAccount } from '@/components/admin/AdminAccount';

export const metadata: Metadata = { title: 'account | admin' };

// ログインを確かめてから描く（(console)/layout.tsx）
export const instant = false;

export default function AdminAccountPage() {
  return <AdminAccount />;
}
