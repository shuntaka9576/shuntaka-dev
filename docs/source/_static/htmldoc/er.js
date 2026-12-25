// ER 図（HTML で直接書く）の描画。er.css と組で使う。
//
// 書き方
//   <div class="er" data-title="図の題">
//     <div class="er-canvas">
//       <div class="er-area" data-group="app" style="--tone: #2f855a">app スキーマ</div>
//       <article class="er-table" data-table="users" data-group="app" style="left: 40px; top: 80px">
//         <h2>users<small>著者</small></h2>
//         <ul>
//           <li class="pk"><b>user_id</b><i>uuid</i></li>
//           <li class="null" data-ref="users.user_id"><b>parent_id</b><i>uuid</i></li>
//         </ul>
//         <p>補足（表の幅は広げない）</p>
//       </article>
//       <aside class="er-memo" style="left: 40px; top: 600px">付箋</aside>
//     </div>
//   </div>
//
// - li の class は pk（主キー）、uk（一意）、null（NULL 可）、show（畳んでも見せる列）
// - li の data-ref="表.列" が参照（論理的な外部キー）。線の端は、参照する側が「0 件以上」、される側が
//   「1 件」（参照する列が null なら「0〜1 件」）。data-card="1:1" なら参照する側も「0〜1 件」
// - .er-table に data-fold を付けると、キーと show 以外の列を畳む。class="is-muted" は使わない見込みの表
// - .er-area は同じ data-group の表を囲む枠で、位置と大きさは表から決める。--tone は表の見出しの色にもなる
// - 表の位置は style の left / top（px）。見出しをドラッグで動かせるが、保存はしない
(() => {
  const SVG = 'http://www.w3.org/2000/svg';
  const root = document.querySelector('.er');
  const canvas = root?.querySelector('.er-canvas');
  if (!canvas) return;
  const embedded = window.self !== window.top;

  const make = (name, attrs = {}) => {
    const node = document.createElementNS(SVG, name);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    return node;
  };
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const box = (node) => ({
    x: node.offsetLeft,
    y: node.offsetTop,
    w: node.offsetWidth,
    h: node.offsetHeight,
  });

  // 面と線の層
  const viewport = document.createElement('div');
  viewport.className = 'er-viewport';
  viewport.tabIndex = 0;
  canvas.replaceWith(viewport);
  viewport.append(canvas);
  const svg = make('svg');
  svg.classList.add('er-lines');
  canvas.append(svg);

  const tables = [...canvas.querySelectorAll('.er-table')];
  const areas = [...canvas.querySelectorAll('.er-area')];
  const memos = [...canvas.querySelectorAll('.er-memo')];
  const byName = new Map(tables.map((table) => [table.dataset.table, table]));
  const nameOf = (row) => row.dataset.col ?? row.querySelector('b')?.textContent.trim() ?? '';
  const rowOf = (ref) => {
    const dot = ref.lastIndexOf('.');
    const table = byName.get(ref.slice(0, dot));
    const column = ref.slice(dot + 1);
    return table && [...table.querySelectorAll('li')].find((row) => nameOf(row) === column);
  };

  for (const area of areas) {
    const tone = area.style.getPropertyValue('--tone');
    if (!tone) continue;
    for (const table of tables) {
      if (table.dataset.group === area.dataset.group) table.style.setProperty('--tone', tone);
    }
  }

  // 畳む表
  const KEYS = '.pk, .uk, [data-ref], .show';
  for (const table of tables) {
    if (!table.hasAttribute('data-fold')) continue;
    const hidden = [...table.querySelectorAll('li')].filter((row) => !row.matches(KEYS)).length;
    if (!hidden) continue;
    table.classList.add('is-folded');
    const more = document.createElement('li');
    more.className = 'er-more';
    const label = () => {
      more.textContent = table.classList.contains('is-folded') ? `ほか ${hidden} 列を表示` : '畳む';
    };
    label();
    more.addEventListener('click', () => {
      table.classList.toggle('is-folded');
      label();
    });
    table.querySelector('ul').append(more);
  }

  // 参照
  const relations = [];
  for (const table of tables) {
    for (const row of table.querySelectorAll('li[data-ref]')) {
      const target = rowOf(row.dataset.ref);
      if (!target) {
        row.classList.add('is-broken');
        console.warn(
          `er: ${table.dataset.table}.${nameOf(row)} の参照先 ${row.dataset.ref} が無い`,
        );
        continue;
      }
      const group = make('g');
      group.classList.add('er-rel');
      svg.append(group);
      relations.push({
        from: row,
        to: target,
        a: table,
        b: target.closest('.er-table'),
        group,
        one: row.dataset.card === '1:1',
        optional: row.classList.contains('null'),
      });
    }
  }

  // 線の端の記号。x, y は表の縁、d は表から離れる向き（右なら 1）
  const bar = (x, y) => `M${x} ${y - 7}V${y + 7}`;
  const ends = {
    one: (x, y, d) => ({ path: bar(x + 8 * d, y) + bar(x + 13 * d, y), circles: [] }),
    zeroOne: (x, y, d) => ({ path: bar(x + 8 * d, y), circles: [x + 17 * d] }),
    many: (x, y, d) => ({
      path: `M${x} ${y - 7}L${x + 14 * d} ${y}L${x} ${y + 7}`,
      circles: [x + 20 * d],
    }),
  };

  const anchorY = (row, table) =>
    row.offsetParent
      ? table.offsetTop + row.offsetTop + row.offsetHeight / 2
      : table.offsetTop + table.firstElementChild.offsetHeight / 2;

  const drawRelation = (relation) => {
    const a = box(relation.a);
    const b = box(relation.b);
    const y1 = anchorY(relation.from, relation.a);
    const y2 = anchorY(relation.to, relation.b);
    let x1;
    let x2;
    let d1;
    let d2;
    let path;
    if (a.x < b.x + b.w + 48 && b.x < a.x + a.w + 48) {
      // 縦に並ぶ表（同じ表も含む）は、右の縁どうしを外側で結ぶ
      x1 = a.x + a.w;
      x2 = b.x + b.w;
      d1 = 1;
      d2 = 1;
      const cx = Math.max(x1, x2) + 56;
      path = `M${x1} ${y1}C${cx} ${y1} ${cx} ${y2} ${x2} ${y2}`;
    } else {
      const toRight = a.x + a.w < b.x;
      x1 = toRight ? a.x + a.w : a.x;
      x2 = toRight ? b.x : b.x + b.w;
      d1 = toRight ? 1 : -1;
      d2 = -d1;
      const k = Math.max(48, Math.abs(x2 - x1) / 2);
      path = `M${x1} ${y1}C${x1 + k * d1} ${y1} ${x2 + k * d2} ${y2} ${x2} ${y2}`;
    }
    const start = (relation.one ? ends.zeroOne : ends.many)(x1, y1, d1);
    const end = (relation.optional ? ends.zeroOne : ends.one)(x2, y2, d2);
    relation.group.replaceChildren(
      make('path', { d: path }),
      make('path', { d: start.path + end.path }),
      ...start.circles.map((cx) => make('circle', { cx, cy: y1, r: 4 })),
      ...end.circles.map((cx) => make('circle', { cx, cy: y2, r: 4 })),
    );
  };

  const fitAreas = () => {
    for (const area of areas) {
      const members = tables.filter((table) => table.dataset.group === area.dataset.group).map(box);
      if (!members.length) continue;
      const left = Math.min(...members.map((m) => m.x)) - 28;
      const top = Math.min(...members.map((m) => m.y)) - 56;
      const right = Math.max(...members.map((m) => m.x + m.w)) + 84;
      const bottom = Math.max(...members.map((m) => m.y + m.h)) + 28;
      Object.assign(area.style, {
        left: `${left}px`,
        top: `${top}px`,
        width: `${right - left}px`,
        height: `${bottom - top}px`,
      });
    }
  };

  const layout = () => {
    fitAreas();
    for (const relation of relations) drawRelation(relation);
  };

  // 拡大縮小と移動
  let scale = 1;
  let tx = 0;
  let ty = 0;
  let touched = false;
  const zoomLabel = document.createElement('span');
  zoomLabel.className = 'er-zoom';
  const apply = () => {
    canvas.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    viewport.style.backgroundPosition = `${tx}px ${ty}px`;
    viewport.style.backgroundSize = `${20 * scale}px ${20 * scale}px`;
    zoomLabel.textContent = `${Math.round(scale * 100)}%`;
  };
  const zoomAt = (factor, cx = viewport.clientWidth / 2, cy = viewport.clientHeight / 2) => {
    const next = clamp(scale * factor, 0.15, 3);
    tx = cx - ((cx - tx) * next) / scale;
    ty = cy - ((cy - ty) * next) / scale;
    scale = next;
    touched = true;
    apply();
  };
  const bounds = () => {
    const boxes = [...tables, ...areas, ...memos].map(box);
    const left = Math.min(...boxes.map((b) => b.x));
    const top = Math.min(...boxes.map((b) => b.y));
    const right = Math.max(...boxes.map((b) => b.x + b.w));
    const bottom = Math.max(...boxes.map((b) => b.y + b.h));
    return { x: left, y: top, w: right - left, h: bottom - top };
  };
  const fit = () => {
    const b = bounds();
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    scale = clamp(Math.min((width - 48) / b.w, (height - 48) / b.h), 0.15, 1);
    tx = (width - b.w * scale) / 2 - b.x * scale;
    ty = (height - b.h * scale) / 2 - b.y * scale;
    apply();
  };

  // 関連の強調。表か列に重ねると、その参照と相手の表を残して薄くする。クリックで固定する
  let pinned = null;
  const select = document.createElement('select');
  const clear = () => {
    root.classList.remove('is-focus');
    for (const node of root.querySelectorAll('.is-on, .is-related')) {
      node.classList.remove('is-on', 'is-related');
    }
  };
  const highlight = (list, table) => {
    clear();
    root.classList.add('is-focus');
    table.classList.add('is-on');
    for (const relation of list) {
      relation.group.classList.add('is-on');
      relation.a.classList.add('is-related');
      relation.b.classList.add('is-related');
      relation.from.classList.add('is-on');
      relation.to.classList.add('is-on');
      svg.append(relation.group);
    }
  };
  const showTable = (table) =>
    highlight(
      relations.filter((r) => r.a === table || r.b === table),
      table,
    );
  const showRow = (row) => {
    const list = relations.filter((r) => r.from === row || r.to === row);
    if (list.length) highlight(list, row.closest('.er-table'));
    return list.length > 0;
  };
  const restore = () => (pinned ? showTable(pinned) : clear());
  const pin = (table) => {
    pinned = table;
    restore();
    select.value = table ? table.dataset.table : '';
  };
  const focusOn = (table) => {
    scale = Math.max(scale, 0.9);
    const b = box(table);
    tx = viewport.clientWidth / 2 - (b.x + b.w / 2) * scale;
    ty = viewport.clientHeight / 2 - (b.y + b.h / 2) * scale;
    touched = true;
    apply();
    pin(table);
  };

  let drag = null;
  const pointers = new Map();
  viewport.addEventListener('pointerover', (event) => {
    if (drag) return;
    const row = event.target.closest('.er-table li');
    if (row && showRow(row)) return;
    const table = event.target.closest('.er-table');
    if (table) showTable(table);
    else restore();
  });
  viewport.addEventListener('pointerleave', () => {
    if (!drag) restore();
  });
  viewport.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target.closest('.er-more')) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    viewport.setPointerCapture(event.pointerId);
    if (pointers.size === 2) {
      const [p, q] = [...pointers.values()];
      drag = { kind: 'pinch', distance: Math.hypot(p.x - q.x, p.y - q.y) };
      return;
    }
    const head = event.target.closest('.er-table > h2');
    drag = head
      ? {
          kind: 'table',
          table: head.parentElement,
          x: event.clientX,
          y: event.clientY,
          left: head.parentElement.offsetLeft,
          top: head.parentElement.offsetTop,
          moved: false,
        }
      : {
          kind: 'pan',
          target: event.target,
          x: event.clientX,
          y: event.clientY,
          tx,
          ty,
          moved: false,
        };
    viewport.classList.toggle('is-panning', !head);
  });
  viewport.addEventListener('pointermove', (event) => {
    if (!drag || !pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (drag.kind === 'pinch') {
      if (pointers.size < 2) return;
      const [p, q] = [...pointers.values()];
      const distance = Math.hypot(p.x - q.x, p.y - q.y);
      const rect = viewport.getBoundingClientRect();
      zoomAt(distance / drag.distance, (p.x + q.x) / 2 - rect.left, (p.y + q.y) / 2 - rect.top);
      drag.distance = distance;
      return;
    }
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    if (!drag.moved) return;
    touched = true;
    if (drag.kind === 'table') {
      drag.table.style.left = `${Math.round(drag.left + dx / scale)}px`;
      drag.table.style.top = `${Math.round(drag.top + dy / scale)}px`;
      layout();
    } else {
      tx = drag.tx + dx;
      ty = drag.ty + dy;
      apply();
    }
  });
  const release = (event) => {
    pointers.delete(event.pointerId);
    if (!drag) return;
    if (drag.kind !== 'pinch' && !drag.moved) {
      // クリック: 表なら関連を固定（もう一度で解除）、背景なら解除
      const table = drag.kind === 'table' ? drag.table : drag.target.closest('.er-table');
      pin(table && table !== pinned ? table : null);
    }
    if (pointers.size === 0) {
      drag = null;
      viewport.classList.remove('is-panning');
    }
  };
  viewport.addEventListener('pointerup', release);
  viewport.addEventListener('pointercancel', release);
  viewport.addEventListener(
    'wheel',
    (event) => {
      if (event.ctrlKey || event.metaKey) {
        // ピンチは ctrlKey 付きのホイールとして届く
        event.preventDefault();
        const rect = viewport.getBoundingClientRect();
        const delta = clamp(event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY, -60, 60);
        zoomAt(Math.exp(-delta * 0.01), event.clientX - rect.left, event.clientY - rect.top);
      } else if (!embedded) {
        // 単独で開いたときだけ、ホイールで動かす。埋め込みでは親のページのスクロールに任せる
        event.preventDefault();
        tx -= event.deltaX;
        ty -= event.deltaY;
        touched = true;
        apply();
      }
    },
    { passive: false },
  );
  document.addEventListener('keydown', (event) => {
    if (event.target.closest?.('input, select, textarea')) return;
    if (event.key === '+' || event.key === '=') zoomAt(1.2);
    else if (event.key === '-') zoomAt(1 / 1.2);
    else if (event.key === '0') fit();
    else if (event.key === 'Escape') pin(null);
  });

  // 上の道具
  const toolbar = document.createElement('div');
  toolbar.className = 'er-bar';
  const title = document.createElement('strong');
  title.className = 'er-title';
  title.textContent = root.dataset.title ?? document.title;
  const tools = document.createElement('div');
  tools.className = 'er-tools';
  const button = (text, label, action) => {
    const node = document.createElement('button');
    node.type = 'button';
    node.textContent = text;
    node.title = label;
    node.setAttribute('aria-label', label);
    node.addEventListener('click', action);
    return node;
  };
  select.setAttribute('aria-label', '表へ移動');
  select.append(new Option('表へ移動…', ''));
  for (const table of [...tables].sort((p, q) => p.dataset.table.localeCompare(q.dataset.table))) {
    select.append(new Option(table.dataset.table, table.dataset.table));
  }
  select.addEventListener('change', () => {
    const table = byName.get(select.value);
    if (table) focusOn(table);
    else pin(null);
  });
  const keys = document.createElement('label');
  const keysBox = document.createElement('input');
  keysBox.type = 'checkbox';
  keysBox.addEventListener('change', () => root.classList.toggle('is-keys', keysBox.checked));
  keys.append(keysBox, 'キーだけ');
  tools.append(
    select,
    keys,
    button('−', '縮小（-）', () => zoomAt(1 / 1.2)),
    zoomLabel,
    button('＋', '拡大（+）', () => zoomAt(1.2)),
    button('全体', '全体を表示（0）', () => fit()),
  );

  const legend = document.createElement('div');
  legend.className = 'er-legend';
  const glyph = (end) => {
    const node = make('svg', { width: 34, height: 16, viewBox: '0 -8 34 16' });
    node.classList.add('er-glyph');
    const mark = end(0, 0, 1);
    node.append(
      make('path', { d: `M0 0H34${mark.path}` }),
      ...mark.circles.map((cx) => make('circle', { cx, cy: 0, r: 4 })),
    );
    return node;
  };
  const item = (...parts) => {
    const node = document.createElement('span');
    node.append(...parts);
    return node;
  };
  const badge = (kind, text) => {
    const node = document.createElement('span');
    node.className = `er-badge ${kind}`;
    node.textContent = text;
    return node;
  };
  legend.append(
    item(badge('pk', 'PK'), '主キー'),
    item(badge('uk', 'UQ'), '一意'),
    item(badge('fk', 'FK'), '参照'),
    item('列名の ? は NULL 可'),
    item(glyph(ends.one), '1 件'),
    item(glyph(ends.zeroOne), '0〜1 件'),
    item(glyph(ends.many), '0 件以上'),
    item(
      embedded
        ? 'ドラッグで移動、Ctrl / ⌘ + ホイールかピンチで拡大縮小、表をクリックで関連を固定'
        : 'ドラッグかホイールで移動、Ctrl / ⌘ + ホイールかピンチで拡大縮小、表をクリックで関連を固定',
    ),
  );
  toolbar.append(title, tools, legend);
  root.prepend(toolbar);

  // 表の大きさが変わったら（畳む・キーだけ・フォントの読み込み）線を引き直す
  const observer = new ResizeObserver(() => {
    layout();
    if (!touched) fit();
  });
  for (const table of tables) observer.observe(table);
  observer.observe(viewport);
  layout();
  fit();
})();
