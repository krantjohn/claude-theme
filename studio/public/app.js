/* Claude Theme 桌面应用界面逻辑 */
(function () {
  'use strict';
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var desktop = window.claudeTheme || null;

  var state = { status: null, config: null, list: [], type: 'all', search: '', busy: false, tab: 'wallpaper' };

  function toast(msg, kind) {
    var el = $('#toast');
    el.textContent = msg;
    el.className = 'toast show' + (kind ? ' ' + kind : '');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.className = 'toast' + (kind ? ' ' + kind : ''); }, 3400);
  }

  function api(path, opts) {
    opts = opts || {};
    var init = { method: opts.method || 'GET', headers: { 'Content-Type': 'application/json' }, cache: 'no-store' };
    if (opts.body) init.body = JSON.stringify(opts.body);
    return fetch(path, init).then(function (r) {
      return r.json().catch(function () { return { ok: false, error: 'HTTP ' + r.status }; });
    }).then(function (data) {
      if (data && data.ok === false && data.error) throw new Error(data.error);
      return data;
    });
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // ---------------- 应用内确认对话框（代替浏览器 confirm） ----------------
  var modalResolve = null;
  function ask(title, body, okText, danger) {
    $('#modal-title').textContent = title;
    $('#modal-body').innerHTML = body;
    var ok = $('#modal-ok');
    ok.textContent = okText || '确定';
    ok.className = 'btn ' + (danger ? 'danger-solid' : 'primary');
    $('#modal').classList.remove('hidden');
    return new Promise(function (resolve) { modalResolve = resolve; });
  }
  function closeModal(v) {
    $('#modal').classList.add('hidden');
    if (modalResolve) { var r = modalResolve; modalResolve = null; r(v); }
  }
  $('#modal-ok').addEventListener('click', function () { closeModal(true); });
  $('#modal-cancel').addEventListener('click', function () { closeModal(false); });
  $('#modal').addEventListener('click', function (e) { if (e.target === this) closeModal(false); });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !$('#modal').classList.contains('hidden')) closeModal(false);
  });

  // ---------------- 窗口控制（仅在桌面应用内有效） ----------------
  if (desktop) {
    document.body.classList.add('is-desktop');
    $$('#titlebar-btns .win-btn').forEach(function (b) {
      b.addEventListener('click', function () {
        if (b.dataset.win === 'min') desktop.minimize();
        else if (b.dataset.win === 'max') desktop.toggleMaximize();
        else desktop.close();
      });
    });
    desktop.onWindowState(function (st) { document.body.classList.toggle('is-max', !!st.maximized); });
  } else {
    // 浏览器中打开时隐藏窗口按钮
    $('#titlebar-btns').style.display = 'none';
  }

  // ---------------- 标签页 ----------------
  // 记住每个页面离开时的滚动位置，切回时恢复（共用一个滚动容器，切页会重置滚动）
  var scrollMemory = {};
  function showTab(name) {
    var mainEl = document.querySelector('.main');
    if (state.tab) scrollMemory[state.tab] = mainEl.scrollTop;
    state.tab = name;
    $$('.nav-item').forEach(function (b) { b.classList.toggle('active', b.dataset.tab === name); });
    $$('.panel').forEach(function (p) { p.classList.toggle('active', p.id === 'tab-' + name); });
    if (scrollMemory[name] != null) mainEl.scrollTop = scrollMemory[name];
  }
  $$('.nav-item').forEach(function (btn) {
    btn.addEventListener('click', function () { showTab(btn.dataset.tab); });
  });
  $('#btn-goto-appearance').addEventListener('click', function () { showTab('appearance'); });

  // ---------------- 状态 ----------------
  function themeInstalled() {
    var st = state.status || {};
    return !!(st.mainPatched && st.preloadPatched && st.cspPatched);
  }
  function zhEnabled() {
    var st = state.status || {};
    var wl = st.gatedWhitelistPatched !== false;
    return !!(st.i18nPresent && st.appI18nPresent && wl && (!st.accountSettingsFiles || st.accountLocale === 'zh-CN'));
  }

  function loadStatus() {
    return api('/api/status').then(function (st) {
      state.status = st;
      state.config = st.config || {};
      renderClaudeCard(st);
      renderStatusGrid(st);
      renderZhBadge(st);
      syncOptionsFromConfig(state.config);
    }).catch(function (e) {
      $('#cc-version').textContent = '状态获取失败';
      toast('状态获取失败: ' + e.message, 'err');
    });
  }

  function renderClaudeCard(st) {
    if (!st.found) {
      $('#cc-dot').className = 'dot warn';
      $('#cc-version').textContent = '未检测到';
      $('#cc-theme').textContent = '—';
      $('#cc-i18n').textContent = '—';
      return;
    }
    var running = !!st.running;
    $('#cc-dot').className = 'dot ' + (running ? 'ok' : 'idle');
    $('#cc-version').textContent = running ? '运行中' : '未运行';
    var th = $('#cc-theme');
    th.textContent = themeInstalled() ? '已应用' : '未应用';
    th.className = themeInstalled() ? 'ok' : 'warn';
    var zh = $('#cc-i18n');
    zh.textContent = zhEnabled() ? '已开启' : '未开启';
    zh.className = zhEnabled() ? 'ok' : 'warn';
  }

  function renderZhBadge(st) {
    var badge = $('#zh-state-badge');
    var hint = $('#zh-state-hint');
    if (!badge || !hint) return;
    st = st || state.status || {};
    var on = !!$('#opt-chineseLocalization').checked;
    if (zhEnabled()) {
      badge.textContent = '已生效';
      badge.className = 'badge-inline ok';
      hint.textContent = '界面已切换为简体中文；若与开关不一致，点「应用到 Claude 桌面端」同步';
    } else if (on) {
      badge.textContent = '待注入';
      badge.className = 'badge-inline warn';
      hint.textContent = '已开启但尚未注入：点下方「应用到 Claude 桌面端」，会和壁纸一起打上并自动重启 Claude';
    } else {
      badge.textContent = '未开启';
      badge.className = 'badge-inline';
      hint.textContent = '开启后点击「应用到 Claude 桌面端」，会和壁纸一起注入并自动重启 Claude';
    }
  }

  function renderStatusGrid(st) {
    var grid = $('#status-grid');
    if (!st.found) {
      grid.innerHTML = '<div class="stat"><div class="stat-label">Claude Desktop</div><div class="stat-value bad">未找到安装目录</div></div>';
      return;
    }
    var fuseOk = st.fuse && st.fuse.value === '0';
    var items = [
      ['安装版本', st.version, ''],
      ['主题补丁', themeInstalled() ? '已应用' : '未应用', themeInstalled() ? 'ok' : 'warn'],
      ['Electron Fuse（完整性校验）', st.fuse && st.fuse.found ? (fuseOk ? '已关闭' : '未关闭') : '未找到', fuseOk ? 'ok' : 'warn'],
      ['中文语言包 · 界面', st.i18nPresent ? '已注入' : '未注入', st.i18nPresent ? 'ok' : 'warn'],
      ['中文语言包 · 菜单与对话框', st.appI18nPresent ? '已注入' : '未注入', st.appI18nPresent ? 'ok' : 'warn'],
      ['界面语言', st.accountLocale || '未检测到', st.accountLocale === 'zh-CN' ? 'ok' : (st.accountLocale ? 'warn' : '')],
      ['Claude 进程', st.running ? '正在运行' : '未运行', st.running ? 'warn' : 'ok'],
      ['安装前快照', st.preThemeExists ? '已备份' : '无', st.preThemeExists ? 'ok' : ''],
      ['官方原版备份', st.pristineExists ? '已备份' : '无', st.pristineExists ? 'ok' : '']
    ];
    grid.innerHTML = items.map(function (it) {
      return '<div class="stat"><div class="stat-label">' + esc(it[0]) + '</div><div class="stat-value ' + it[2] + '">' + esc(it[1]) + '</div></div>';
    }).join('');
  }

  // ---------------- 外观设置与实时预览 ----------------
  function cfgWall() { return (state.config && state.config.wallpaper) || {}; }

  function syncOptionsFromConfig(cfg) {
    if (!cfg) return;
    $('#opt-liquidGlass').checked = cfg.liquidGlass !== false;
    $('#opt-transparentSidebar').checked = cfg.transparentSidebar !== false;
    $('#opt-transparentHeader').checked = cfg.transparentHeader !== false;
    $('#opt-chineseLocalization').checked = !!cfg.chineseLocalization;
    renderZhBadge();
    var mask = cfgWall().darkMaskOpacity != null ? cfgWall().darkMaskOpacity : 35;
    $('#opt-mask').value = mask;
    $('#opt-mask-val').textContent = mask + '%';
    var pos = cfgWall().position || '50% 50%';
    $('#opt-pos').value = pos;
    $$('.pos-btn').forEach(function (b) { b.classList.toggle('active', b.dataset.pos === pos); });
    renderAvatar();
    renderPreview();
    renderCurrentBar();
  }

  function renderCurrentBar() {
    var w = cfgWall();
    var title = $('#current-title');
    if (!w.file || (state.config && state.config.isOriginal)) { title.textContent = '未设置'; $('#current-thumb').style.backgroundImage = ''; return; }
    title.textContent = w.title || w.file;
    var url = (state.status && state.status.wallpaperPreviewUrl) || '';
    $('#current-thumb').style.backgroundImage = url ? 'url("' + url + '")' : '';
  }

  function renderPreview() {
    var w = cfgWall();
    var bg = $('#preview-bg'), mask = $('#preview-mask');
    var url = (state.status && state.status.wallpaperPreviewUrl) || '';
    if (url && !(state.config && state.config.isOriginal)) {
      bg.style.background = 'url("' + url + '") center / cover no-repeat';
      bg.style.backgroundPosition = w.position || '50% 50%';
    } else {
      bg.style.background = 'linear-gradient(135deg, #2b2440, #1a2a3a)';
    }
    var maskPct = (w.darkMaskOpacity != null ? w.darkMaskOpacity : 35) / 100;
    mask.style.background = 'rgba(8, 9, 14, ' + maskPct + ')';
    $('#preview-side').style.background = $('#opt-transparentSidebar').checked ? 'rgba(21, 22, 27, .55)' : 'rgba(21, 22, 27, .96)';
    $('#preview-top').style.background = $('#opt-transparentHeader').checked ? 'rgba(21, 22, 27, .18)' : 'rgba(21, 22, 27, .96)';
    var glass = $('#opt-liquidGlass').checked;
    $('#preview-input').classList.toggle('glass', glass);
  }

  function saveOptions(patch, quiet) {
    return api('/api/options', { method: 'POST', body: patch }).then(function (r) {
      state.config = r.config;
      syncOptionsFromConfig(state.config);
      if (!quiet) toast('设置已保存，Claude 窗口会自动更新', 'ok');
    });
  }

  var maskTimer = null;
  $('#opt-mask').addEventListener('input', function (e) {
    var v = parseInt(e.target.value, 10);
    $('#opt-mask-val').textContent = v + '%';
    $('#preview-mask').style.background = 'rgba(8, 9, 14, ' + (v / 100) + ')';
    clearTimeout(maskTimer);
    maskTimer = setTimeout(function () { saveOptions({ wallpaper: { darkMaskOpacity: v } }, true); }, 160);
  });
  ['opt-liquidGlass', 'opt-transparentSidebar', 'opt-transparentHeader'].forEach(function (id) {
    $('#' + id).addEventListener('change', function (e) {
      var patch = {};
      patch[id === 'opt-liquidGlass' ? 'liquidGlass' : id === 'opt-transparentSidebar' ? 'transparentSidebar' : 'transparentHeader'] = e.target.checked;
      renderPreview();
      saveOptions(patch, true);
    });
  });
  function applyPos(pos) {
    $$('.pos-btn').forEach(function (b) { b.classList.toggle('active', b.dataset.pos === pos); });
    $('#opt-pos').value = pos;
    renderPreview();
    saveOptions({ wallpaper: { position: pos } }, true);
  }
  $$('.pos-btn').forEach(function (b) { b.addEventListener('click', function () { applyPos(b.dataset.pos); }); });
  $('#btn-pos-apply').addEventListener('click', function () { applyPos($('#opt-pos').value.trim() || '50% 50%'); });

  // ---------------- 自定义账户头像 ----------------
  function renderAvatar() {
    var name = (state.config && state.config.customAvatar) || '';
    var prev = $('#avatar-preview');
    var clear = $('#btn-avatar-clear');
    if (name) {
      // 壁纸目录里的文件通过预览接口按文件名取
      prev.src = '/api/preview?p=' + encodeURIComponent(name);
      prev.hidden = false;
      clear.hidden = false;
    } else {
      prev.hidden = true;
      prev.removeAttribute('src');
      clear.hidden = true;
    }
  }
  $('#btn-avatar-pick').addEventListener('click', function () {
    var btn = this;
    btn.disabled = true;
    var picked = desktop ? desktop.pickLocalWallpaper() : api('/api/pick-file', { method: 'POST', body: {} });
    Promise.resolve(picked).then(function (r) {
      var p = desktop ? r : (r && r.path);
      if (!p) return;
      return api('/api/custom-avatar', { method: 'POST', body: { path: p } }).then(function (res) {
        state.config = res.config;
        renderAvatar();
        toast('头像已保存，重启 Claude 后生效（应用补丁时自动重启）', 'ok');
      });
    }).catch(function (err) {
      toast('设置头像失败: ' + err.message, 'err');
    }).then(function () { btn.disabled = false; });
  });
  $('#btn-avatar-clear').addEventListener('click', function () {
    api('/api/custom-avatar', { method: 'POST', body: {} }).then(function (res) {
      state.config = res.config;
      renderAvatar();
      toast('已恢复默认头像，重启 Claude 后生效', 'ok');
    }).catch(function (err) { toast('恢复默认失败: ' + err.message, 'err'); });
  });

  // ---------------- 安装主题补丁 / 恢复原版外观 ----------------
  // 一键应用：整个流程在 Claude Theme 应用自己的进程里完成（退出 Claude → 等待文件释放 →
  // 应用主题 → 开启汉化 → 重新启动 Claude），所以点一下即可，不需要外部脚本。
  function showProgress(title, body) {
    $('#modal-title').textContent = title;
    $('#modal-body').innerHTML = '<div class="progress-line"><span class="spin"></span><span>' + body + '</span></div>';
    $('#modal-ok').classList.add('hidden');
    $('#modal-cancel').classList.add('hidden');
    $('#modal').classList.remove('hidden');
  }
  function hideProgress() {
    $('#modal').classList.add('hidden');
    $('#modal-ok').classList.remove('hidden');
    $('#modal-cancel').classList.remove('hidden');
  }
  $('#btn-apply-theme').addEventListener('click', function () {
    var btn = this;
    if (btn.disabled) return;
    btn.disabled = true; btn.textContent = '应用中…';
    var zhOn = $('#opt-chineseLocalization').checked;
    var st = state.status || {};
    var needConfirm = !!st.running;
    var extra = zhOn ? '，并注入中文汉化' : '（汉化开关已关，若之前有汉化会一并恢复英文）';
    var go = needConfirm
      ? ask('将关闭并重新启动 Claude', '应用会关闭 Claude，注入壁纸' + extra + '，完成后自动重新打开。<br>如果 Claude 里有正在进行的对话，它会随之中断。<br><br>现在开始吗？', '开始应用')
      : Promise.resolve(true);
    go.then(function (yes) {
      if (!yes) return;
      return saveOptions({ chineseLocalization: zhOn }, true).then(function () {
        showProgress('正在应用主题' + (zhOn ? '与中文汉化' : ''), '请稍候，Claude 会被关闭并在完成后自动重新打开…');
        return api('/api/apply-all', { method: 'POST', body: { zh: zhOn } }).then(function (r) {
          hideProgress();
          return loadStatus().then(function () {
            toast(r.relaunched ? '已应用并重新启动 Claude' + (zhOn ? '，中文已生效' : '') : '已应用，请启动 Claude 查看效果', 'ok');
          });
        });
      });
    }).catch(function (err) {
      hideProgress();
      toast('应用失败: ' + err.message, 'err');
    }).then(function () {
      btn.disabled = false; btn.textContent = '应用到 Claude 桌面端';
      loadStatus();
    });
  });
  $('#btn-reset-wallpaper').addEventListener('click', function () {
    api('/api/reset', { method: 'POST', body: {} }).then(function (r) {
      state.config = r.config;
      syncOptionsFromConfig(state.config);
      toast('已恢复原版外观（实时生效）', 'ok');
      loadStatus();
    }).catch(function (err) { toast(err.message, 'err'); });
  });

  // ---------------- 壁纸列表 ----------------
  // 分类：把创意工坊的英文标签映射成几个中文大类
  var CAT_MAP = {
    anime: ['anime', 'cartoon', 'pixel art', 'retro'],
    game: ['game', 'cyberpunk'],
    girls: ['girls', 'vtuber', 'girl'],
    scene: ['scenery', 'landscape', 'nature', 'relaxing', 'city', 'space'],
    abstract: ['abstract', 'art', 'music', 'fantasy', 'animal', 'loop', 'cg', 'movie', 'tv']
  };
  function catOf(w) {
    var tags = (w.tags || []).map(function (t) { return String(t).toLowerCase(); });
    for (var key in CAT_MAP) {
      for (var t of tags) if (CAT_MAP[key].indexOf(t) >= 0) return key;
    }
    return 'other';
  }

  var state2 = { cat: 'all', sort: 'newest' };

  function filteredList() {
    var list = (state.list || []).slice();
    if (state2.cat !== 'all') list = list.filter(function (w) { return catOf(w) === state2.cat; });
    var by = state2.sort;
    list.sort(function (a, b) {
      if (by === 'oldest') return (a.createdAt || 0) - (b.createdAt || 0);
      if (by === 'largest') return (b.sizeBytes || 0) - (a.sizeBytes || 0);
      if (by === 'smallest') return (a.sizeBytes || 0) - (b.sizeBytes || 0);
      if (by === 'name') return String(a.title || '').localeCompare(String(b.title || ''), 'zh');
      return (b.createdAt || 0) - (a.createdAt || 0);
    });
    return list;
  }

  function loadWallpapers() {
    $('#we-count').textContent = '扫描中…';
    var q = '/api/we?type=' + encodeURIComponent(state.type) + '&search=' + encodeURIComponent(state.search);
    return api(q).then(function (r) {
      state.list = r.list || [];
      renderCategoryTags();
      renderWallpapers();
    }).catch(function (err) {
      $('#we-count').textContent = '扫描失败';
      toast('扫描壁纸失败: ' + err.message, 'err');
    });
  }

  function renderCategoryTags() {
    var counts = {};
    for (var w of (state.list || [])) {
      var c = catOf(w);
      counts[c] = (counts[c] || 0) + 1;
    }
    var labels = { anime: '动漫', game: '游戏', girls: '人物', scene: '风景 / 场景', abstract: '抽象 / 艺术', other: '其他' };
    $$('#cat-row .cat-btn').forEach(function (b) {
      var c = b.dataset.cat;
      var n = c === 'all' ? (state.list || []).length : (counts[c] || 0);
      if (c === 'all') b.textContent = '全部 ' + n;
      else b.textContent = (labels[c] || c) + ' ' + n;
      b.classList.toggle('hidden', c !== 'all' && !n);
    });
  }

  function renderWallpapers() {
    var grid = $('#we-grid');
    var list = filteredList();
    // 列表内容不变时保持滚动位置（分类 / 排序切换时不跳动）
    var mainEl = document.querySelector('.main');
    var prevScroll = mainEl.scrollTop;
    $('#we-count').textContent = '共 ' + list.length + ' 张';
    $('#we-empty').classList.toggle('hidden', list.length > 0);
    var cur = cfgWall().weId;
    grid.innerHTML = list.map(function (w) {
      var kind = w.category || (w.mediaType === 'video' ? 'video' : 'image');
      var isVideo = kind === 'video';
      var badge = { video: '视频', scene: '场景', image: '图片', web: '网页' }[kind] || '图片';
      var active = cur != null && String(cur) === String(w.id) ? ' active' : '';
      var cat = catOf(w);
      return '<div class="wp-card' + active + '" data-id="' + esc(w.id) + '" data-title="' + esc(w.title) + '" data-cat="' + cat + '">' +
        (w.previewUrl ? '<img class="wp-thumb" loading="lazy" src="' + esc(w.previewUrl) + '" alt="">' : '<div class="wp-thumb"></div>') +
        '<span class="wp-badge' + (isVideo ? '' : ' img') + '">' + badge + '</span>' +
        '<div class="wp-meta"><div class="wp-title" title="' + esc(w.title) + '">' + esc(w.title) + '</div>' +
        '<div class="wp-sub"><span>' + esc(catLabel(cat)) + '</span><span>' + esc(w.sizeMb) + ' MB</span></div></div>' +
        '</div>';
    }).join('');
    $$('.wp-card', grid).forEach(function (card) {
      card.addEventListener('click', function () { applyWallpaper(card.dataset.id, card); });
    });
    var max = mainEl.scrollHeight - mainEl.clientHeight;
    mainEl.scrollTop = Math.min(prevScroll, Math.max(0, max));
  }
  function catLabel(c) {
    return { anime: '动漫', game: '游戏', girls: '人物', scene: '风景', abstract: '艺术', other: '其他' }[c] || c;
  }

  function applyWallpaper(weId, card) {
    if (state.busy) return;
    state.busy = true;
    var overlay = document.createElement('div');
    overlay.className = 'wp-applying';
    overlay.innerHTML = '<span><span class="spin"></span>正在解包 / 应用…</span>';
    card.appendChild(overlay);
    api('/api/apply-wallpaper', { method: 'POST', body: { weId: weId } }).then(function (r) {
      state.config = r.config;
      $$('.wp-card').forEach(function (c) { c.classList.toggle('active', String(c.dataset.id) === String(weId)); });
      // 重新读取状态，拿到新壁纸的预览图；留在本页，不跳转
      return loadStatus().then(function () {
        toast('已应用壁纸：' + card.dataset.title, 'ok');
        if (!themeInstalled()) {
          return ask('还需要安装主题补丁', '壁纸已经保存，但 Claude 还没有安装主题补丁，暂时不会显示。<br>现在去安装吗？（安装后需要重启一次 Claude）', '去安装')
            .then(function (yes) { if (yes) showTab('appearance'); });
        }
      });
    }).catch(function (err) {
      toast('应用壁纸失败: ' + err.message, 'err');
    }).then(function () {
      overlay.remove();
      state.busy = false;
    });
  }

  var searchTimer = null;
  $('#we-search').addEventListener('input', function (e) {
    state.search = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadWallpapers, 220);
  });
  $$('#type-filter .seg-btn').forEach(function (b) {
    b.addEventListener('click', function () {
      $$('#type-filter .seg-btn').forEach(function (x) { x.classList.toggle('active', x === b); });
      state.type = b.dataset.type;
      loadWallpapers();
    });
  });
  $$('#cat-row .cat-btn').forEach(function (b) {
    b.addEventListener('click', function () {
      $$('#cat-row .cat-btn').forEach(function (x) { x.classList.toggle('active', x === b); });
      state2.cat = b.dataset.cat;
      renderWallpapers();
    });
  });
  $('#we-sort').addEventListener('change', function (e) {
    state2.sort = e.target.value;
    renderWallpapers();
  });
  $('#btn-refresh').addEventListener('click', function () {
    $('#btn-refresh').disabled = true;
    loadWallpapers().then(function () { $('#btn-refresh').disabled = false; });
  });

  // 本地壁纸文件：桌面应用内用系统文件对话框
  $('#btn-local-wallpaper').addEventListener('click', function () {
    if (state.busy) return;
    var picked = desktop ? desktop.pickLocalWallpaper() : api('/api/pick-file', { method: 'POST', body: {} });
    picked.then(function (r) {
      var p = desktop ? r : (r && r.path);
      if (!p) return;
      state.busy = true;
      return api('/api/apply-local-wallpaper', { method: 'POST', body: { path: p } }).then(function (res) {
        state.config = res.config;
        $$('.wp-card').forEach(function (c) { c.classList.remove('active'); });
        return loadStatus().then(function () {
          toast('已应用本地壁纸', 'ok');
          if (themeInstalled()) showTab('appearance');
        });
      });
    }).catch(function (err) {
      toast('应用本地壁纸失败: ' + err.message, 'err');
    }).then(function () { state.busy = false; });
  });

  // ---------------- 重启 Claude ----------------
  // 由服务端一次性完成“关闭 → 等待退出 → 重新拉起”，不会出现关了却没起来的情况
  function restartClaude() {
    return api('/api/restart', { method: 'POST', body: {} });
  }
  $('#btn-restart-claude').addEventListener('click', function () {
    var btn = this;
    btn.disabled = true; btn.textContent = '重启中…';
    restartClaude().then(function () {
      toast('Claude 已重新启动', 'ok');
      setTimeout(loadStatus, 2500);
    }).catch(function (err) {
      toast('重启失败: ' + err.message, 'err');
    }).then(function () { btn.disabled = false; btn.textContent = '重启 Claude'; });
  });

  // 写入类操作前：若 Claude 正在运行，先在应用内确认。
  // 实际的“关闭 → 写入 → 重新拉起”由服务端在同一个请求里完成，不会只关不起。
  function ensureClaudeStopped(actionLabel) {
    return loadStatus().then(function () {
      var st = state.status || {};
      if (!st.running) return false;
      return ask('需要先退出 Claude', '应用' + actionLabel + '前需要先完全退出 Claude。<br>完成后会自动重新启动 Claude。现在继续吗？', '继续')
        .then(function (yes) {
          if (!yes) throw new Error('已取消');
          return true;
        });
    });
  }

  // 汉化开关：只保存选项，真正注入在「应用到 Claude 桌面端」时和壁纸一起完成
  $('#opt-chineseLocalization').addEventListener('change', function (e) {
    var enable = e.target.checked;
    saveOptions({ chineseLocalization: enable }, true).then(function () {
      renderZhBadge();
      if (zhEnabled() !== enable) {
        toast(enable ? '汉化已勾选：点下方「应用到 Claude 桌面端」生效' : '已关闭汉化：点下方「应用到 Claude 桌面端」同步', 'ok');
      } else {
        toast(enable ? '中文汉化已开启' : '中文汉化已关闭', 'ok');
      }
    }).catch(function (err) { toast(err.message, 'err'); });
  });

  // ---------------- 还原 ----------------
  $('#btn-restore-theme').addEventListener('click', function () {
    ask('还原主题？', '将把 Claude 的程序文件恢复到安装本工具之前的状态。', '还原', true).then(function (yes) {
      if (!yes) return;
      return ensureClaudeStopped('还原').then(function () {
        return api('/api/restore-theme', { method: 'POST', body: {} });
      }).then(function (r) {
        toast('已还原主题（' + r.restored + ' 个文件）' + (r.relaunched ? '，Claude 已重新启动' : '，请启动 Claude'), 'ok');
        return loadStatus();
      }).catch(function (err) { if (err.message !== '已取消') toast('还原失败: ' + err.message, 'err'); });
    });
  });
  $('#btn-restore-pristine').addEventListener('click', function () {
    ask('彻底还原官方原版？', '将清除所有主题补丁与汉化，恢复为官方原版文件。<br><b>这个操作会撤销本工具做过的全部修改。</b>', '彻底还原', true).then(function (yes) {
      if (!yes) return;
      return ensureClaudeStopped('还原').then(function () {
        return api('/api/restore-pristine', { method: 'POST', body: {} });
      }).then(function (r) {
        toast('已彻底还原官方原版（' + r.restored + ' 个文件）' + (r.relaunched ? '，Claude 已重新启动' : '，请启动 Claude'), 'ok');
        return loadStatus();
      }).catch(function (err) { if (err.message !== '已取消') toast('还原失败: ' + err.message, 'err'); });
    });
  });
  $('#btn-reload-status').addEventListener('click', function () { loadStatus().then(function () { toast('状态已刷新', 'ok'); }); });

  // ---------------- 启动 ----------------
  loadStatus().then(loadWallpapers);
})();
