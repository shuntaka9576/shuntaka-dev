// Table of contents (inside the iframe). A port of apps/web/src/components/TableOfContents.tsx
// that matches its behavior: heading collection, tree building, scroll tracking (like tocbot)
// and the mobile modal. Class names match production, so globals.css styles apply as is.
// When the body is replaced, the parent (client.js) calls window.__shuntakaPreviewRefresh()
(function () {
  // Tracking offset like tocbot. A heading becomes active once it crosses this line
  var HEADINGS_OFFSET = 100;

  var desktopEl = document.getElementById('toc-desktop');
  var mobileListEl = document.getElementById('toc-mobile-list');
  var dialogEl = document.getElementById('toc-mobile-dialog');
  var triggerEl = document.getElementById('toc-mobile-trigger');
  var bodyEl = document.getElementById('article-body');
  var sidebarEl = document.getElementById('sidebar');

  var headings = [];
  var activeId = null;

  // location.hash stays percent-encoded, so it must be decoded
  // before comparing it with Japanese heading IDs
  function decodeHashId(hash) {
    try {
      return decodeURIComponent(hash.replace(/^#/, ''));
    } catch {
      return hash.replace(/^#/, '');
    }
  }

  function collectHeadings() {
    headings = [];
    var content = document.querySelector('.article-content-wrapper');
    if (!content) {
      return;
    }
    var elements = content.querySelectorAll('h1, h2, h3');
    Array.prototype.forEach.call(elements, function (element, index) {
      // content_html from the old converter has no heading IDs, so assign fallback IDs
      if (!element.id) {
        element.id = 'heading-' + index;
      }
      // Exclude anchor elements inside headings (the heading-anchor # and comrak's empty anchor) from labels
      var text = Array.prototype.filter
        .call(element.childNodes, function (node) {
          return !(
            node instanceof Element &&
            (node.classList.contains('heading-anchor') || node.classList.contains('anchor'))
          );
        })
        .map(function (node) {
          return node.textContent || '';
        })
        .join('')
        .trim();
      headings.push({ id: element.id, text: text, level: Number(element.tagName.charAt(1)) });
    });
  }

  function buildTree() {
    var root = [];
    var stack = [{ level: 0, children: root }];
    headings.forEach(function (heading) {
      var node = { id: heading.id, text: heading.text, level: heading.level, children: [] };
      while (stack.length > 1 && heading.level <= stack[stack.length - 1].level) {
        stack.pop();
      }
      stack[stack.length - 1].children.push(node);
      stack.push({ level: heading.level, children: node.children });
    });
    return root;
  }

  function renderList(nodes) {
    var ol = document.createElement('ol');
    ol.className = 'toc-list';
    nodes.forEach(function (node) {
      var li = document.createElement('li');
      li.className = node.id === activeId ? 'toc-list-item is-active-li' : 'toc-list-item';
      var a = document.createElement('a');
      a.className = node.id === activeId ? 'toc-link is-active-link' : 'toc-link';
      a.href = '#' + node.id;
      a.textContent = node.text;
      li.appendChild(a);
      if (node.children.length > 0) {
        li.appendChild(renderList(node.children));
      }
      ol.appendChild(li);
    });
    return ol;
  }

  function renderToc() {
    desktopEl.textContent = '';
    mobileListEl.textContent = '';
    var tree = buildTree();
    if (tree.length > 0) {
      desktopEl.appendChild(renderList(tree));
      mobileListEl.appendChild(renderList(tree));
    }
    // Without headings, hide the sidebar and center the body (like hasToc in page.tsx)
    bodyEl.className = headings.length > 0 ? 'article-body' : 'article-body article-body-centered';
    sidebarEl.style.display = headings.length > 0 ? '' : 'none';
  }

  function setActive(id) {
    if (id === activeId) {
      return;
    }
    activeId = id;
    renderToc();
    // When the active item leaves the visible part of the TOC pane, scroll the pane to follow it
    // (set scrollTop directly because scrollIntoView can also scroll the page)
    var link = desktopEl.querySelector('.is-active-link');
    if (!link) {
      return;
    }
    var paneRect = desktopEl.getBoundingClientRect();
    var linkRect = link.getBoundingClientRect();
    if (linkRect.top < paneRect.top) {
      desktopEl.scrollTop += linkRect.top - paneRect.top;
    } else if (linkRect.bottom > paneRect.bottom) {
      desktopEl.scrollTop += linkRect.bottom - paneRect.bottom;
    }
  }

  // Track the active heading from the scroll position
  var rafId = 0;
  function update() {
    rafId = 0;
    if (headings.length === 0) {
      return;
    }
    // At the bottom of the page, prefer the heading the hash points to,
    // even if scrolling alone can never reach it
    var atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
    if (atBottom) {
      var hashId = decodeHashId(window.location.hash);
      if (
        hashId &&
        headings.some(function (h) {
          return h.id === hashId;
        })
      ) {
        setActive(hashId);
        return;
      }
    }
    var currentId = null;
    for (var i = 0; i < headings.length; i++) {
      var element = document.getElementById(headings[i].id);
      if (!element) {
        continue;
      }
      if (element.getBoundingClientRect().top <= HEADINGS_OFFSET) {
        currentId = headings[i].id;
      } else {
        break;
      }
    }
    setActive(currentId || headings[0].id);
  }
  function onScroll() {
    if (rafId) {
      return;
    }
    rafId = requestAnimationFrame(update);
  }
  document.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll);

  // Set the active item right after a click (waiting for scroll tracking flickers)
  function activateFromLink(target) {
    var link = target.closest('a');
    if (link) {
      setActive(decodeHashId(link.getAttribute('href') || ''));
    }
    return link;
  }
  desktopEl.addEventListener('click', function (ev) {
    activateFromLink(ev.target);
  });
  // Close the modal after jumping to a heading to show the body. A backdrop click also closes it
  dialogEl.addEventListener('click', function (ev) {
    var link = activateFromLink(ev.target);
    if (ev.target === dialogEl || link) {
      dialogEl.close();
    }
  });
  triggerEl.addEventListener('click', function () {
    dialogEl.showModal();
    // dialog auto-focuses the first link, and the focus ring of a block link
    // looks like an underline, so move focus to the whole list
    mobileListEl.focus();
  });

  function refresh() {
    collectHeadings();
    activeId = null;
    renderToc();
    update();
  }
  window.__shuntakaPreviewRefresh = refresh;
  refresh();
})();
