/* ==========================================================================
   app.js — 화면 동작 (core.js 다음에 불러옴)
   채팅 · 편지 · 설정 · 처음 설정(마법사)
   데이터는 항상 Core.readJSON / Core.modifyJSON 으로만 읽고 씀
   콘솔에 대화 내용·토큰·열쇠를 찍지 않음
   ========================================================================== */
(function () {
    'use strict';

    // ---------------------------------------------------------------- 상수
    var CHAT = 'data/chat.json', CONFIG = 'data/config.json', THEME = 'data/theme.json', PUSH = 'data/push.json';
    var EMOJIS = ['❤️', '👍', '😂', '😮', '😢', '😡'];
    var FB = function () { return { chat: [], letters: {}, memory: { summary: '', upto: '' } }; };
    var OOC_RE = /\*\s*OOC\s*[:：][\s\S]*?\*/gi;
    var PHOTO_RE = /^\(\s*사진\s*[:：]\s*([^()]+?)\s*\)$/;
    var WEEK = '일월화수목금토';
    var PHOTO_RULE = '- 아주 가끔(대화 여러 번에 한 번 정도), 상황에 어울릴 때만 사진을 보낼 수 있어. 그때는 말풍선 하나를 통째로 (사진: 무엇을 찍은 사진인지 짧은 설명) 형식으로 써. 괄호는 사진에만 써.';
    var DEF = { max_letter_replies: 5, memory_every: 40 };
    var FAIL_MSG = '답장을 못 받았어요. GitHub → Actions → ai 기록을 확인해 주세요';
    var COARSE = window.matchMedia && matchMedia('(pointer: coarse)').matches;
    var X_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>';

    // ---------------------------------------------------------------- 상태
    var S = {
        cfg: {}, cfgExists: false,
        store: FB(),
        local: {},              // 저장 중인 내 메시지 (id → 메시지)
        limit: 200,             // 채팅창에 그릴 개수
        running: false, again: false, timer: null, failed: false,
        saves: 0, lastSave: Promise.resolve(),
        tab: 'chat',
        letterOpen: null, letterBusy: null, replyBusy: null,
        memBusy: false, memDirty: false,
        dirty: {}, newPhoto: null, avatarURL: '',
        newKey: '',
        remember: false, lockKey: null, lockSalt: null, lockMode: 'unlock',
        theme: null, themeSig: '',
        callOpen: null, callBusy: false, callAgain: false, callTimer: null, callSave: Promise.resolve(), callTick: null, callSeen: {}, callMissing: {}
    };

    // ---------------------------------------------------------------- 작은 도구
    function $(s, el) { return (el || document).querySelector(s); }
    function $$(s, el) { return Array.prototype.slice.call((el || document).querySelectorAll(s)); }
    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function linkify(s) {
        return esc(s).replace(/https?:\/\/[^\s<]+[^\s<.,!?)\]'"…]/g, function (u) {
            return '<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + u + '</a>';
        });
    }
    function stamp(d) {   // 2026-11-28T20:00:05+09:00 (ai.py 와 같은 모양)
        d = d || new Date();
        var p = function (n) { return String(Math.abs(n)).padStart(2, '0'); }, o = -d.getTimezoneOffset();
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
            + (o >= 0 ? '+' : '-') + p(Math.trunc(o / 60)) + ':' + p(o % 60);
    }
    function uid(pre) { return pre + Date.now().toString(16) + Math.random().toString(16).slice(2, 6); }
    function stripOOC(t) { return String(t || '').replace(OOC_RE, ' ').replace(/[ \t]{2,}/g, ' ').trim(); }
    function clip(s, n) { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; }
    function timeLabel(at) {
        if (!at || at.length < 16) return '';
        var h = +at.slice(11, 13), m = at.slice(14, 16);
        return (h < 12 ? '오전 ' : '오후 ') + (h % 12 || 12) + ':' + m;
    }
    function dateLabel(day) {
        var a = String(day).slice(0, 10).split('-').map(Number);
        if (a.length < 3 || !a[0]) return day;
        return a[0] + '년 ' + a[1] + '월 ' + a[2] + '일 ' + WEEK[new Date(a[0], a[1] - 1, a[2]).getDay()] + '요일';
    }
    function shortAt(at) {
        if (!at || at.length < 16) return '';
        return (+at.slice(5, 7)) + '월 ' + (+at.slice(8, 10)) + '일 ' + timeLabel(at);
    }
    function letterDay() { return stamp(new Date(Date.now() - 5 * 3600e3)).slice(0, 10); }   // 새벽 5시 전은 어제
    function cmpAt(a, b) { return a.at < b.at ? -1 : a.at > b.at ? 1 : 0; }
    function norm(d) {
        d = d || FB();
        if (!Array.isArray(d.chat)) d.chat = [];
        if (!d.letters || typeof d.letters !== 'object') d.letters = {};
        if (!d.memory || typeof d.memory !== 'object') d.memory = { summary: '', upto: '' };
        if (!Array.isArray(d.calls)) d.calls = [];
        return d;
    }
    function debounce(fn, ms) { var t; return function () { clearTimeout(t); t = setTimeout(fn, ms); }; }
    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    function autosize(el) {
        if (!el || !el.offsetParent) return;
        el.style.height = 'auto';
        var h = el.scrollHeight + (el.offsetHeight - el.clientHeight);
        el.style.height = h + 'px';
        var max = parseFloat(getComputedStyle(el).maxHeight);
        el.style.overflowY = max && h > max ? 'auto' : 'hidden';
    }

    // ---------------------------------------------------------------- 토스트 · 확인 창 · 메뉴
    var toastTimer;
    function toast(msg, ms) {
        var t = $('#toast');
        t.textContent = msg; t.hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { t.hidden = true; }, ms || 2000);
    }

    // o: { title, text, input(문자열이면 글상자), ok, cancel, danger } → 확인 true/false, 글상자면 글 또는 null
    function modal(o) {
        return new Promise(function (res) {
            var m = $('#modal');
            var hasInput = typeof o.input === 'string';
            m.innerHTML = '<div class="modal-box">' + (o.title ? '<h3>' + esc(o.title) + '</h3>' : '') +
                (o.text ? '<p>' + esc(o.text) + '</p>' : '') +
                (hasInput ? (o.password ? '<input type="password" class="field" id="modal-input" autocomplete="current-password" style="margin-top:10px">'
                    : '<textarea class="field" id="modal-input"></textarea>') : '') +
                '<div class="modal-btns"><button type="button" class="btn" data-v="0">' + esc(o.cancel || '취소') + '</button>' +
                '<button type="button" class="btn ' + (o.danger ? 'danger' : 'primary') + '" data-v="1">' + esc(o.ok || '확인') + '</button></div></div>';
            m.hidden = false;
            var ta = $('#modal-input');
            if (ta) { ta.value = o.input; ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
            m.onclick = function (e) {
                var b = e.target.closest('[data-v]');
                if (!b && e.target !== m) return;
                m.hidden = true; m.innerHTML = ''; m.onclick = null;
                var yes = b && b.dataset.v === '1';
                res(hasInput ? (yes ? ta.value : null) : !!yes);
            };
        });
    }
    function ask(text, ok, danger) { return modal({ text: text, ok: ok || '확인', danger: danger }); }

    // items: [{ label, fn, danger }] · emo: { cur, pick(emoji) } 이면 맨 위에 이모지 반응 줄
    function sheet(items, emo) {
        var el = $('#sheet');
        if (!el.hidden) return;
        var row = emo ? '<div class="emoji-row">' + EMOJIS.map(function (e) {
            return '<button type="button" data-e="' + e + '" class="' + (emo.cur === e ? 'on' : '') + '">' + e + '</button>';
        }).join('') + '<button type="button" data-e="+" class="more' + (emo.cur && EMOJIS.indexOf(emo.cur) < 0 ? ' on' : '') + '" aria-label="다른 이모지">' +
            (emo.cur && EMOJIS.indexOf(emo.cur) < 0 ? esc(emo.cur) : '＋') + '</button></div>' : '';
        el.innerHTML = '<div class="sheet-box">' + row + items.map(function (it, i) {
            return '<button type="button" data-i="' + i + '" class="' + (it.danger ? 'danger' : '') + '">' + esc(it.label) + '</button>';
        }).join('') + '<button type="button" data-i="x" class="cancel">취소</button></div>';
        el.hidden = false;
        el.onclick = function (e) {
            var b = e.target.closest('button');
            if (!b && e.target !== el) return;
            el.hidden = true; el.onclick = null;
            if (b && b.dataset.e) { emo.pick(b.dataset.e); return; }
            if (b && b.dataset.i !== 'x') items[+b.dataset.i].fn();
        };
    }

    function panel(title, html) {
        var p = $('#panel');
        p.innerHTML = '<div class="panel-box"><header class="top"><b>' + esc(title) + '</b>' +
            '<button type="button" class="icon" data-close aria-label="닫기">' + X_ICON + '</button></header>' +
            '<div class="panel-body">' + html + '</div></div>';
        p.hidden = false;
        return $('.panel-body', p);
    }
    function closePanel() { var p = $('#panel'); p.hidden = true; p.innerHTML = ''; }

    async function copy(t) {
        try { await navigator.clipboard.writeText(t); }
        catch (e) {
            var ta = document.createElement('textarea');
            ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
            document.body.appendChild(ta); ta.select();
            try { document.execCommand('copy'); } catch (_) {}
            ta.remove();
        }
        toast('복사했어요');
    }

    // 꾹 누르기 (500ms, PC는 오른쪽 클릭)
    function longPress(root, selector, cb) {
        var t = null, sx = 0, sy = 0, fired = false;
        function cancel() { clearTimeout(t); t = null; }
        root.addEventListener('pointerdown', function (e) {
            var el = e.target.closest(selector);
            fired = false;
            if (!el || e.button > 0) return;
            sx = e.clientX; sy = e.clientY; cancel();
            t = setTimeout(function () { fired = true; t = null; if (navigator.vibrate) navigator.vibrate(10); cb(el); }, 500);
        });
        root.addEventListener('pointermove', function (e) { if (t && (Math.abs(e.clientX - sx) > 10 || Math.abs(e.clientY - sy) > 10)) cancel(); });
        root.addEventListener('pointerup', cancel);
        root.addEventListener('pointercancel', cancel);
        root.addEventListener('scroll', cancel, true);
        root.addEventListener('contextmenu', function (e) {
            var el = e.target.closest(selector);
            if (!el) return;
            e.preventDefault(); cancel();
            if (!fired) { fired = true; cb(el); }
        });
        root.addEventListener('click', function (e) {          // 꾹 누른 뒤 손 떼면서 생기는 클릭은 무시
            if (fired && e.target.closest(selector)) { e.preventDefault(); e.stopPropagation(); }
            fired = false;
        }, true);
    }

    // ---------------------------------------------------------------- 에러 안내
    function handleErr(e) {
        var c = e && e.code, st = e && e.status;
        if (c === 'notoken') { toast('GitHub 토큰을 넣어 주세요'); setupShow(); }
        else if (c === 'nokey') { toast('이 기기에 열쇠가 없어요'); setupShow(); }
        else if (c === 'badkey') { toast('열쇠가 맞지 않아요. 설정 → 이 기기에서 확인해 주세요', 3500); show('settings'); var d = $('#sec-device'); if (d) d.scrollIntoView(); }
        else if (st === 401 || st === 403 || st === 404) toast('토큰 권한(Contents·Actions 읽기/쓰기)을 확인해 주세요', 3500);
        else toast((e && e.message) || '문제가 생겼어요', 3500);
    }

    // ---------------------------------------------------------------- 불러오기
    async function loadAll() {
        try {
            var r = await Promise.all([Core.readJSON(CONFIG, null), Core.readJSON(CHAT, FB()), Core.readJSON(THEME, {}).catch(function () { return { data: null }; })]);
            S.cfgExists = !!r[0].data;
            S.cfg = r[0].data || {};
            S.store = norm(r[1].data);
            var t = r[2].data;
            if (t && t.colors) { themeCache(JSON.stringify(t)); applyTheme(t); }
            else if (t) { themeCache(null); applyTheme(null); }
            renderThemeInfo();
        } catch (e) { handleErr(e); }
        updateHeader();
        fillSettings();
        render('bottom');
        checkCalls();
        loadAvatar();
        renderNotify();
        refreshPush();
        if (!S.cfgExists && $('#setup').hidden) {
            show('settings');
            toast('먼저 프로필·프롬프트·모델을 저장해 주세요', 3500);
        }
    }
    async function reload(quiet) {
        try {
            var r = await Core.readJSON(CHAT, FB());
            adopt(r.data);
            render();
            checkCalls();
        } catch (e) { if (!quiet) handleErr(e); }
    }
    function messages() {
        var ids = {};
        S.store.chat.forEach(function (r) { ids[r.id] = 1; });
        return S.store.chat.concat(Object.keys(S.local).map(function (k) { return S.local[k]; }).filter(function (r) { return !ids[r.id]; }))
            .slice().sort(cmpAt);
    }
    function render(scroll) { renderChat(scroll); renderLetters(); renderMemory(); renderCall(); }

    // ---------------------------------------------------------------- 프사
    function initial() { var n = String(S.cfg.ai_name || 'AI').trim(); return Array.from(n)[0] || 'A'; }
    async function loadAvatar() {
        S.avatarURL = '';
        if (S.cfg.ai_photo) { try { S.avatarURL = await Core.imageURL(S.cfg.ai_photo); } catch (e) {} }
        paintAvatars();
        cacheNotifyIcon();
    }
    // 알림에 띄울 캐릭터 프사: 앱을 열 때 이 기기에만 작은 사본을 만들어 둠 (sw.js 가 꺼내 씀. 저장소엔 안 올라감)
    var NOTIFY_CACHE = 'talk-notify', NOTIFY_ICON = 'notify-avatar';
    async function cacheNotifyIcon() {
        if (!('caches' in window) || !('Notification' in window) || Notification.permission !== 'granted') return;
        var src = S.avatarURL || themeAvatar();
        try {
            var cache = await caches.open(NOTIFY_CACHE);
            if (!src) { await cache.delete(NOTIFY_ICON); return; }
            var img = new Image();
            img.src = src;
            await img.decode();
            var n = 192, c = document.createElement('canvas'); c.width = c.height = n;
            var g = c.getContext('2d');
            g.beginPath(); g.arc(n / 2, n / 2, n / 2, 0, Math.PI * 2); g.clip();
            g.fillStyle = (S.theme && S.theme.colors && S.theme.colors.avatarBg) || '#9fb3c8'; g.fillRect(0, 0, n, n);
            var sc = Math.max(n / img.naturalWidth, n / img.naturalHeight), w = img.naturalWidth * sc, h = img.naturalHeight * sc;
            g.drawImage(img, (n - w) / 2, (n - h) / 2, w, h);
            await cache.put(NOTIFY_ICON, new Response(c.toDataURL('image/png'), { headers: { 'Content-Type': 'text/plain' } }));
        } catch (e) {}
    }
    function themeAvatar() { return (S.theme && S.theme.images && S.theme.images.avatar) || ''; }
    function paintAvatars(root) {
        var url = S.avatarURL || themeAvatar();
        $$('[data-avatar]', root).forEach(function (el) {
            if (url) { el.style.backgroundImage = 'url("' + url + '")'; el.textContent = ''; }
            else { el.style.backgroundImage = ''; el.textContent = initial(); }
        });
    }

    // ---------------------------------------------------------------- 테마 (data/theme.json — 암호화 저장, 이 기기엔 캐시)
    var THEME_VARS = ['--bg', '--top', '--bar', '--input', '--text', '--sub', '--meta', '--ai', '--aiText', '--me', '--meText',
        '--primary', '--primaryText', '--line', '--day', '--chip', '--plus', '--avatarBg'];
    var TAB_HTML = {};
    function themeCache(v) {
        try {
            if (v === undefined) return localStorage.getItem('theme_cache') || '';
            if (v && S.remember) localStorage.setItem('theme_cache', v); else localStorage.removeItem('theme_cache');
        } catch (e) {}
        return '';
    }
    function px(v, sc) { return (v / sc).toFixed(2) + 'px'; }
    function bubbleCSS(sel, b, sc) {
        var s = b.slice, p = b.pad, more = [3, 5, 3, 5];          // 글자가 테두리에 붙지 않게 조금 더
        return sel + '{background:none;border-radius:0;position:relative;isolation:isolate;padding:' + p.map(function (v, i) { return (v / sc + more[i]).toFixed(2) + 'px'; }).join(' ') +
            ';min-width:' + px(s[1] + s[3], sc) + ';min-height:' + px(s[0] + s[2], sc) + '}' +
            sel + '::before{content:"";position:absolute;inset:0;z-index:-1;pointer-events:none;border-style:solid;border-color:transparent;border-width:' +
            s.map(function (v) { return px(v, sc); }).join(' ') + ';border-image:url("' + b.img + '") ' + s.join(' ') + ' fill stretch}';
    }
    function setThemeColor(c) {
        $$('meta[name="theme-color"]').forEach(function (m) {
            if (!m.dataset.orig) m.dataset.orig = m.content;
            m.content = c || m.dataset.orig;
        });
    }
    function applyTheme(t) {
        var ok = !!(t && t.colors && t.bubbles);
        var sig = ok ? (t.name || '') + ':' + JSON.stringify(t).length : '';
        if (sig === S.themeSig) return;
        S.themeSig = sig;
        S.theme = ok ? t : null;
        var chat = $('#tab-chat'), bar = $('.tabbar'), st = $('#theme-style');
        if (!st) { st = document.createElement('style'); st.id = 'theme-style'; document.head.appendChild(st); }
        THEME_VARS.forEach(function (k) { chat.style.removeProperty(k); bar.style.removeProperty(k); });
        $$('.tabbar button').forEach(function (b) {
            if (!TAB_HTML[b.dataset.tab]) TAB_HTML[b.dataset.tab] = b.innerHTML;
            b.innerHTML = TAB_HTML[b.dataset.tab];
        });
        $('#app').classList.toggle('themed', ok);
        if (!ok) { st.textContent = ''; setThemeColor(null); paintAvatars(); paintProfilePhoto(); return; }
        var c = t.colors, sc = +t.scale || 3, B = t.bubbles;
        var vars = {
            '--bg': c.bg, '--top': c.header, '--bar': c.inputBar, '--input': c.input, '--text': c.text, '--sub': c.sub, '--meta': c.sub,
            '--ai': c.you, '--aiText': c.youText, '--me': c.me, '--meText': c.meText, '--primary': c.send, '--primaryText': c.sendText,
            '--line': c.line, '--day': c.day, '--chip': c.chip, '--plus': c.menu, '--avatarBg': c.avatarBg
        };
        Object.keys(vars).forEach(function (k) { if (vars[k]) chat.style.setProperty(k, vars[k]); });
        if (c.tab) bar.style.setProperty('--bar', c.tab);
        if (c.text) bar.style.setProperty('--text', c.text);
        if (c.sub) bar.style.setProperty('--sub', c.sub);
        var A = '#app.themed ';
        st.textContent =
            (B.me1 ? bubbleCSS(A + '.row.me.first .bubble', B.me1, sc) : '') +
            (B.me2 ? bubbleCSS(A + '.row.me:not(.first) .bubble', B.me2, sc) : '') +
            (B.you1 ? bubbleCSS(A + '.row.ai.first .bubble', B.you1, sc) : '') +
            (B.you2 ? bubbleCSS(A + '.row.ai:not(.first) .bubble', B.you2, sc) : '');
        var tabs = (t.images && t.images.tabs) || {};
        $$('.tabbar button').forEach(function (b) {
            var ic = tabs[b.dataset.tab], label = $('span', b).textContent;
            if (ic && ic[0]) b.innerHTML = '<img class="ti off" alt="" src="' + ic[0] + '"><img class="ti on" alt="" src="' + (ic[1] || ic[0]) + '"><span>' + esc(label) + '</span>';
        });
        setThemeColor(c.status || c.header);
        paintAvatars(); paintProfilePhoto(); cacheNotifyIcon();
    }
    function renderThemeInfo() {
        var el = $('#th-name');
        if (el) el.textContent = S.theme ? '지금 테마: ' + (S.theme.name || '이름 없음') : '지금 테마: 기본';
    }
    async function loadThemeFile(f) {
        var t;
        try { t = JSON.parse(await f.text()); } catch (e) { toast('테마 파일을 읽지 못했어요', 3000); return; }
        if (!t || !t.colors || !t.bubbles) { toast('테마 파일이 아니에요', 3000); return; }
        toast('테마를 잠가서 저장하는 중…', 60000);
        try {
            await Core.modifyJSON(THEME, {}, function () { return t; }, '테마');
            themeCache(JSON.stringify(t));
            applyTheme(t); renderThemeInfo(); render();
            toast('테마를 바꿨어요');
        } catch (e) { handleErr(e); }
    }
    async function resetTheme() {
        if (!(await ask('기본 테마로 돌아갈까요?\n저장소에 있는 테마도 지워져요.', '기본으로'))) return;
        try {
            await Core.modifyJSON(THEME, {}, function () { return {}; }, '테마');
            themeCache(null); applyTheme(null); renderThemeInfo(); render();
            toast('기본 테마로 바꿨어요');
        } catch (e) { handleErr(e); }
    }
    function updateHeader() {
        $('#ai-name').textContent = S.cfg.ai_name || 'AI';
        document.title = S.cfg.ai_name || 'talk';
        paintAvatars();
    }

    // ---------------------------------------------------------------- 채팅 그리기
    function rowHTML(r, o) {
        var shown = stripOOC(r.text), body, ph;
        if (r.call) {
            body = '<button type="button" class="call-rec' + (r.call.status === 'missed' ? ' missed' : '') + '" data-callview="' + esc(r.call.id) + '">' +
                '<span class="ci">📞</span><span>' + esc(callLabel(r.call, true)) + '</span></button>';
        } else if (r.img) {
            body = '<div class="photo' + (r.land ? ' land' : '') + '" data-img><img alt="" data-src="' + esc(r.img) + '"></div>' +
                (shown ? '<div class="bubble">' + linkify(shown) + '</div>' : '');
        } else if (o.me && !shown) {
            body = '<button type="button" class="ooc-chip" data-ooc>OOC</button>';
        } else if (!o.me && (ph = PHOTO_RE.exec(shown))) {
            body = '<div class="photo card"><div class="cam">📷</div><div class="cap">' + esc(ph[1]) + '</div></div>';
        } else {
            body = '<div class="bubble">' + linkify(shown || '…') + '</div>';
        }
        var rc = r.react || {}, pill = (rc.ai || '') + (rc.me || '');
        var meta = '<div class="meta">' + (pill ? '<span class="reacts" title="반응">' + esc(pill) + '</span>' : '') + (r.fav ? '<span class="fav">♥</span>' : '') +
            (o.retry ? '<button type="button" class="retry" data-retry aria-label="다시 요청">↻</button>' : '') +
            (o.showTime ? '<span class="time">' + timeLabel(r.at) + '</span>' : '') + '</div>';
        return '<div class="row ' + (o.me ? 'me' : 'ai') + (o.first ? ' first' : '') + (o.local ? ' sending' : '') + '" data-id="' + esc(r.id) + '">' +
            (o.me ? '' : (o.first ? '<div class="avatar" data-avatar></div>' : '<div class="avatar-gap"></div>')) +
            '<div class="col">' + (!o.me && o.first ? '<div class="name">' + esc(S.cfg.ai_name || 'AI') + '</div>' : '') +
            '<div class="line">' + (o.me ? meta : '') + '<div class="content">' + body + '</div>' + (o.me ? '' : meta) + '</div></div></div>';
    }
    function msgsHTML(rows, o) {
        o = o || {};
        var out = '', prev = o.prev || null, retryId = null;
        if (o.live && S.failed && !S.running) {
            for (var k = rows.length - 1; k >= 0; k--) if (rows[k].from === 'me') { retryId = rows[k].id; break; }
        }
        rows.forEach(function (r, i) {
            var next = rows[i + 1], day = r.at.slice(0, 10), me = r.from === 'me';
            var newDay = !prev || prev.at.slice(0, 10) !== day;
            if (newDay) out += '<div class="day"><span>' + dateLabel(day) + '</span></div>';
            out += rowHTML(r, {
                me: me,
                first: newDay || prev.from !== r.from,
                showTime: !next || next.from !== r.from || next.at.slice(0, 16) !== r.at.slice(0, 16),
                retry: r.id === retryId,
                local: o.live && !!S.local[r.id]
            });
            prev = r;
        });
        return out;
    }
    function typingHTML(first) {
        return '<div class="row ai' + (first ? ' first' : '') + '">' + (first ? '<div class="avatar" data-avatar></div>' : '<div class="avatar-gap"></div>') +
            '<div class="col">' + (first ? '<div class="name">' + esc(S.cfg.ai_name || 'AI') + '</div>' : '') +
            '<div class="line"><div class="content"><div class="bubble typing"><i></i><i></i><i></i></div></div></div></div></div>';
    }
    function hydrate(root) {
        $$('img[data-src]', root).forEach(function (img) {
            Core.imageURL(img.dataset.src).then(function (u) { if (u) img.src = u; }).catch(function () {});
        });
        paintAvatars(root);
    }
    function renderChat(scroll) {
        var list = $('#msgs');
        var atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
        var all = messages(), start = Math.max(0, all.length - S.limit), rows = all.slice(start);
        var h = '';
        if (start > 0) h += '<div class="more">위로 올리면 더 보여요</div>';
        if (!S.cfgExists) h += '<div class="notice">설정 탭에서 이름·프롬프트·모델을 먼저 저장해 주세요.</div>';
        else if (!all.length) h += '<div class="notice">첫 메시지를 보내 보세요. 답장은 보통 20초~1분 걸려요.</div>';
        h += msgsHTML(rows, { prev: all[start - 1], live: true });
        if (S.running) { var last = rows[rows.length - 1]; h += typingHTML(!last || last.from !== 'ai'); }
        list.innerHTML = h;
        hydrate(list);
        if (scroll === 'bottom' || (scroll !== 'stay' && atBottom)) list.scrollTop = list.scrollHeight;
    }
    function scrollBottom() { var l = $('#msgs'); l.scrollTop = l.scrollHeight; }

    function jumpTo(id) {
        show('chat');
        var all = messages(), i = -1;
        for (var k = 0; k < all.length; k++) if (all[k].id === id) { i = k; break; }
        if (i < 0) { toast('채팅창에서 지난 메시지예요. 설정 → 보관함에서 볼 수 있어요', 3000); return; }
        if (all.length - i > S.limit) { S.limit = all.length - i + 20; renderChat('stay'); }
        var el = $('#msgs .row[data-id="' + CSS.escape(id) + '"]');
        if (!el) return;
        el.scrollIntoView({ block: 'center' });
        el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
        setTimeout(function () { el.classList.remove('flash'); }, 1900);
    }

    // ---------------------------------------------------------------- 보내기 · AI 실행
    function saveMsg(m) {
        S.saves++;
        var p = Core.modifyJSON(CHAT, FB(), function (d) {
            norm(d);
            if (!d.chat.some(function (x) { return x.id === m.id; })) d.chat.push(m);
            return d;
        }, '메시지').then(function (d) {
            adopt(d); delete S.local[m.id]; render(); return true;
        }).catch(function (e) {
            delete S.local[m.id]; render(); handleErr(e); return false;
        }).finally(function () { S.saves--; });
        S.lastSave = p;
        return p;
    }

    function send() {
        var inp = $('#input'), text = inp.value.trim();
        if (!text) return;
        inp.value = ''; autosize(inp);
        var m = { id: uid('m'), from: 'me', text: text, at: stamp() };
        var oocOnly = !stripOOC(text);
        S.local[m.id] = m;
        renderChat('bottom');
        saveMsg(m).then(function (ok) {
            if (!ok) { inp.value = text + (inp.value ? '\n' + inp.value : ''); autosize(inp); return; }
            if (oocOnly) toast('다음 답부터 반영돼요');
        });
        if (!oocOnly) schedule();
    }

    async function sendPhoto(file) {
        toast('사진 올리는 중…', 60000);
        try {
            var up = await Core.uploadImage(file, 'chat');
            var m = { id: uid('m'), from: 'me', text: '', img: up.path, land: !!up.land, at: stamp() };
            S.local[m.id] = m;
            renderChat('bottom');
            $('#toast').hidden = true;
            schedule();
            await saveMsg(m);
        } catch (e) { handleErr(e); }
    }

    function schedule() {                    // 마지막으로 보낸 뒤 4초
        clearTimeout(S.timer);
        S.timer = setTimeout(trigger, 4000);
    }
    function hasPending() {
        var up = S.store.answered_upto || '';
        return messages().some(function (r) { return r.from === 'me' && r.at > up && (r.img || stripOOC(r.text)); });
    }
    async function trigger() {
        clearTimeout(S.timer); S.timer = null;
        if (S.running) { S.again = true; return; }
        S.running = true; S.failed = false;
        renderChat('bottom');
        while (S.saves > 0) { try { await S.lastSave; } catch (e) {} }
        if (!hasPending()) { S.running = false; renderChat(); return; }
        var old = S.store.updated_at, res;
        try { res = await Core.runAI('chat'); } catch (e) { handleErr(e); res = 'error'; }
        if (res === 'success') {
            try { adopt(await Core.reloadUntilChanged(CHAT, FB(), old)); } catch (e) { handleErr(e); }
        } else {
            if (res !== 'error') toast(FAIL_MSG, 4000);
            S.failed = true;
            await reload(true);
        }
        S.running = false;
        render();
        scrollBottom();
        if (S.again) { S.again = false; trigger(); }
    }

    // ---------------------------------------------------------------- 메시지 꾹 누르기
    // 고치기: 화면에 먼저 반영하고 저장. 저장 결과가 늦게 와도 그 사이 다른 고치기는 다시 얹어서 화면이 되돌아가지 않게
    var MUTS = [];
    function adopt(d) {
        S.store = norm(d);
        MUTS.forEach(function (m) { try { m(S.store); } catch (e) {} });
    }
    async function mutateChat(mut, msg) {
        mut(S.store); MUTS.push(mut); render();
        try {
            var d = await Core.modifyJSON(CHAT, FB(), function (d) { norm(d); mut(d); return d; }, msg);
            MUTS.splice(MUTS.indexOf(mut), 1);
            adopt(d); render();
            return true;
        } catch (e) { MUTS.splice(MUTS.indexOf(mut), 1); handleErr(e); await reload(true); return false; }
    }
    function findMsg(id) { var all = messages(); for (var i = 0; i < all.length; i++) if (all[i].id === id) return all[i]; return null; }
    function msgMenu(id) {
        var r = findMsg(id);
        if (!r) return;
        if (S.local[id]) { toast('아직 저장 중이에요'); return; }
        if (r.call) { sheet([{ label: '통화 내용 보기', fn: function () { openCall(r.call.id); } }, { label: '기록 삭제', danger: true, fn: function () { delMsg(id); } }]); return; }
        sheet([
            { label: r.fav ? '♡ 하트 빼기' : '♥ 하트', fn: function () { setFav(id, !r.fav); } },
            { label: '수정', fn: function () { editMsg(id); } },
            { label: '복사', fn: function () { copy(stripOOC(r.text) || r.text || ''); } },
            { label: '삭제', danger: true, fn: function () { delMsg(id); } }
        ], { cur: (r.react || {}).me, pick: function (e) { e === '+' ? customReact(id) : setReact(id, e); } });
    }
    function isEmoji(e) { return !!e && Array.from(e).length <= 16 && !/[\p{L}\p{N}\s]/u.test(e); }
    function setReact(id, e) {
        var cur = ((findMsg(id) || {}).react || {}).me, want = cur === e ? '' : e;    // 누른 순간 정해 둠 (다시 얹어도 같게)
        mutateChat(function (d) {
            var x = d.chat.find(function (q) { return q.id === id; });
            if (!x) return;
            x.react = x.react || {};
            if (want) x.react.me = want; else delete x.react.me;
            if (!x.react.me && !x.react.ai) delete x.react;
        }, '반응');
    }
    async function customReact(id) {
        var v = await modal({ title: '다른 이모지로 반응', text: '이모지 하나를 넣어 주세요. 키보드의 이모지 버튼을 쓰면 편해요.', input: '', ok: '달기' });
        if (v === null) return;
        v = v.trim();
        if (!v) return;
        if (!isEmoji(v)) { toast('이모지만 넣을 수 있어요', 2500); return; }
        setReact(id, v);
    }
    function setFav(id, v) {
        mutateChat(function (d) {
            var x = d.chat.find(function (r) { return r.id === id; });
            if (x) { if (v) x.fav = true; else delete x.fav; }
        }, v ? '하트' : '하트 빼기');
    }
    async function editMsg(id) {
        var r = findMsg(id);
        if (!r || S.local[id]) return;
        var v = await modal({ title: '수정', input: r.text || '', ok: '저장' });
        if (v === null) return;
        v = v.trim();
        if (v === (r.text || '')) return;
        if (!v && !r.img) { toast('비워 둘 수는 없어요. 지우려면 삭제를 눌러 주세요', 3000); return; }
        mutateChat(function (d) {
            var x = d.chat.find(function (q) { return q.id === id; });
            if (x) x.text = v;
        }, '수정');
    }
    async function delMsg(id) {
        if (!(await ask('이 말풍선을 지울까요?', '삭제', true))) return;
        mutateChat(function (d) { d.chat = d.chat.filter(function (q) { return q.id !== id; }); }, '삭제');
    }

    // ---------------------------------------------------------------- 하트 모아 보기 · 검색
    function resultHTML(r, text) {
        var who = r.from === 'me' ? (S.cfg.user_name || '나') : (S.cfg.ai_name || 'AI');
        return '<button type="button" class="result" data-jump="' + esc(r.id) + '"><span class="rw">' + esc(who) + ' · ' + dateLabel(r.at) + ' ' + timeLabel(r.at) + '</span>' +
            '<span class="rt">' + text + '</span></button>';
    }
    function openFavs() {
        var favs = messages().filter(function (r) { return r.fav; }).reverse();
        panel('하트 모아 보기', favs.length ? favs.map(function (r) {
            var t = stripOOC(r.text);
            return resultHTML(r, esc(r.img ? ('📷 사진' + (t ? ' · ' + clip(t, 80) : '')) : clip(t || r.text, 120)));
        }).join('') : '<p class="empty">아직 하트한 말풍선이 없어요.<br>말풍선을 꾹 눌러 하트를 눌러 보세요.</p>');
    }
    function hl(text, q) {
        var i = text.toLowerCase().indexOf(q);
        if (i < 0) return esc(clip(text, 100));
        var st = Math.max(0, i - 24);
        return (st ? '…' : '') + esc(text.slice(st, i)) + '<mark>' + esc(text.slice(i, i + q.length)) + '</mark>' + esc(text.slice(i + q.length, i + q.length + 70));
    }
    function openSearch() {
        var body = panel('검색', '<input type="search" class="field" id="q" placeholder="찾을 말" enterkeyhint="search"><div id="qres"></div>');
        var q = $('#q', body), out = $('#qres', body);
        q.oninput = debounce(function () {
            var s = q.value.trim().toLowerCase();
            if (!s) { out.innerHTML = ''; return; }
            var res = messages().filter(function (r) { return stripOOC(r.text).toLowerCase().indexOf(s) >= 0; }).reverse().slice(0, 100);
            out.innerHTML = res.length ? res.map(function (r) { return resultHTML(r, hl(stripOOC(r.text).replace(/\s+/g, ' '), s)); }).join('')
                : '<p class="empty">찾는 말이 없어요.</p>';
        }, 200);
        setTimeout(function () { q.focus(); }, 50);
    }

    // ---------------------------------------------------------------- 편지
    async function runJob(mode, inputs, setBusy) {
        setBusy(true); render();
        var old = S.store.updated_at, res;
        try { res = await Core.runAI(mode, inputs); } catch (e) { handleErr(e); res = 'error'; }
        if (res === 'success') {
            try { adopt(await Core.reloadUntilChanged(CHAT, FB(), old)); } catch (e) { handleErr(e); }
        } else {
            if (res !== 'error') toast('AI 실행이 실패했어요. GitHub → Actions → ai 기록을 확인해 주세요', 4000);
            await reload(true);
        }
        setBusy(false); render();
        return res;
    }
    function needConfig() {
        if (S.cfgExists) return false;
        toast('설정을 먼저 저장해 주세요'); show('settings');
        return true;
    }
    function getLetter() {
        if (needConfig() || S.letterBusy) return;
        var day = letterDay();
        runJob('letter', {}, function (v) { S.letterBusy = v ? day : null; });
    }

    function renderLetters() {
        var box = $('#letters-body');
        if (!box) return;
        if (S.letterOpen) return renderLetter(S.letterOpen);
        var today = letterDay(), L = S.store.letters || {};
        var keys = Object.keys(L).sort().reverse(), h = '';
        if (S.letterBusy) h += '<div class="letter-busy">✉️ 편지 쓰는 중…<small>1~2분 걸려요</small></div>';
        else if (!L[today]) h += '<button type="button" class="btn primary wide" id="get-letter">오늘 편지 받기</button>';
        h += keys.length ? keys.map(function (k) {
            var lt = L[k] || {}, n = (lt.replies || []).length;
            return '<button type="button" class="letter-item" data-day="' + esc(k) + '"><div class="ld">' + dateLabel(k) + '</div>' +
                '<div class="lp">' + esc(clip(lt.body, 80)) + '</div>' + (n ? '<span class="badge">답장 ' + n + '</span>' : '') + '</button>';
        }).join('') : '<p class="empty">아직 받은 편지가 없어요.</p>';
        box.innerHTML = h;
    }
    function renderLetter(day) {
        var box = $('#letters-body'), lt = (S.store.letters || {})[day];
        if (!lt) { S.letterOpen = null; return renderLetters(); }
        var old = $('#reply-input'), keep = old ? old.value : '', focus = old && document.activeElement === old;
        var reps = lt.replies || [];
        var aiCount = reps.filter(function (r) { return r.from === 'ai'; }).length;
        var max = +(S.cfg.max_letter_replies != null && S.cfg.max_letter_replies !== '' ? S.cfg.max_letter_replies : DEF.max_letter_replies);
        var busy = S.replyBusy === day || S.letterBusy === day;
        var h = '<button type="button" class="back" id="letter-back">‹ 편지 목록</button>' +
            '<article class="paper" data-day="' + esc(day) + '"><div class="pd">' + dateLabel(day) + '</div>' +
            '<div class="pbody">' + linkify(lt.body || '') + '</div><div class="psign">— ' + esc(S.cfg.ai_name || 'AI') + '</div></article>';
        h += '<div class="thread">' + reps.map(function (r) {
            return '<div class="rep ' + (r.from === 'me' ? 'me' : 'ai') + '"><div class="rb">' + linkify(r.text) + '</div><div class="rt">' + shortAt(r.at) + '</div></div>';
        }).join('');
        if (busy) h += '<div class="rep ai"><div class="rb typing"><i></i><i></i><i></i></div></div>';
        h += '</div>';
        if (!busy && reps.length && reps[reps.length - 1].from === 'me' && aiCount < max)
            h += '<div class="row-btns"><button type="button" class="btn sm" id="reply-retry">↻ 답글 다시 요청</button></div>';
        if (aiCount >= max) h += '<p class="note">이 편지에는 답글을 더 받을 수 없어요.</p>';
        else h += '<div class="reply-box"><textarea id="reply-input" class="ta" rows="1" placeholder="답장 쓰기"></textarea>' +
            '<button type="button" class="send" id="reply-send"' + (busy ? ' disabled' : '') + '>보내기</button></div>';
        box.innerHTML = h;
        var ni = $('#reply-input');
        if (ni) { ni.value = keep; autosize(ni); if (focus) ni.focus(); }
    }
    function openLetter(day) { S.letterOpen = day; renderLetters(); $('#letters-body').scrollTop = 0; }

    async function sendReply() {
        var day = S.letterOpen, inp = $('#reply-input');
        if (!day || !inp || S.replyBusy) return;
        var text = inp.value.trim();
        if (!text) return;
        inp.value = '';
        var item = { id: uid('r'), from: 'me', text: text, at: stamp() };
        var ok = await mutateChat(function (d) {
            var lt = d.letters[day];
            if (!lt) return;
            lt.replies = lt.replies || [];
            if (!lt.replies.some(function (x) { return x.id === item.id; })) lt.replies.push(item);
        }, '편지 답장');
        if (!ok) { var i2 = $('#reply-input'); if (i2) { i2.value = text; autosize(i2); } return; }
        runReply(day);
    }
    function runReply(day) {
        runJob('reply', { date: day }, function (v) { S.replyBusy = v ? day : null; });
    }
    function letterMenu(day) {
        var lt = (S.store.letters || {})[day];
        if (!lt) return;
        sheet([
            { label: '다시 쓰기', fn: async function () {
                if (S.letterBusy) return;
                if (!(await ask(dateLabel(day) + ' 편지를 새로 쓸까요?\n지금 편지와 답장은 사라져요.', '다시 쓰기'))) return;
                runJob('letter', { date: day, force: 'true' }, function (v) { S.letterBusy = v ? day : null; });
            } },
            { label: '복사', fn: function () { copy(lt.body || ''); } },
            { label: '삭제', danger: true, fn: async function () {
                if (!(await ask(dateLabel(day) + ' 편지를 지울까요?', '삭제', true))) return;
                if (S.letterOpen === day) S.letterOpen = null;
                mutateChat(function (d) { delete d.letters[day]; }, '편지 삭제');
            } }
        ]);
    }

    // ---------------------------------------------------------------- 설정
    var THINK = [['off', '끄기'], ['low', '낮음'], ['medium', '보통'], ['high', '높음']];
    var PROMPTS = [
        ['character', '캐릭터 프롬프트', '성격·관계·말투·배경 등 캐릭터의 모든 것. 통째로 붙여 넣어도 돼요.', '', 10, true],
        ['user', '나에 대해', 'AI가 알아 두면 좋은 내 정보 (선택)', '', 3],
        ['examples', '말투 예시', '이런 식으로 말해 줬으면 하는 예시 (선택)', '', 3],
        ['rules', '절대 규칙', '무슨 일이 있어도 지킬 것 (선택)', '', 3],
        ['chat', '메시지 쓰는 법', '답장 말풍선을 쓰는 방식. 비우면 아래 회색 글이 쓰여요.', '짧은 말풍선 1~3개. 메신저처럼 자연스럽게.', 2],
        ['letter', '편지 쓰는 법', '하루 한 통 편지를 쓰는 방식', '손편지. 500~900자. 오늘 나눈 이야기를 떠올리며.', 2],
        ['reply', '답글 쓰는 법', '편지에 단 내 답장에 답하는 방식', '짧은 추신. 2~5문장.', 2],
        ['photo', '사진 규칙', "AI가 (사진: 설명) 카드를 보내는 규칙. 아예 안 보내게 하려면 '사진은 보내지 마.'", PHOTO_RULE, 3]
    ];
    var NUMS = [   // key, 이름, 설명, 기본, 최소, 최대, 정수
        ['temperature', '창의성', '0~2. 높을수록 다양하고 엉뚱해요.', 0.95, 0, 2, false],
        ['max_bubbles', '말풍선 최대 개수', '답장 한 번에 (1~8)', 4, 1, 8, true],
        ['max_chat_replies_per_day', '하루 답장 한도', '하루에 받을 답장 수', 60, 1, 10000, true],
        ['max_letter_replies', '편지 답글 한도', '편지 한 통에 달리는 답글 수', 5, 0, 100, true],
        ['memory_every', '기억 정리 주기', '메시지 N개마다', 40, 5, 1000, true],
        ['memory_chars', '기억 길이', '글자 수', 600, 100, 5000, true],
        ['history', '읽을 대화 (개)', '최근 N개', 30, 5, 500, true],
        ['history_days', '읽을 대화 (일)', '최근 N일 안', 3, 0.5, 90, false]
    ];
    var NUMS2 = [
        ['nudge_min_hours', '최소 간격 (시간)', '마지막 대화 뒤 적어도', 2, 0.5, 48, false],
        ['nudge_max_hours', '최대 간격 (시간)', '마지막 대화 뒤 늦어도', 7, 0.5, 72, false],
        ['nudge_max_unanswered', '답 없을 때 연속 최대', '내가 답 안 하면 이만큼만 보내고 쉬어요', 3, 1, 20, true],
        ['call_chance', '먼저 거는 전화 비율', '0~1. 0.2 = 먼저 연락 5번 중 1번은 전화', 0.2, 0, 1, false],
        ['call_ring_minutes', '전화 울리는 시간 (분)', '이 안에 안 받으면 부재중', 10, 1, 120, false]
    ];
    function numDef(k) { var all = NUMS.concat(NUMS2); for (var i = 0; i < all.length; i++) if (all[i][0] === k) return all[i]; return null; }

    function F(k, type, label, desc, o) {
        o = o || {};
        var input;
        if (type === 'area' || type === 'lines') input = '<textarea data-k="' + k + '" data-t="' + type + '" rows="' + (o.rows || 3) + '" placeholder="' + esc(o.ph || '') + '" spellcheck="false"></textarea>';
        else if (type === 'think') input = '<select data-k="' + k + '" data-t="think">' + THINK.map(function (t) { return '<option value="' + t[0] + '">' + t[1] + '</option>'; }).join('') + '</select>';
        else if (type === 'bool') input = '<select data-k="' + k + '" data-t="bool"><option value="0">끄기</option><option value="1">켜기</option></select>';
        else if (type === 'num') input = '<input type="number" inputmode="decimal" data-k="' + k + '" data-t="num" placeholder="' + esc(o.ph) + '" step="any">';
        else input = '<input type="text" data-k="' + k + '" data-t="text" placeholder="' + esc(o.ph || '') + '" autocomplete="off" spellcheck="false">';
        return '<div class="f' + (o.big ? ' big' : '') + '" data-f="' + k + '"><label>' + esc(label) + (o.count ? '<span class="count"></span>' : '') + '</label>' +
            (desc ? '<div class="d">' + esc(desc) + '</div>' : '') + input + '</div>';
    }

    function buildSettings() {
        var tz = '';
        try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
        var h = '';
        h += '<div class="card" id="sec-profile"><h2>프로필</h2>' +
            '<div class="photo-row"><div class="avatar lg" id="pf-avatar"></div><div class="btns">' +
            '<button type="button" class="btn sm" id="pf-pick">사진 고르기</button><button type="button" class="btn sm" id="pf-clear">사진 빼기</button>' +
            '<input type="file" id="pf-file" accept="image/*" hidden></div></div>' +
            F('ai_name', 'text', 'AI 이름', '', { ph: 'AI' }) +
            F('user_name', 'text', 'AI가 나를 부를 이름', '', { ph: '나' }) +
            F('timezone', 'text', '시간대', '이 기기 시간대: ' + (tz || '알 수 없음') + ' (둘이 같아야 해요)', { ph: 'Asia/Seoul' }) + '</div>';

        h += '<div class="card" id="sec-theme"><h2>테마</h2><p class="desc">카톡 테마처럼 채팅방을 꾸며요. 테마는 열쇠로 잠가서 저장소에 저장돼요.</p>' +
            '<p class="small" id="th-name"></p><div class="row-btns"><button type="button" class="btn sm" id="th-pick">테마 파일 불러오기</button>' +
            '<button type="button" class="btn sm" id="th-reset">기본 테마로</button></div>' +
            '<input type="file" id="th-file" accept=".json,application/json" hidden></div>';

        h += '<div class="card" id="sec-prompt"><h2>프롬프트</h2><p class="desc"><code>{ai}</code> <code>{user}</code>라고 쓰면 이름으로 바뀌어요. <code>{user}이(가)</code>처럼 쓰면 조사도 맞춰져요.</p>' +
            PROMPTS.map(function (p) { return F('prompt.' + p[0], 'area', p[1], p[2], { ph: p[3], rows: p[4], big: p[5], count: true }); }).join('') + '</div>';

        h += '<div class="card" id="sec-ai"><h2>AI</h2><p class="desc">모델 ID(예: gemini-3.7-flash)를 한 줄에 하나씩 넣으세요. 화면용 이름(띄어쓰기 있는 것) 말고 ID예요. 위에서부터 시도해요.</p>' +
            F('models.main', 'lines', '편지용 모델', '', { rows: 2, ph: '모델 이름' }) +
            F('models.light', 'lines', '메시지용 모델', '메시지·답글·기억 정리에 써요', { rows: 2, ph: '모델 이름' }) +
            '<div class="grid2">' + F('think.chat', 'think', '생각 단계 · 메시지', '') + F('think.letter', 'think', '생각 단계 · 편지', '') + '</div>' +
            '<p class="small">생각 단계가 높을수록 깊지만 느리고 무료 한도를 빨리 써요.</p>' +
            F('one_sentence', 'bool', '한 문장씩 끊기', '말풍선 하나에 한 문장씩') +
            '<div class="grid2">' + NUMS.map(function (n) { return F(n[0], 'num', n[1], n[2], { ph: String(n[3]) }); }).join('') + '</div></div>';

        h += '<div class="card" id="sec-nudge"><h2>먼저 연락 (선톡)</h2><p class="desc">마지막 대화 뒤 최소~최대 간격 사이 아무 때나, 캐릭터가 먼저 메시지를 보내요. ' +
            'GitHub가 30분마다 확인해서 조금 늦어질 수 있어요.</p>' +
            F('nudge', 'bool', '먼저 연락하기', '') +
            '<div class="grid2">' + NUMS2.slice(0, 3).map(function (n) { return F(n[0], 'num', n[1], n[2], { ph: String(n[3]) }); }).join('') + '</div>' +
            F('nudge_quiet', 'text', '조용한 시간', '이 시간엔 먼저 연락하지 않아요. 예: 01:00-08:00 (비우면 언제든)', { ph: '예: 01:00-08:00' }) +
            F('prompt.nudge', 'area', '선톡 쓰는 법', '먼저 연락할 때 쓰는 방식. 비우면 회색 글이 쓰여요.',
                { ph: '지금 시각과 요즘 일에 어울리게, 먼저 연락하는 짧은 말풍선 1~3개. 근황을 묻거나 하던 이야기를 잇거나 생각나서 보낸 것처럼 자연스럽게.', rows: 2, count: true }) +
            '</div>';

        h += '<div class="card" id="sec-calls"><h2>전화</h2><p class="desc">채팅 위 📞로 전화를 걸 수 있어요. 글자로 주고받는 통화예요. ' +
            '"먼저 연락하기"가 켜져 있으면 캐릭터가 가끔 메시지 대신 전화를 걸어요.</p>' +
            F('calls', 'bool', '캐릭터가 먼저 전화 걸기', '') +
            '<div class="grid2">' + NUMS2.slice(3).map(function (n) { return F(n[0], 'num', n[1], n[2], { ph: String(n[3]) }); }).join('') + '</div>' +
            F('prompt.call', 'area', '통화 말투', '전화할 때 말하는 방식. 비우면 회색 글이 쓰여요.',
                { ph: '전화 통화야. 메신저가 아니라 말로 하는 대화라서 짧고 자연스러운 구어체로, 한 번에 1~3문장.', rows: 2, count: true }) +
            '</div>';

        h += '<div class="card" id="sec-notify"><h2>알림</h2><p class="desc">캐릭터가 먼저 연락하면 폰 위 상태창에 알림이 와요. 기기마다 켜야 해요. ' +
            '알림 내용은 이 기기만 풀 수 있게 암호화돼서 가요. 아이폰은 홈 화면에 추가한 앱에서만 켤 수 있어요.</p>' +
            '<p class="small" id="nt-state"></p>' +
            '<div class="row-btns"><button type="button" class="btn sm primary" id="nt-on">이 기기에서 알림 켜기</button>' +
            '<button type="button" class="btn sm" id="nt-off">이 기기 알림 끄기</button>' +
            '<button type="button" class="btn sm" id="nt-test">시험 알림 보내기</button></div>' +
            F('notify_preview', 'bool', '알림에 내용 보이기', '끄면 "새 메시지가 왔어요"만 떠요 (잠금 화면에서 남이 볼 수 있어서)') +
            F('notify_replies', 'bool', '답장 알림도 받기', '내가 보낸 메시지에 답장이 와도 알림') +
            '<details><summary>알림 열쇠</summary><p class="small">알림을 처음 켤 때 알림 열쇠를 만들어요. 열쇠는 GitHub Secret ' +
            '<code>VAPID_PRIVATE_KEY</code>에만 넣어요. 잃어버렸으면 새로 만들고, 모든 기기에서 알림을 다시 켜요.</p>' +
            '<div class="row-btns"><button type="button" class="btn sm" id="nt-newkey">알림 열쇠 새로 만들기</button></div></details></div>';

        h += '<div class="card" id="sec-memory"><h2>기억</h2><p class="desc">AI가 대화하면서 참고하는 짧은 기억이에요. 직접 고쳐도 돼요.</p>' +
            '<p class="small" id="mem-info"></p>' +
            '<textarea class="field" id="mem-text" rows="5" placeholder="(아직 없음)"></textarea>' +
            '<div class="row-btns"><button type="button" class="btn sm primary" id="mem-save" disabled>기억 저장</button>' +
            '<button type="button" class="btn sm" id="mem-run">지금 다시 정리</button></div>' +
            '<details><summary>지난 기억 (<span id="mem-log-count">0</span>)</summary><div class="mem-log" id="mem-log"></div></details></div>';

        h += '<div class="card" id="sec-archive"><h2>보관함</h2><p class="desc">지난달까지의 대화가 달마다 보관돼요. 채팅창에는 최근 90일만 남아요.</p>' +
            '<div class="row-btns"><button type="button" class="btn sm" id="arc-open">보관함 열기</button></div></div>';

        h += '<div class="card" id="sec-device"><h2>이 기기</h2>' +
            '<div class="f"><label>저장소</label><div class="d" id="dv-repo"></div>' +
            '<a class="btn sm" id="dv-actions" target="_blank" rel="noopener">Actions 기록 열기</a></div>' +
            '<div class="f"><label>GitHub 토큰</label><div class="d" id="dv-token"></div>' +
            '<input type="password" id="dv-token-in" class="field" placeholder="새 토큰 붙여넣기" autocomplete="off" spellcheck="false">' +
            '<div class="row-btns"><button type="button" class="btn sm" id="dv-token-ok">토큰 바꾸기</button></div></div>' +
            '<div class="f"><label>열쇠</label><div class="d">잃어버리면 대화를 못 열어요. 다른 기기에도 같은 열쇠를 넣어요.</div>' +
            '<code class="keybox" id="dv-key"></code>' +
            '<div class="row-btns"><button type="button" class="btn sm" id="dv-key-show">보기</button><button type="button" class="btn sm" id="dv-key-copy">복사</button></div>' +
            '<input type="password" id="dv-key-in" class="field" placeholder="다른 열쇠 붙여넣기" autocomplete="off" spellcheck="false" style="margin-top:10px">' +
            '<div class="row-btns"><button type="button" class="btn sm" id="dv-key-ok">열쇠 바꾸기</button></div></div>' +
            '<div class="f"><label>비밀번호 잠금</label><div class="d" id="dv-lock"></div>' +
            '<div class="row-btns"><button type="button" class="btn sm" id="dv-remember"></button><button type="button" class="btn sm" id="dv-logout">로그아웃</button></div>' +
            '<input type="password" id="dv-pw1" class="field" placeholder="새 비밀번호 (6자 이상)" autocomplete="new-password" style="margin-top:10px">' +
            '<input type="password" id="dv-pw2" class="field" placeholder="새 비밀번호 한 번 더" autocomplete="new-password" style="margin-top:8px">' +
            '<div class="row-btns"><button type="button" class="btn sm" id="dv-pw-ok">비밀번호 바꾸기</button></div></div>' +
            '<div class="f"><label>이 기기에서 모두 지우기</label><div class="d">토큰·열쇠·비밀번호·테마를 이 브라우저에서 지워요. 저장소의 대화는 그대로예요. 다시 쓰려면 토큰과 열쇠를 새로 넣어요.</div>' +
            '<div class="row-btns"><button type="button" class="btn sm danger" id="dv-wipe">모두 지우기</button></div></div></div>';

        $('#settings-body').innerHTML = h;
    }

    function getPath(o, k) { return k.split('.').reduce(function (a, p) { return a == null ? undefined : a[p]; }, o); }
    function setPath(o, k, v) {
        var ps = k.split('.'), a = o;
        for (var i = 0; i < ps.length - 1; i++) { if (!a[ps[i]] || typeof a[ps[i]] !== 'object') a[ps[i]] = {}; a = a[ps[i]]; }
        if (v === undefined) delete a[ps[ps.length - 1]]; else a[ps[ps.length - 1]] = v;
    }
    var BOOL_DEF = { calls: true };
    function toInput(t, v, k) {
        if (t === 'bool' && v == null && k in BOOL_DEF) v = BOOL_DEF[k];
        if (t === 'lines') return Array.isArray(v) ? v.join('\n') : (v || '');
        if (t === 'num') return v == null || v === '' ? '' : String(v);
        if (t === 'think') return ['off', 'low', 'medium', 'high'].indexOf(v) >= 0 ? v : 'high';
        if (t === 'bool') return v ? '1' : '0';
        return v == null ? '' : String(v);
    }
    function fromInput(t, s) {
        if (t === 'lines') return s.split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
        if (t === 'num') return s.trim() === '' ? undefined : Number(s);
        if (t === 'bool') return s === '1';
        if (t === 'think') return s;
        return s.trim() === '' ? undefined : s.trim();
    }
    function countOf(el) {
        var c = el.closest('.f') && $('.count', el.closest('.f'));
        if (c) c.textContent = el.value.length ? el.value.length.toLocaleString() + '자' : '';
    }
    function fillSettings() {
        $$('#settings-body [data-k]').forEach(function (el) {
            var v = toInput(el.dataset.t, getPath(S.cfg, el.dataset.k), el.dataset.k);
            el.value = v; el.dataset.init = v;
            el.closest('.f').classList.remove('dirty');
            countOf(el);
        });
        S.dirty = {}; S.newPhoto = null;
        paintProfilePhoto();
        updateSavebar();
        sizeSettings();
        renderDevice();
        renderMemory();
    }
    function sizeSettings() { $$('#settings-body textarea').forEach(autosize); }
    function markDirty(el) {
        var k = el.dataset.k;
        if (el.value !== el.dataset.init) S.dirty[k] = true; else delete S.dirty[k];
        el.closest('.f').classList.toggle('dirty', !!S.dirty[k]);
        updateSavebar();
    }
    function updateSavebar() { $('#savebar').hidden = !(S.tab === 'settings' && Object.keys(S.dirty).length); }
    async function paintProfilePhoto() {
        var el = $('#pf-avatar');
        if (!el) return;
        var p = S.newPhoto !== null ? S.newPhoto : S.cfg.ai_photo, url = '';
        if (p) { try { url = await Core.imageURL(p); } catch (e) {} }
        if (!url && S.newPhoto !== '') url = themeAvatar();
        if (url) { el.style.backgroundImage = 'url("' + url + '")'; el.textContent = ''; }
        else { el.style.backgroundImage = ''; el.textContent = initial(); }
    }
    async function pickProfile(file) {
        toast('사진 올리는 중…', 60000);
        try {
            var up = await Core.uploadImage(file, 'profile');
            S.newPhoto = up.path; S.dirty.ai_photo = true;
            await paintProfilePhoto(); updateSavebar();
            toast('저장을 누르면 바뀌어요');
        } catch (e) { handleErr(e); }
    }

    async function saveSettings() {
        var ch = {}, bad = null;
        Object.keys(S.dirty).forEach(function (k) {
            if (k === 'ai_photo') { ch.ai_photo = S.newPhoto || undefined; return; }
            var el = $('#settings-body [data-k="' + k + '"]');
            var v = fromInput(el.dataset.t, el.value);
            var n = numDef(k);
            if (n && v !== undefined) {
                if (!isFinite(v) || v < n[4] || v > n[5]) bad = bad || n[1] + ' 값은 ' + n[4] + '~' + n[5] + ' 사이로 넣어 주세요';
                else if (n[6]) v = Math.round(v);
            }
            ch[k] = v;
        });
        if (bad) { toast(bad, 3000); return; }
        if (ch.nudge_quiet && !/^\s*\d{1,2}(:\d{2})?\s*[-~]\s*\d{1,2}(:\d{2})?\s*$/.test(ch.nudge_quiet)) { toast('조용한 시간은 01:00-08:00 처럼 넣어 주세요', 3000); return; }
        if (ch.timezone) { try { Intl.DateTimeFormat('en', { timeZone: ch.timezone }); } catch (e) { toast('시간대 이름이 틀렸어요 (예: Asia/Seoul)', 3000); return; } }
        var btn = $('#btn-save');
        btn.disabled = true; btn.textContent = '저장 중…';
        try {
            var d = await Core.modifyJSON(CONFIG, {}, function (d) {
                d = d || {};
                Object.keys(ch).forEach(function (k) { setPath(d, k, ch[k]); });
                return d;
            }, '설정');
            S.cfg = d; S.cfgExists = true;
            fillSettings(); updateHeader(); loadAvatar(); render();
            toast('저장했어요');
            var tz = '';
            try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) {}
            if (tz && (S.cfg.timezone || 'Asia/Seoul') !== tz) setTimeout(function () { toast('설정 시간대와 기기 시간대가 달라요. 같게 맞춰 주세요', 3500); }, 2100);
        } catch (e) { handleErr(e); }
        btn.disabled = false; btn.textContent = '저장';
    }

    // 기억
    function nextMem() {
        var m = S.store.memory || {}, up = m.upto || '';
        var every = +(S.cfg.memory_every || DEF.memory_every);
        var n = messages().filter(function (r) { return r.at > up && !(r.from === 'me' && !r.img && !stripOOC(r.text)); }).length;
        return Math.max(0, every - n);
    }
    function renderMemory() {
        var ta = $('#mem-text');
        if (!ta) return;
        var m = S.store.memory || {};
        if (document.activeElement !== ta && !S.memDirty) { ta.value = m.summary || ''; autosize(ta); }
        $('#mem-info').textContent = (m.at ? '마지막 정리 ' + shortAt(m.at) + (m.edited ? ' · 직접 고침' : '') + ' · ' : '') + '다음 정리까지 메시지 ' + nextMem() + '개';
        $('#mem-save').disabled = !S.memDirty;
        var run = $('#mem-run');
        run.disabled = S.memBusy; run.textContent = S.memBusy ? '정리하는 중…' : '지금 다시 정리';
        var log = (S.store.memory_log || []).slice().reverse();
        $('#mem-log-count').textContent = log.length;
        $('#mem-log').innerHTML = log.length ? log.map(function (x) {
            return '<div class="item"><div class="small">' + esc(shortAt(x.at || x.upto || '')) + '</div>' + esc(x.summary || '') + '</div>';
        }).join('') : '<p class="small">아직 없어요.</p>';
    }
    async function saveMemory() {
        var v = $('#mem-text').value.trim();
        var btn = $('#mem-save'); btn.disabled = true;
        var ok = await mutateChat(function (d) {
            d.memory = Object.assign({}, d.memory || {}, { summary: v, edited: true, at: stamp() });
        }, '기억 수정');
        if (ok) { S.memDirty = false; renderMemory(); toast('기억을 저장했어요'); }
        else btn.disabled = false;
    }
    function runMemory() {
        if (needConfig() || S.memBusy) return;
        if (S.memDirty) { toast('고친 기억을 먼저 저장해 주세요'); return; }
        runJob('memory', {}, function (v) { S.memBusy = v; }).then(function (r) { if (r === 'success') toast('기억을 다시 정리했어요'); });
    }

    // 보관함
    async function openArchive() {
        var body = panel('보관함', '<p class="small">불러오는 중…</p>');
        var files = [];
        try { files = await Core.api('/contents/data/archive?ref=main'); }
        catch (e) { if (e.status !== 404) { handleErr(e); closePanel(); return; } }
        var months = (Array.isArray(files) ? files : []).map(function (f) { var m = /^chat-(\d{4}-\d{2})\.json$/.exec(f.name); return m && m[1]; })
            .filter(Boolean).sort().reverse();
        body.innerHTML = months.length ? '<div class="months">' + months.map(function (m) {
            return '<button type="button" class="btn sm" data-month="' + m + '">' + (+m.slice(0, 4)) + '년 ' + (+m.slice(5)) + '월</button>';
        }).join('') + '</div><div id="arc-view"></div>' : '<p class="empty">아직 보관된 달이 없어요.<br>달이 바뀌면 지난달 대화가 여기 쌓여요.</p>';
    }
    async function openMonth(m) {
        var v = $('#arc-view');
        if (!v) return;
        v.innerHTML = '<p class="small" style="margin-top:12px">불러오는 중…</p>';
        try {
            var r = await Core.readJSON('data/archive/chat-' + m + '.json', { chat: [] });
            var rows = ((r.data && r.data.chat) || []).slice().sort(cmpAt);
            v.innerHTML = rows.length ? '<div class="ro">' + msgsHTML(rows) + '</div>' : '<p class="empty">비어 있어요.</p>';
            hydrate(v);
        } catch (e) { handleErr(e); v.innerHTML = ''; }
    }

    // 이 기기
    function renderDevice() {
        if (!$('#dv-repo')) return;
        $('#dv-repo').textContent = Core.repo();
        $('#dv-actions').href = 'https://github.com/' + Core.repo() + '/actions';
        var t = Core.token();
        $('#dv-token').textContent = t ? '이 기기에 저장됨 (끝자리 …' + t.slice(-4) + ')' : '없음';
        var k = $('#dv-key');
        k.dataset.shown = '';
        k.textContent = Core.keyText() ? '••••••••••••••••••••' : '없음';
        $('#dv-key-show').textContent = '보기';
        $('#dv-lock').textContent = S.remember
            ? '이 브라우저는 로그인 유지 중이에요. 비밀번호 없이 열려요.'
            : '사이트를 새로 열 때마다 비밀번호를 물어요.';
        $('#dv-remember').textContent = S.remember ? '로그인 유지 끄기' : '로그인 유지 켜기';
    }
    async function changeToken() {
        var inp = $('#dv-token-in'), v = inp.value.trim();
        if (!v) return;
        var old = Core.token();
        Core.token(v);
        try { await Core.api(''); }
        catch (e) { Core.token(old); toast(e.status === 401 ? '토큰이 맞지 않아요' : '이 토큰으로 저장소를 열지 못했어요', 3000); return; }
        if (!(await resealLock())) { Core.token(old); return; }
        inp.value = ''; renderDevice(); toast('토큰을 바꿨어요');
    }
    async function changeKey() {
        var inp = $('#dv-key-in'), v = inp.value.replace(/\s+/g, '');
        if (!v) return;
        if (!(await ask('열쇠를 바꿀까요?\n저장소에 넣은 VAULT_KEY와 같은 열쇠여야 대화를 열 수 있어요.', '바꾸기'))) return;
        var old = Core.keyText();
        Core.keyText(v);
        try {
            await Core.readJSON(CONFIG, null);
            if (!(await resealLock())) { Core.keyText(old); return; }
            inp.value = ''; renderDevice(); toast('열쇠를 바꿨어요');
            loadAll();
        } catch (e) {
            Core.keyText(old);
            toast(e.code === 'badkey' ? '이 열쇠로는 열리지 않아요' : ((e && e.message) || '확인하지 못했어요'), 3000);
        }
    }

    // ---------------------------------------------------------------- 전화 (글자로 주고받는 통화 · 대답은 GitHub Actions 가 만듦)
    function calls() { return S.store.calls || []; }
    function findCall(id) { var a = calls(); for (var i = 0; i < a.length; i++) if (a[i].id === id) return a[i]; return null; }
    function callSecs(c) {
        if (!c || !c.started) return 0;
        var end = c.ended ? new Date(c.ended) : new Date();
        return Math.max(0, Math.round((end - new Date(c.started)) / 1000));
    }
    function fmtDur(x) {
        x = Math.round(x || 0);
        var h = Math.floor(x / 3600), m = Math.floor(x % 3600 / 60), sec = x % 60, p = function (n) { return String(n).padStart(2, '0'); };
        return h ? h + ':' + p(m) + ':' + p(sec) : p(m) + ':' + p(sec);
    }
    function callLabel(k, inChat) {          // k: { status, dur } 또는 통화 자체
        var st = k.status, d = k.dur != null ? k.dur : callSecs(k);
        if (st === 'ended') return (inChat ? '음성통화 ' : '') + fmtDur(d);
        if (st === 'missed') return '부재중 전화';
        if (st === 'declined') return inChat ? '거절한 전화' : '거절';
        if (st === 'canceled') return inChat ? '취소된 전화' : '취소';
        if (st === 'active') return '통화 중';
        return '연결 중';
    }
    function callRecord(c) {
        var r = { id: 'k' + c.id, from: c.dir === 'in' ? 'ai' : 'me', text: '', at: c.ended || c.at, call: { id: c.id, status: c.status, dur: callSecs(c) } };
        if (c.dir === 'in') r.nudge = true;
        return r;
    }
    function addRecord(d, c) { if (!d.chat.some(function (x) { return x.id === 'k' + c.id; })) d.chat.push(callRecord(c)); }
    function mutateCall(id, fn, msg) {
        return mutateChat(function (d) {
            var c = (d.calls || []).find(function (x) { return x.id === id; });
            if (c) fn(c, d);
        }, msg);
    }

    async function startCall() {
        if (needConfig()) return;
        var live = calls().find(function (c) { return c.status === 'active' || c.status === 'ringing'; });
        if (live) { openCall(live.id); return; }
        var c = { id: uid('c'), dir: 'out', status: 'ringing', at: stamp(), lines: [] };
        S.callOpen = c.id;
        S.callSave = mutateChat(function (d) { if (!d.calls.some(function (x) { return x.id === c.id; })) d.calls.push(c); }, '전화 걸기');
        if (await S.callSave) runCallAI(); else closeCall();
    }
    async function runCallAI() {
        clearTimeout(S.callTimer); S.callTimer = null;
        if (S.callBusy) { S.callAgain = true; return; }
        S.callBusy = true; renderCall();
        try { await S.callSave; } catch (e) {}
        var old = S.store.updated_at, res;
        try { res = await Core.runAI('call'); } catch (e) { handleErr(e); res = 'error'; }
        if (res === 'success') {
            try { adopt(await Core.reloadUntilChanged(CHAT, FB(), old, 4)); } catch (e) { handleErr(e); }
        } else {
            if (res !== 'error') toast('대답을 못 받았어요. GitHub → Actions → ai 기록을 확인해 주세요', 4000);
            await reload(true);
        }
        S.callBusy = false;
        render();
        if (S.callAgain) { S.callAgain = false; runCallAI(); }
    }
    function sendCallLine() {
        var inp = $('#call-input'), c = findCall(S.callOpen);
        if (!inp || !c || c.status !== 'active') return;
        var text = inp.value.trim();
        if (!text) return;
        inp.value = ''; autosize(inp);
        var line = { id: uid('l'), from: 'me', text: text, at: stamp() };
        S.callSave = mutateCall(c.id, function (x) {
            if (x.status !== 'active') return;
            x.lines = x.lines || [];
            if (!x.lines.some(function (l) { return l.id === line.id; })) x.lines.push(line);
        }, '통화');
        clearTimeout(S.callTimer);
        S.callTimer = setTimeout(runCallAI, 2500);       // 이어서 더 말하면 한 번에 대답
        renderCall(true);
    }
    async function hangUp() {
        var c = findCall(S.callOpen);
        if (!c) { closeCall(); return; }
        clearTimeout(S.callTimer);
        await mutateCall(c.id, function (x, d) {
            if (x.status !== 'ringing' && x.status !== 'active') return;
            x.status = x.status === 'ringing' ? (x.dir === 'out' ? 'canceled' : 'declined') : 'ended';
            x.ended = stamp();
            addRecord(d, x);
        }, '전화 끊기');
        var closing = S.callOpen;
        setTimeout(function () { var k = findCall(closing); if (S.callOpen === closing && (!k || (k.status !== 'active' && k.status !== 'ringing'))) closeCall(); }, 1500);
    }
    async function acceptCall() {
        var c = findCall(S.callOpen);
        if (!c || c.status !== 'ringing') return;
        var ok = await mutateCall(c.id, function (x) {
            if (x.status !== 'ringing') return;
            x.status = 'active'; x.started = stamp();
            (x.lines || []).forEach(function (l) { if (l.from === 'ai' && l.at < x.started) l.at = x.started; });
        }, '전화 받기');
        var k = findCall(c.id);
        if (ok && k && k.status === 'active' && !(k.lines || []).length) runCallAI();
    }
    function checkCalls() {                  // 열 때: 울리는 전화는 받기 화면, 시간 지난 전화는 부재중으로
        var now = new Date();
        calls().forEach(function (c) {
            if (c.status === 'ringing' && c.dir === 'in' && c.expires && new Date(c.expires) < now && !S.callMissing[c.id]) {
                S.callMissing[c.id] = 1;
                mutateCall(c.id, function (x, d) {
                    if (x.status !== 'ringing') return;
                    x.status = 'missed'; x.ended = x.expires || stamp(); addRecord(d, x);
                }, '부재중 전화');
            }
        });
        var ring = calls().find(function (c) { return c.status === 'ringing' && c.dir === 'in' && (!c.expires || new Date(c.expires) >= now); });
        if (ring && !S.callOpen && !S.callSeen[ring.id] && !$('#app').hidden) { S.callSeen[ring.id] = 1; openCall(ring.id); }
    }
    function openCall(id) { S.callOpen = id; renderCall(true); }
    function closeCall() { S.callOpen = null; renderCall(); }

    function callStateText(c) {
        if (!c) return '';
        if (c.status === 'ringing') return c.dir === 'out' ? '연결 중…' : '전화가 왔어요';
        if (c.status === 'active') return fmtDur(callSecs(c));
        if (c.status === 'ended') return '통화 종료 · ' + fmtDur(callSecs(c));
        return callLabel(c);
    }
    function renderCall(toBottom) {
        var el = $('#call');
        if (!el) return;
        var c = S.callOpen && findCall(S.callOpen);
        if (!c) {
            el.hidden = true; el.innerHTML = '';
            clearInterval(S.callTick); S.callTick = null;
            return;
        }
        var old = $('#call-input'), keep = old ? old.value : '', focus = old && document.activeElement === old;
        var oldList = $('#call-lines'), stick = !oldList || toBottom || oldList.scrollHeight - oldList.scrollTop - oldList.clientHeight < 60;
        var name = S.cfg.ai_name || 'AI';
        var show = c.status === 'ringing' && c.dir === 'in' ? [] : (c.lines || []);
        var lines = show.map(function (l) {
            return '<div class="cl ' + (l.from === 'me' ? 'me' : 'ai') + '">' + esc(l.text) + '</div>';
        }).join('');
        var waiting = S.callBusy && (c.status === 'active' || (c.status === 'ringing' && c.dir === 'out'));
        if (waiting && c.status === 'active') lines += '<div class="cl ai dots"><i></i><i></i><i></i></div>';
        var foot;
        if (c.status === 'ringing' && c.dir === 'in')
            foot = '<div class="call-btns two"><button type="button" class="cbtn red" id="call-decline" aria-label="거절">' + PHONE_DOWN + '<span>거절</span></button>' +
                '<button type="button" class="cbtn green" id="call-accept" aria-label="받기">' + PHONE_UP + '<span>받기</span></button></div>';
        else if (c.status === 'active' || c.status === 'ringing')
            foot = (c.status === 'active' ? '<div class="call-input-row"><textarea id="call-input" rows="1" placeholder="할 말 입력"></textarea>' +
                '<button type="button" id="call-send" aria-label="보내기">↑</button></div>' : '') +
                '<div class="call-btns"><button type="button" class="cbtn red" id="call-hang" aria-label="끊기">' + PHONE_DOWN + '</button></div>';
        else
            foot = '<div class="call-btns"><button type="button" class="btn wide" id="call-close">닫기</button></div>';
        el.innerHTML = '<div class="call-box"><div class="call-head"><div class="avatar xl" data-avatar></div>' +
            '<div class="call-name">' + esc(name) + '</div><div class="call-state" id="call-state">' + esc(callStateText(c)) + '</div></div>' +
            '<div class="call-lines" id="call-lines">' + lines + '</div><div class="call-foot">' + foot + '</div></div>';
        el.hidden = false;
        paintAvatars(el);
        var list = $('#call-lines');
        if (stick) list.scrollTop = list.scrollHeight;
        var ni = $('#call-input');
        if (ni) { ni.value = keep; autosize(ni); if (focus) ni.focus(); }
        clearInterval(S.callTick); S.callTick = null;
        if (c.status === 'active') S.callTick = setInterval(function () {
            var k = findCall(S.callOpen), st = $('#call-state');
            if (k && st) st.textContent = callStateText(k);
        }, 1000);
    }
    var PHONE_UP = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6.6 3.5h2.6l1.4 4.1-2 1.4a11 11 0 0 0 6.4 6.4l1.4-2 4.1 1.4v2.6a2 2 0 0 1-2.2 2A16.8 16.8 0 0 1 4.6 5.7a2 2 0 0 1 2-2.2z"/></svg>';
    var PHONE_DOWN = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 9c-3.4 0-6.6 1-9.2 2.8-.6.4-.8 1.2-.4 1.8l1.6 2.3c.4.5 1.1.7 1.7.4l2.7-1.3c.5-.2.8-.7.7-1.3l-.2-1.7c1-.3 2-.4 3.1-.4s2.1.1 3.1.4l-.2 1.7c-.1.6.2 1.1.7 1.3l2.7 1.3c.6.3 1.3.1 1.7-.4l1.6-2.3c.4-.6.2-1.4-.4-1.8C18.6 10 15.4 9 12 9z"/></svg>';

    // 연락처 · 통화 기록
    function openContact() {
        var name = S.cfg.ai_name || 'AI';
        var list = calls().slice().sort(function (a, b) { return a.at < b.at ? 1 : -1; });
        var days = {}, order = [];
        list.forEach(function (c) { var d = c.at.slice(0, 10); if (!days[d]) { days[d] = []; order.push(d); } days[d].push(c); });
        var log = order.length ? order.map(function (d) {
            var a = d.split('-').map(Number);
            return '<div class="c-day">' + a[1] + '월 ' + a[2] + '일 (' + WEEK[new Date(a[0], a[1] - 1, a[2]).getDay()] + ')</div>' +
                days[d].map(function (c) {
                    var missed = c.status === 'missed', inc = c.dir === 'in';
                    var sub = missed ? '부재중' : c.status === 'ended' ? (inc ? '수신' : '발신') + ' · ' + fmtDur(callSecs(c))
                        : c.status === 'active' ? '통화 중' : c.status === 'ringing' ? (inc ? '전화 오는 중' : '거는 중') : callLabel(c);
                    return '<button type="button" class="c-item' + (missed ? ' missed' : '') + '" data-callview="' + esc(c.id) + '">' +
                        '<span class="c-arrow">' + (inc ? '↙' : '↗') + '</span><span class="c-main"><b>' + esc(name) + '</b><small>' + esc(sub) + '</small></span>' +
                        '<span class="c-time">' + timeLabel(c.at) + '</span></button>';
                }).join('');
        }).join('') : '<p class="empty">아직 통화 기록이 없어요.</p>';
        var body = panel('', '<div class="contact"><div class="avatar xl" data-avatar></div><div class="c-name">' + esc(name) + '</div>' +
            '<div class="c-btns"><button type="button" data-act="call">' + PHONE_UP + '<span>전화</span></button>' +
            '<button type="button" data-act="msg"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"><path d="M12 4c4.97 0 9 3.13 9 7s-4.03 7-9 7c-.9 0-1.77-.1-2.6-.3L5 19.5l1.2-3.4C4.2 14.8 3 13 3 11c0-3.87 4.03-7 9-7z"/></svg><span>메시지</span></button></div>' +
            '<div class="c-title">통화 기록</div>' + log + '</div>');
        paintAvatars(body);
    }

    // ---------------------------------------------------------------- 폰 알림 (웹 푸시)
    //   구독 정보는 data/push.json 에 암호화 저장 → GitHub Actions 가 VAULT_KEY 로 풀어서 알림을 보냄
    function pushSupported() { return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window; }
    function b64url(u8) { return Core.b64(u8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
    function deviceId() {
        var id = lsGet('device_id');
        if (!id) { id = uid('d'); lsSet('device_id', id); }
        return id;
    }
    async function pushSub() {
        if (!pushSupported()) return null;
        var reg = await navigator.serviceWorker.getRegistration();
        return reg ? reg.pushManager.getSubscription() : null;
    }
    async function renderNotify() {
        var el = $('#nt-state');
        if (!el) return;
        if (!pushSupported()) { el.textContent = '이 브라우저는 알림을 지원하지 않아요. (아이폰은 홈 화면에 추가한 앱에서 열어 주세요)'; return; }
        var sub = null; try { sub = await pushSub(); } catch (e) {}
        el.textContent = Notification.permission === 'denied' ? '알림이 막혀 있어요. 브라우저 설정 → 사이트 권한에서 이 사이트 알림을 허용해 주세요.'
            : sub ? '이 기기: 알림 켜짐 ✅' : '이 기기: 알림 꺼짐';
    }
    async function makeVapid() {
        var kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
        var pub = b64url(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)));
        var priv = (await crypto.subtle.exportKey('jwk', kp.privateKey)).d;
        var ok = await modal({
            title: '알림 열쇠를 GitHub에 넣어 주세요',
            text: '아래 알림 열쇠를 저장소 Settings → Secrets and variables → Actions → New repository secret 에 이름 VAPID_PRIVATE_KEY 로 넣어 주세요.\n' +
                '이 열쇠는 지금 한 번만 보여요.\n\n' + priv,
            ok: '복사하고 계속', cancel: '취소'
        });
        if (!ok) return '';
        copy(priv);
        await Core.modifyJSON(CONFIG, {}, function (d) { d = d || {}; d.vapid_public = pub; return d; }, '설정');
        S.cfg.vapid_public = pub;
        return pub;
    }
    async function saveSub(sub) {
        var j = sub.toJSON(), id = deviceId();
        await Core.modifyJSON(PUSH, { subs: [] }, function (d) {
            d = d || {}; d.subs = (d.subs || []).filter(function (x) { return x.endpoint !== j.endpoint && x.id !== id; });
            d.subs.push({ id: id, endpoint: j.endpoint, keys: j.keys, ua: navigator.userAgent.slice(0, 120), at: stamp() });
            return d;
        }, '알림 기기');
        lsSet('push_endpoint', j.endpoint);
    }
    async function enableNotify(newKey) {
        if (!pushSupported()) { toast('이 브라우저는 알림을 지원하지 않아요. 아이폰은 홈 화면에 추가한 앱에서 켜 주세요', 4000); return; }
        if (needConfig()) return;
        var perm = await Notification.requestPermission();
        if (perm !== 'granted') { toast('알림 권한을 허용해 주세요', 3000); renderNotify(); return; }
        try {
            var reg = await navigator.serviceWorker.register('sw.js');
            await navigator.serviceWorker.ready;
            var pub = S.cfg.vapid_public;
            if (!pub || newKey) { pub = await makeVapid(); if (!pub) return; }
            var sub = await reg.pushManager.getSubscription();
            if (sub && (newKey || b64url(new Uint8Array(sub.options.applicationServerKey || new ArrayBuffer(0))) !== pub)) { await sub.unsubscribe(); sub = null; }
            if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Core.unb64(pub) });
            toast('알림을 켜는 중…', 60000);
            await saveSub(sub);
            cacheNotifyIcon();
            toast('이 기기에서 알림을 켰어요. 시험 알림을 보내 보세요', 3000);
        } catch (e) { toast('알림을 켜지 못했어요: ' + (e.message || e), 4000); }
        renderNotify();
    }
    async function disableNotify() {
        try {
            var sub = await pushSub();
            if (sub) await sub.unsubscribe();
            var id = deviceId();
            await Core.modifyJSON(PUSH, { subs: [] }, function (d) {
                d = d || {}; d.subs = (d.subs || []).filter(function (x) { return x.id !== id; }); return d;
            }, '알림 기기');
            lsSet('push_endpoint', '');
            toast('이 기기 알림을 껐어요');
        } catch (e) { handleErr(e); }
        renderNotify();
    }
    async function testNotify() {
        if (needConfig()) return;
        var btn = $('#nt-test'); btn.disabled = true; btn.textContent = '보내는 중…';
        var res;
        try { res = await Core.runAI('ping'); } catch (e) { handleErr(e); }
        btn.disabled = false; btn.textContent = '시험 알림 보내기';
        if (res === 'success') toast('시험 알림을 보냈어요. 안 오면 VAPID_PRIVATE_KEY Secret을 확인해 주세요', 4000);
        else if (res) toast('보내지 못했어요. GitHub → Actions → ai 기록을 확인해 주세요', 4000);
    }
    async function refreshPush() {          // 열 때마다: 구독 주소가 바뀌었으면 다시 저장
        if (!pushSupported() || Notification.permission !== 'granted') return;
        try {
            var sub = await pushSub();
            if (sub && sub.endpoint !== lsGet('push_endpoint')) await saveSub(sub);
        } catch (e) {}
    }

    // ---------------------------------------------------------------- 비밀번호 잠금
    //   'lock_v1' = 비밀번호로 잠근 { 토큰, 열쇠 } (PBKDF2-SHA256 60만 번 → AES-256-GCM). 이 브라우저에만 있고 저장소엔 안 올라감
    //   로그인 유지 켜짐: 토큰·열쇠를 브라우저에 그대로 둬서 비밀번호 없이 열림 / 꺼짐: 메모리에만 (새로 열면 비밀번호)
    var LOCK = 'lock_v1', ITER = 600000;
    function lsGet(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
    function lsSet(k, v) { try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch (e) {} }
    async function pwKey(pw, salt, iter) {
        var base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveKey']);
        return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: salt, iterations: iter || ITER, hash: 'SHA-256' }, base,
            { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    }
    async function sealLock(key, salt) {
        var iv = crypto.getRandomValues(new Uint8Array(12));
        var data = new TextEncoder().encode(JSON.stringify({ t: Core.token(), k: Core.keyText() }));
        var ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, data));
        lsSet(LOCK, JSON.stringify({ v: 1, iter: ITER, salt: Core.b64(salt), iv: Core.b64(iv), ct: Core.b64(ct) }));
    }
    async function openLock(pw) {           // 틀리면 에러
        var L = JSON.parse(lsGet(LOCK));
        var salt = Core.unb64(L.salt), key = await pwKey(pw, salt, L.iter);
        var pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Core.unb64(L.iv) }, key, Core.unb64(L.ct));
        S.lockKey = key; S.lockSalt = salt;
        return JSON.parse(new TextDecoder().decode(pt));
    }
    async function newLock(pw) {
        var salt = crypto.getRandomValues(new Uint8Array(16));
        var key = await pwKey(pw, salt);
        await sealLock(key, salt);
        S.lockKey = key; S.lockSalt = salt;
    }
    async function resealLock() {           // 토큰·열쇠가 바뀌면 잠금 사본도 새로
        if (!lsGet(LOCK)) return true;
        if (!S.lockKey) {
            var pw = await modal({ title: '비밀번호 확인', text: '바뀐 내용을 잠그려면 이 사이트 비밀번호가 필요해요.', input: '', password: true, ok: '확인' });
            if (pw === null) return false;
            var keep = { t: Core.token(), k: Core.keyText() };
            try { await openLock(pw); } catch (e) { toast('비밀번호가 맞지 않아요', 3000); return false; }
            Core.token(keep.t); Core.keyText(keep.k);
        }
        await sealLock(S.lockKey, S.lockSalt);
        return true;
    }
    function setRemember(on) {              // 로그인 유지 켜기/끄기
        var t = Core.token(), k = Core.keyText();
        Core.memoryOnly(false);
        if (on) { Core.token(t); Core.keyText(k); }
        else {
            Core.token(''); Core.keyText(''); lsSet('theme_cache', '');
            Core.memoryOnly(true); Core.token(t); Core.keyText(k);
        }
        S.remember = !!on;
        if (on && S.theme) themeCache(JSON.stringify(S.theme));
    }
    function wipeDevice() {
        Core.memoryOnly(false);
        Core.token(''); Core.keyText('');
        ['theme_cache', LOCK].forEach(function (k) { lsSet(k, ''); });
        try { if ('caches' in window) caches.delete(NOTIFY_CACHE); } catch (e) {}
        Core.memoryOnly(true);
        S.remember = false; S.lockKey = null; S.lockSalt = null;
    }
    function lockShow(mode) {
        S.lockMode = mode;
        $('#app').hidden = true; $('#setup').hidden = true; $('#lock').hidden = false;
        var create = mode === 'create';
        $('#lk-title').textContent = create ? '비밀번호 정하기' : '잠겨 있어요';
        $('#lk-hint').textContent = create
            ? '이 사이트를 열 때 쓸 비밀번호를 정해요. 이 브라우저에만 저장돼요. (6자 이상, 길수록 안전해요)'
            : '비밀번호를 넣으면 열려요.';
        $('#lk-pw2').hidden = !create;
        $('#lk-pw').autocomplete = create ? 'new-password' : 'current-password';
        $('#lk-ok').textContent = create ? '정하고 시작하기' : '열기';
        $('#lk-forgot').hidden = create;
        $('#lk-err').textContent = '';
        $('#lk-pw').value = ''; $('#lk-pw2').value = '';
        setTimeout(function () { $('#lk-pw').focus(); }, 50);
    }
    async function lockSubmit() {
        var pw = $('#lk-pw').value, err = $('#lk-err'), btn = $('#lk-ok'), remember = $('#lk-remember').checked;
        err.textContent = '';
        if (!pw) { err.textContent = '비밀번호를 넣어 주세요.'; return; }
        btn.disabled = true; var label = btn.textContent; btn.textContent = '확인 중…';
        try {
            if (S.lockMode === 'create') {
                if (pw.length < 6) throw new Error('6자 이상으로 정해 주세요.');
                if (pw !== $('#lk-pw2').value) throw new Error('두 비밀번호가 달라요.');
                await newLock(pw);
            } else {
                var d;
                try { d = await openLock(pw); } catch (e) { throw new Error('비밀번호가 맞지 않아요.'); }
                Core.memoryOnly(true); Core.token(d.t); Core.keyText(d.k);
            }
            setRemember(remember);
            enterApp();
        } catch (e) { err.textContent = e.message; }
        btn.disabled = false; btn.textContent = label;
    }
    function enterApp() {
        $('#lock').hidden = true; $('#setup').hidden = true;
        $('#lk-pw').value = ''; $('#lk-pw2').value = '';
        appShow();
        if (S.remember) { try { var c = themeCache(); if (c) applyTheme(JSON.parse(c)); } catch (e) {} }
        show('chat');
        renderThemeInfo();
        loadAll();
    }

    // ---------------------------------------------------------------- 탭
    function show(tab) {
        S.tab = tab;
        ['chat', 'letters', 'settings'].forEach(function (t) { $('#tab-' + t).hidden = t !== tab; });
        $$('.tabbar button').forEach(function (b) { b.classList.toggle('on', b.dataset.tab === tab); });
        if (tab === 'settings') { sizeSettings(); renderMemory(); renderDevice(); renderNotify(); }
        if (tab === 'letters') renderLetters();
        if (tab === 'chat') { var a = $('#input'); autosize(a); }
        updateSavebar();
    }

    // ---------------------------------------------------------------- 처음 설정 (마법사)
    function appShow() { $('#setup').hidden = true; $('#app').hidden = false; }
    async function setupShow() {
        $('#app').hidden = true; $('#lock').hidden = true; $('#setup').hidden = false;
        $('#su-token-err').textContent = ''; $('#su-key-err').textContent = '';
        if (!Core.token()) { $('#st-token').hidden = false; $('#st-key').hidden = true; return; }
        await setupKeyStep();
    }
    async function setupTokenOK() {
        var v = $('#su-token').value.trim(), err = $('#su-token-err'), btn = $('#su-token-ok');
        err.textContent = '';
        if (!v) { err.textContent = '토큰을 붙여 넣어 주세요.'; return; }
        Core.token(v); btn.disabled = true;
        try {
            await Core.api('');
            $('#su-token').value = '';
            await setupKeyStep();
        } catch (e) {
            Core.token('');
            err.textContent = e.status === 401 ? '토큰이 맞지 않아요. 다시 복사해 주세요.'
                : e.status === 404 || e.status === 403 ? '저장소(' + Core.repo() + ')를 열지 못했어요. 토큰을 만들 때 이 저장소를 골랐는지 확인해 주세요.'
                : '확인하지 못했어요: ' + (e.message || '');
        }
        btn.disabled = false;
    }
    async function setupKeyStep() {
        $('#st-token').hidden = true; $('#st-key').hidden = false;
        var err = $('#su-key-err'); err.textContent = '';
        if (Core.keyText()) {
            try { await Core.readJSON(CONFIG, null); return finishSetup(); }
            catch (e) { if (e.code === 'badkey') Core.keyText(''); else { err.textContent = e.message || '확인하지 못했어요'; return; } }
        }
        try {
            var r = await Core.api('/contents/data/config.json?ref=main', { raw: true });
            var isNew = r.status === 404;
            $('#su-new').hidden = !isNew; $('#su-old').hidden = isNew;
        } catch (e) { err.textContent = e.message || '확인하지 못했어요'; }
    }
    function finishSetup() { $('#setup').hidden = true; lockShow('create'); }

    // ---------------------------------------------------------------- 연결
    function bind() {
        // 탭
        $$('.tabbar button').forEach(function (b) { b.addEventListener('click', function () { show(b.dataset.tab); }); });

        // 입력창
        var inp = $('#input');
        inp.addEventListener('input', function () { autosize(inp); });
        inp.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' && !e.shiftKey && !COARSE && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
        });
        if (COARSE) {
            inp.addEventListener('focus', function () { document.body.classList.add('kb'); setTimeout(scrollBottom, 250); });
            inp.addEventListener('blur', function () { document.body.classList.remove('kb'); });
        }
        $('#composer').addEventListener('submit', function (e) { e.preventDefault(); send(); });
        $('#btn-send').addEventListener('mousedown', function (e) { e.preventDefault(); });   // 키보드 안 내려가게
        $('#btn-photo').addEventListener('click', function () { $('#file-photo').click(); });
        $('#file-photo').addEventListener('change', function (e) {
            var f = e.target.files && e.target.files[0]; e.target.value = '';
            if (f) sendPhoto(f);
        });

        // 위 막대
        $('#btn-search').addEventListener('click', openSearch);
        $('#btn-call').addEventListener('click', startCall);
        $('#btn-contact').addEventListener('click', openContact);
        $('#call').addEventListener('click', function (e) {
            var b = e.target.closest('button');
            if (!b) return;
            if (b.id === 'call-hang' || b.id === 'call-decline') hangUp();
            else if (b.id === 'call-accept') acceptCall();
            else if (b.id === 'call-send') sendCallLine();
            else if (b.id === 'call-close') closeCall();
        });
        $('#call').addEventListener('input', function (e) { if (e.target.id === 'call-input') autosize(e.target); });
        $('#call').addEventListener('keydown', function (e) {
            if (e.target.id === 'call-input' && e.key === 'Enter' && !e.shiftKey && !COARSE && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); sendCallLine(); }
        });
        $('#call').addEventListener('mousedown', function (e) { if (e.target.closest('#call-send')) e.preventDefault(); });
        $('#btn-favs').addEventListener('click', openFavs);
        $('#btn-reload').addEventListener('click', function () { toast('새로 고침'); reload(); });

        // 채팅창
        var list = $('#msgs'), lastTap = { id: null, t: 0 };
        longPress(list, '.row[data-id] .content', function (el) { msgMenu(el.closest('.row').dataset.id); });
        list.addEventListener('click', function (e) {
            var chip = e.target.closest('[data-ooc]');
            if (chip) {                                     // OOC 칩 두 번 누르면 원문 수정
                var id = chip.closest('.row').dataset.id, now = Date.now();
                if (lastTap.id === id && now - lastTap.t < 450) { lastTap = { id: null, t: 0 }; editMsg(id); }
                else { lastTap = { id: id, t: now }; toast('두 번 누르면 원문이 보여요', 1200); }
                return;
            }
            if (e.target.closest('[data-retry]')) { S.failed = false; renderChat(); trigger(); }
            var cv = e.target.closest('[data-callview]');
            if (cv) openCall(cv.dataset.callview);
        });
        list.addEventListener('scroll', function () {
            if (list.scrollTop < 60 && messages().length > S.limit) {
                var h = list.scrollHeight;
                S.limit += 200;
                renderChat('stay');
                list.scrollTop += list.scrollHeight - h;
            }
        });

        // 사진 크게 보기 (채팅·보관함)
        document.addEventListener('click', function (e) {
            var p = e.target.closest('.photo[data-img]');
            if (!p) return;
            var img = $('img', p);
            if (!img || !img.src) return;
            var v = $('#viewer'); $('img', v).src = img.src; v.hidden = false;
        });
        $('#viewer').addEventListener('click', function () { $('#viewer').hidden = true; });

        // 패널 (검색·하트·보관함)
        $('#panel').addEventListener('click', function (e) {
            if (e.target.closest('[data-close]')) { closePanel(); return; }
            var act = e.target.closest('[data-act]');
            if (act) { closePanel(); if (act.dataset.act === 'call') startCall(); else show('chat'); return; }
            var cv = e.target.closest('[data-callview]');
            if (cv) { closePanel(); openCall(cv.dataset.callview); return; }
            var j = e.target.closest('[data-jump]');
            if (j) { var id = j.dataset.jump; closePanel(); jumpTo(id); return; }
            var m = e.target.closest('[data-month]');
            if (m) openMonth(m.dataset.month);
        });

        // 편지
        var lb = $('#letters-body');
        longPress(lb, '.letter-item, .paper', function (el) { letterMenu(el.dataset.day); });
        lb.addEventListener('click', function (e) {
            if (e.target.closest('#get-letter')) return getLetter();
            if (e.target.closest('#letter-back')) { S.letterOpen = null; renderLetters(); return; }
            if (e.target.closest('#reply-send')) return sendReply();
            if (e.target.closest('#reply-retry')) return runReply(S.letterOpen);
            var it = e.target.closest('.letter-item');
            if (it) openLetter(it.dataset.day);
        });
        lb.addEventListener('input', function (e) { if (e.target.id === 'reply-input') autosize(e.target); });
        lb.addEventListener('keydown', function (e) {
            if (e.target.id === 'reply-input' && e.key === 'Enter' && !e.shiftKey && !COARSE && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); sendReply(); }
        });

        // 설정
        var sb = $('#settings-body');
        sb.addEventListener('input', function (e) {
            var el = e.target;
            if (el.dataset.k) { markDirty(el); countOf(el); if (el.tagName === 'TEXTAREA') autosize(el); }
            if (el.id === 'mem-text') { S.memDirty = el.value.trim() !== ((S.store.memory || {}).summary || '').trim(); $('#mem-save').disabled = !S.memDirty; autosize(el); }
        });
        sb.addEventListener('change', function (e) { if (e.target.dataset.k) markDirty(e.target); });
        sb.addEventListener('click', function (e) {
            var id = e.target.closest('button') && e.target.closest('button').id;
            if (id === 'pf-pick') $('#pf-file').click();
            else if (id === 'pf-clear') { S.newPhoto = ''; S.dirty.ai_photo = !!S.cfg.ai_photo; if (!S.dirty.ai_photo) delete S.dirty.ai_photo; paintProfilePhoto(); updateSavebar(); }
            else if (id === 'th-pick') $('#th-file').click();
            else if (id === 'nt-on') enableNotify(false);
            else if (id === 'nt-off') disableNotify();
            else if (id === 'nt-test') testNotify();
            else if (id === 'nt-newkey') ask('알림 열쇠를 새로 만들까요?\n다른 기기들도 알림을 다시 켜야 해요.', '새로 만들기').then(function (y) { if (y) enableNotify(true); });
            else if (id === 'th-reset') resetTheme();
            else if (id === 'mem-save') saveMemory();
            else if (id === 'mem-run') runMemory();
            else if (id === 'arc-open') openArchive();
            else if (id === 'dv-token-ok') changeToken();
            else if (id === 'dv-remember') {
                setRemember(!S.remember); renderDevice();
                toast(S.remember ? '이 브라우저에서 로그인을 유지해요' : '다음에 열 때부터 비밀번호를 물어요');
            }
            else if (id === 'dv-logout') {
                ask('로그아웃할까요?\n다음에 열 때 비밀번호가 필요해요.', '로그아웃').then(function (y) {
                    if (!y) return;
                    setRemember(false); location.reload();
                });
            }
            else if (id === 'dv-pw-ok') {
                var a = $('#dv-pw1').value, b2 = $('#dv-pw2').value;
                if (a.length < 6) { toast('6자 이상으로 정해 주세요'); return; }
                if (a !== b2) { toast('두 비밀번호가 달라요'); return; }
                newLock(a).then(function () { $('#dv-pw1').value = ''; $('#dv-pw2').value = ''; toast('비밀번호를 바꿨어요'); });
            }
            else if (id === 'dv-wipe') {
                ask('이 브라우저에서 토큰·열쇠·비밀번호·테마를 모두 지울까요?\n저장소의 대화는 그대로예요.', '모두 지우기', true).then(function (y) {
                    if (!y) return;
                    wipeDevice(); location.reload();
                });
            }
            else if (id === 'dv-key-show') {
                var k = $('#dv-key');
                if (k.dataset.shown) { renderDevice(); }
                else { k.textContent = Core.keyText() || '없음'; k.dataset.shown = '1'; e.target.textContent = '가리기'; }
            }
            else if (id === 'dv-key-copy') { if (Core.keyText()) copy(Core.keyText()); }
            else if (id === 'dv-key-ok') changeKey();
        });
        $('#pf-file').addEventListener('change', function (e) {
            var f = e.target.files && e.target.files[0]; e.target.value = '';
            if (f) pickProfile(f);
        });
        $('#th-file').addEventListener('change', function (e) {
            var f = e.target.files && e.target.files[0]; e.target.value = '';
            if (f) loadThemeFile(f);
        });
        $('#btn-save').addEventListener('click', saveSettings);
        $('#btn-revert').addEventListener('click', function () { fillSettings(); toast('되돌렸어요'); });

        // 처음 설정
        $('#su-token-ok').addEventListener('click', setupTokenOK);
        $('#su-token').addEventListener('keydown', function (e) { if (e.key === 'Enter') setupTokenOK(); });
        $('#su-make').addEventListener('click', function () {
            S.newKey = Core.newKey();
            $('#su-keytext').textContent = S.newKey;
            $('#su-made').hidden = false; $('#su-make').hidden = true;
        });
        $('#su-copy').addEventListener('click', function () { copy(S.newKey); });
        $('#su-done').addEventListener('change', function (e) { $('#su-key-ok').disabled = !e.target.checked; });
        $('#su-key-ok').addEventListener('click', function () { Core.keyText(S.newKey); S.newKey = ''; finishSetup(); });
        $('#su-paste-ok').addEventListener('click', async function () {
            var v = $('#su-key').value.replace(/\s+/g, ''), err = $('#su-key-err');
            err.textContent = '';
            if (!v) { err.textContent = '열쇠를 붙여 넣어 주세요.'; return; }
            Core.keyText(v);
            try { await Core.readJSON(CONFIG, null); $('#su-key').value = ''; finishSetup(); }
            catch (e) { Core.keyText(''); err.textContent = e.code === 'badkey' ? '열쇠가 맞지 않아요. 처음 만든 열쇠인지 확인해 주세요.' : (e.message || '확인하지 못했어요'); }
        });

        // 비밀번호 잠금
        $('#lk-ok').addEventListener('click', lockSubmit);
        ['#lk-pw', '#lk-pw2'].forEach(function (sel) {
            $(sel).addEventListener('keydown', function (e) { if (e.key === 'Enter') lockSubmit(); });
        });
        $('#lk-forgot').addEventListener('click', async function () {
            if (!(await ask('비밀번호를 잊었으면 이 브라우저의 로그인 정보를 지우고 처음 설정부터 다시 해요.\nGitHub 토큰과 메모해 둔 열쇠가 필요해요. 대화는 그대로예요.', '처음부터 다시'))) return;
            wipeDevice(); setupShow();
        });

        // 알림이 오면 열려 있는 화면도 새로 읽기
        if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', function (e) {
            if (e.data && e.data.type === 'new' && !$('#app').hidden) reload(true);
        });

        // 창으로 돌아오면 다시 읽기
        document.addEventListener('visibilitychange', function () {
            if (document.visibilityState === 'visible' && !$('#app').hidden && Core.token() && Core.keyText()) reload(true);
        });

        // 폰 키보드: 보이는 높이에 맞춤
        var vv = window.visualViewport;
        if (vv) {
            var fit = function () {
                document.documentElement.style.setProperty('--app-h', vv.height + 'px');
                if (document.body.classList.contains('kb')) window.scrollTo(0, 0);
            };
            vv.addEventListener('resize', fit); fit();
        }
    }

    // ---------------------------------------------------------------- 시작
    function start() {
        buildSettings();
        bind();
        var plain = !!(Core.token() && Core.keyText()), locked = !!lsGet(LOCK);
        if (plain && locked) { S.remember = true; enterApp(); return; }    // 로그인 유지 중
        if (plain) { S.remember = true; lockShow('create'); return; }       // 예전부터 쓰던 브라우저: 비밀번호부터 정하기
        Core.token(''); Core.keyText('');                                   // 반쪽만 남은 값은 지움
        Core.memoryOnly(true);
        if (locked) { lockShow('unlock'); return; }
        setupShow();
    }
    start();
})();
