// /admin の materials の画面で使う、一覧の読み取りと木の組み立て。一覧は blog-api の webhook が
// 同期のたびに /materials/.index.json に書く（apps/blog-api/api/src/materials_sync.rs）

/** 一覧のパス。ファイルと同じく署名付き Cookie が要る */
export const MATERIALS_INDEX_PATH = '/materials/.index.json';

export interface MaterialsIndexFile {
  path: string;
  size: number;
  /** md を HTML にしたもののパス */
  html?: string;
}

export interface MaterialsIndex {
  /** 同期した push の commit */
  commit: string;
  generatedAt: string;
  files: MaterialsIndexFile[];
  /** 置けなかったファイルと理由 */
  failed: { path: string; reason: string }[];
}

export type MaterialsNode =
  | { kind: 'dir'; name: string; path: string; children: MaterialsNode[] }
  | { kind: 'file'; name: string; path: string; size: number; html?: string };

/**
 * パスの一覧から木を作る。いちばん上の階層は名前の逆順（フォルダ名が日付で始まるので新しい順）、
 * その下はフォルダを先にして名前順
 */
export function buildTree(files: readonly MaterialsIndexFile[]): MaterialsNode[] {
  const root: MaterialsNode[] = [];
  for (const file of files) {
    const parts = file.path.split('/');
    let level = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const path = parts.slice(0, i + 1).join('/');
      let dir = level.find(
        (n): n is Extract<MaterialsNode, { kind: 'dir' }> => n.kind === 'dir' && n.path === path,
      );
      if (!dir) {
        dir = { kind: 'dir', name: parts[i], path, children: [] };
        level.push(dir);
      }
      level = dir.children;
    }
    level.push({
      kind: 'file',
      name: parts[parts.length - 1],
      path: file.path,
      size: file.size,
      ...(file.html && { html: file.html }),
    });
  }
  sortTree(root, true);
  return root;
}

const collator = new Intl.Collator('ja', { numeric: true });

function sortTree(nodes: MaterialsNode[], top: boolean): void {
  nodes.sort((a, b) => {
    if (top) return collator.compare(b.name, a.name);
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return collator.compare(a.name, b.name);
  });
  for (const node of nodes) if (node.kind === 'dir') sortTree(node.children, false);
}

/** パスのファイルを探す */
export function findFile(
  nodes: readonly MaterialsNode[],
  path: string,
): Extract<MaterialsNode, { kind: 'file' }> | null {
  for (const node of nodes) {
    if (node.kind === 'file' && node.path === path) return node;
    if (node.kind === 'dir' && path.startsWith(`${node.path}/`))
      return findFile(node.children, path);
  }
  return null;
}

/** ファイルを開いたときに広げるフォルダ（a/b/c.pdf なら a と a/b） */
export function ancestorDirs(path: string): string[] {
  const parts = path.split('/');
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
}

export type MaterialKind =
  | 'markdown'
  | 'html'
  | 'pdf'
  | 'image'
  | 'video'
  | 'audio'
  | 'text'
  | 'other';

const KINDS: Record<string, MaterialKind> = {
  md: 'markdown',
  markdown: 'markdown',
  html: 'html',
  htm: 'html',
  pdf: 'pdf',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  avif: 'image',
  svg: 'image',
  ico: 'image',
  mp4: 'video',
  webm: 'video',
  mp3: 'audio',
  wav: 'audio',
  txt: 'text',
  text: 'text',
  log: 'text',
  csv: 'text',
  tsv: 'text',
  json: 'text',
  yaml: 'text',
  yml: 'text',
  toml: 'text',
  tex: 'text',
  bib: 'text',
  css: 'text',
  js: 'text',
  mjs: 'text',
  py: 'text',
  rs: 'text',
  ts: 'text',
  tsx: 'text',
  sh: 'text',
};

/** 拡張子から出し方を決める。Content-Type は同期の側（materials_sync.rs の content_type）で決まる */
export function materialKind(path: string): MaterialKind {
  const name = path.split('/').pop() ?? path;
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return 'other';
  return KINDS[name.slice(dot + 1).toLowerCase()] ?? 'other';
}

/** /materials/ の下の URL。パスの各部分をエンコードする（日本語や空白の名前がある） */
export function materialUrl(path: string): string {
  return `/materials/${path.split('/').map(encodeURIComponent).join('/')}`;
}

/** 大きさを B / KB / MB で出す */
export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

export type MaterialsIndexResult =
  | { ok: true; index: MaterialsIndex }
  | { ok: false; status: number };

/** 一覧を読む。403 なら署名付き Cookie を取り直して 1 回だけやり直す（adminFetch と同じ） */
export async function fetchMaterialsIndex(
  refreshCdnCookies: () => Promise<boolean>,
  fetchImpl: typeof fetch = fetch,
): Promise<MaterialsIndexResult> {
  const once = () =>
    fetchImpl(MATERIALS_INDEX_PATH, { credentials: 'same-origin', cache: 'no-store' });
  try {
    let res = await once();
    if (res.status === 403 && (await refreshCdnCookies())) res = await once();
    if (!res.ok) return { ok: false, status: res.status };
    const index = (await res.json()) as MaterialsIndex;
    if (!Array.isArray(index.files)) return { ok: false, status: 0 };
    return { ok: true, index: { ...index, failed: index.failed ?? [] } };
  } catch {
    return { ok: false, status: 0 };
  }
}
