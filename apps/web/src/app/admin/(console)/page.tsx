import { AdminArticles } from '@/components/admin/AdminArticles';

// ログインを確かめてから描く（(console)/layout.tsx）
export const instant = false;

export default function AdminArticlesPage() {
  return <AdminArticles />;
}
