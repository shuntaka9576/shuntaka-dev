import { AdminSessionProvider } from '@/components/admin/AdminSessionProvider';

// ログインが要る画面（articles、materials、analytics、account）。中身はブラウザでログインを確かめてから出すので、
// 事前に描けるのは外枠だけ。下の各ページは instant = false で、事前に描けないことを Next.js に伝える
export default function ConsoleLayout({ children }: { children: React.ReactNode }) {
  return <AdminSessionProvider>{children}</AdminSessionProvider>;
}
