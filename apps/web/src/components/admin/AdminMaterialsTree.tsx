'use client';

import { formatBytes, type MaterialsNode } from '@/lib/admin/materials';

interface AdminMaterialsTreeProps {
  nodes: MaterialsNode[];
  /** 広げたフォルダのパス */
  expanded: ReadonlySet<string>;
  selected: string | null;
  onToggle: (path: string) => void;
  onSelect: (path: string) => void;
}

function Chevron() {
  return (
    <svg
      className="admin-tree-chevron"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      aria-hidden="true"
    >
      <path d="M6 3l5 5-5 5" />
    </svg>
  );
}

// materials のフォルダの木。フォルダは押すと開閉し、ファイルは押すと右に中身を出す
export function AdminMaterialsTree(props: AdminMaterialsTreeProps) {
  return (
    <ul className="admin-tree" role="tree" aria-label="materials">
      <TreeRows {...props} depth={0} />
    </ul>
  );
}

function TreeRows({
  nodes,
  expanded,
  selected,
  onToggle,
  onSelect,
  depth,
}: AdminMaterialsTreeProps & { depth: number }) {
  return nodes.map((node) => {
    const style = { '--depth': depth } as React.CSSProperties;
    if (node.kind === 'dir') {
      const open = expanded.has(node.path);
      return (
        <li key={node.path} role="none">
          <button
            type="button"
            role="treeitem"
            aria-expanded={open}
            style={style}
            onClick={() => onToggle(node.path)}
          >
            <Chevron />
            <span className="admin-tree-name">{node.name}/</span>
          </button>
          {open && (
            <ul role="group">
              <TreeRows
                nodes={node.children}
                expanded={expanded}
                selected={selected}
                onToggle={onToggle}
                onSelect={onSelect}
                depth={depth + 1}
              />
            </ul>
          )}
        </li>
      );
    }
    return (
      <li key={node.path} role="none">
        <button
          type="button"
          role="treeitem"
          aria-current={node.path === selected}
          style={style}
          onClick={() => onSelect(node.path)}
        >
          <span className="admin-tree-spacer" />
          <span className="admin-tree-name">{node.name}</span>
          <span className="admin-tree-size">{formatBytes(node.size)}</span>
        </button>
      </li>
    );
  });
}
