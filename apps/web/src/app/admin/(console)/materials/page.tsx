import { AdminMaterials } from '@/components/admin/AdminMaterials';

// ログインを確かめてから描く（(console)/layout.tsx）
export const instant = false;

export default function AdminMaterialsPage() {
  return <AdminMaterials />;
}
