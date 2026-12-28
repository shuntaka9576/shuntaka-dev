// Browser side of the outer page (shell). Receives rendered HTML from the server over
// a WebSocket, injects it into the same-origin iframe (/view), and also drives the
// article list sidebar and the pc / mobile toggle.
// Plain JS rather than TS so there is no build step (embedded in the binary).
(function () {
  var iframe = document.getElementById('view');
  var latest = null;
  var currentPath = null;

  function applyHtml() {
    if (latest === null) {
      return;
    }
    var doc = iframe.contentDocument;
    var el = doc && doc.getElementById('content');
    if (el) {
      doc.querySelector('.article-title').textContent = latest.title || '';
      el.innerHTML = latest.html;
      doc.dispatchEvent(new iframe.contentWindow.Event('preview-content-updated'));
      // Rebuild the table of contents (toc.js) from the new body
      var win = iframe.contentWindow;
      if (win && typeof win.__shuntakaPreviewRefresh === 'function') {
        win.__shuntakaPreviewRefresh();
      }
    }
  }
  // Re-apply the latest HTML after the iframe reloads
  iframe.addEventListener('load', applyHtml);

  var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  var ws = new WebSocket(proto + '//' + location.host + '/ws');

  ws.onmessage = function (ev) {
    var msg = JSON.parse(ev.data);
    if (msg.type === 'html') {
      latest = msg;
      applyHtml();
      if (msg.path && msg.path !== currentPath) {
        currentPath = msg.path;
        loadArticles();
      } else {
        renderList();
      }
    } else if (msg.type === 'articles') {
      // A .md file in the articles directory was added, removed or changed
      loadArticles();
    }
  };

  // Make a stopped server (Ctrl-C) visible in the tab title
  ws.onclose = function () {
    document.title = '(disconnected) ' + document.title;
  };

  // ---- Article list sidebar ----
  var listEl = document.getElementById('articles');
  var sortEl = document.getElementById('sort');
  var articles = [];

  function pad(n) {
    return n < 10 ? '0' + n : '' + n;
  }
  function fmtDate(ms) {
    var d = new Date(ms);
    return (
      d.getFullYear() +
      '/' +
      pad(d.getMonth() + 1) +
      '/' +
      pad(d.getDate()) +
      ' ' +
      pad(d.getHours()) +
      ':' +
      pad(d.getMinutes())
    );
  }

  function sortedArticles() {
    var mode = sortEl.value;
    // The server already returns descending filenames, matching the initial article.
    var list = articles.slice();
    if (mode === 'name') {
      list.reverse();
    } else if (mode === 'created') {
      list.sort(function (a, b) {
        return b.createdAt - a.createdAt;
      });
    } else if (mode === 'updated') {
      list.sort(function (a, b) {
        return b.updatedAt - a.updatedAt;
      });
    }
    return list;
  }

  function renderList() {
    listEl.textContent = '';
    sortedArticles().forEach(function (a) {
      var li = document.createElement('li');
      if (a.path === currentPath) {
        li.className = 'active';
      }
      var title = document.createElement('div');
      title.className = 'item-title';
      title.textContent = a.title;
      var dates = document.createElement('div');
      dates.className = 'item-dates';
      dates.textContent = '更新 ' + fmtDate(a.updatedAt) + ' / 作成 ' + fmtDate(a.createdAt);
      li.appendChild(title);
      li.appendChild(dates);
      li.addEventListener('click', function () {
        // Ask the server to switch the previewed file
        ws.send(JSON.stringify({ type: 'open', path: a.path }));
      });
      listEl.appendChild(li);
    });
  }

  function loadArticles() {
    fetch('/articles')
      .then(function (res) {
        return res.json();
      })
      .then(function (data) {
        articles = data.articles;
        if (data.current) {
          currentPath = data.current;
        }
        renderList();
      })
      .catch(function () {
        // Keep the current list when the server is down
      });
  }

  sortEl.addEventListener('change', renderList);
  // Commits change the dates, so also reload the list when the tab regains focus
  window.addEventListener('focus', loadArticles);
  loadArticles();

  // ---- pc / mobile toggle ----
  var STORAGE_KEY = 'shuntaka-preview-viewport';
  var buttons = document.querySelectorAll('[data-viewport-mode]');

  function setViewport(mode) {
    document.body.dataset.viewport = mode;
    try {
      localStorage.setItem(STORAGE_KEY, mode);
    } catch {
      // Keep the toggle working even when localStorage is unavailable (private mode etc.)
    }
    buttons.forEach(function (btn) {
      btn.classList.toggle('active', btn.dataset.viewportMode === mode);
    });
  }

  buttons.forEach(function (btn) {
    btn.addEventListener('click', function () {
      setViewport(btn.dataset.viewportMode);
    });
  });

  var saved = null;
  try {
    saved = localStorage.getItem(STORAGE_KEY);
  } catch {
    // Fall back to pc when it cannot be read
  }
  setViewport(saved === 'mobile' ? 'mobile' : 'pc');
})();
