/* ==========================================================================
   core.js — GitHub 저장소를 저장소(DB)처럼 쓰기 + 암호화 + AI(GitHub Actions) 실행
   - 데이터: data/config.json (설정), data/chat.json (대화·편지·기억), data/images/*.enc (사진)
   - 모든 data/ 파일은 "ENC1." + base64(iv 12바이트 + AES-256-GCM 암호문) 한 줄 글자
     (.github/scripts/ai.py 와 같은 방식 — 둘 중 하나만 바꾸면 안 됨)
   - 이 기기에 저장: GitHub 토큰(localStorage 'gh_token'), 열쇠(localStorage 'vault_key')
     (로그인 유지를 끄면 memoryOnly(true) 로 메모리에만 둠. 비밀번호로 잠근 사본은 app.js 가 'lock_v1' 에 저장)
   ========================================================================== */
(function (g) {
    'use strict';
    // ---------------------------------------------------------------- 저장소 위치
    //   <계정>.github.io/<저장소>/ 로 열면 알아서 찾음. 아니면 아래 기본값
    var OWNER = 'YOUR_GITHUB_ID', REPO = 'YOUR_REPO', BRANCH = 'main', WORKFLOW = 'ai.yml';
    if (g.location) {
        var m = /^([a-z0-9-]+)\.github\.io$/i.exec(g.location.hostname);
        if (m) {
            OWNER = m[1];
            var first = g.location.pathname.split('/').filter(Boolean)[0];
            REPO = first && !/\.html?$/i.test(first) ? first : m[1] + '.github.io';
        }
    }
    var API = 'https://api.github.com/repos/';
    var TXT = 'ENC1.';
    var te = new TextEncoder(), td = new TextDecoder();

    // ---------------------------------------------------------------- 기기에 저장하는 값
    // memoryOnly(true) 이면 토큰·열쇠를 브라우저에 저장하지 않고 이 화면의 메모리에만 둠 (비밀번호 잠금 · 로그인 유지 안 함)
    var memMode = false, mem = {};
    function memoryOnly(on) { memMode = !!on; if (!on) mem = {}; }
    function ls(k, v) {
        if (memMode) {
            if (v === undefined) return mem[k] || '';
            if (v) mem[k] = v; else delete mem[k];
            return '';
        }
        try {
            if (v === undefined) return localStorage.getItem(k) || '';
            if (v) localStorage.setItem(k, v); else localStorage.removeItem(k);
        } catch (e) { return ''; }
    }
    var token = function (v) { return ls('gh_token', v); };
    var keyText = function (v) { return ls('vault_key', v); };

    // ---------------------------------------------------------------- base64
    function b64(u8) {
        var s = '';
        for (var i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
        return btoa(s);
    }
    function unb64(s) {
        s = String(s).replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
        s += '='.repeat((4 - s.length % 4) % 4);
        var bin = atob(s), u8 = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        return u8;
    }

    // ---------------------------------------------------------------- 암호화
    var aesKey = null, aesFor = '';
    function newKey() { return b64(g.crypto.getRandomValues(new Uint8Array(32))); }   // 처음 한 번: 열쇠 만들기
    async function key() {
        var k = keyText().replace(/\s+/g, '');
        if (!k) throw Object.assign(new Error('이 기기에 열쇠가 없어요. 설정에서 열쇠를 넣어 주세요.'), { code: 'nokey' });
        if (aesKey && aesFor === k) return aesKey;
        var raw = unb64(k);
        if (raw.length !== 32) throw Object.assign(new Error('열쇠 모양이 틀려요.'), { code: 'badkey' });
        aesKey = await g.crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
        aesFor = k;
        return aesKey;
    }
    async function seal(bytes) {
        var iv = g.crypto.getRandomValues(new Uint8Array(12));
        var ct = new Uint8Array(await g.crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, await key(), bytes));
        var out = new Uint8Array(12 + ct.length); out.set(iv, 0); out.set(ct, 12);
        return TXT + b64(out);
    }
    async function unseal(text) {
        text = String(text).trim();
        if (text.indexOf(TXT) !== 0) return te.encode(text);           // 아직 안 잠긴 파일
        var raw = unb64(text.slice(TXT.length));
        try {
            return new Uint8Array(await g.crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12) }, await key(), raw.subarray(12)));
        } catch (e) {
            if (e.code) throw e;
            throw Object.assign(new Error('열쇠가 맞지 않아요.'), { code: 'badkey' });
        }
    }

    // ---------------------------------------------------------------- GitHub API
    async function api(p, opts) {
        opts = opts || {};
        if (!token()) throw Object.assign(new Error('GitHub 토큰을 먼저 넣어 주세요.'), { code: 'notoken' });
        var res = await fetch(API + OWNER + '/' + REPO + p, {
            method: opts.method || 'GET', cache: 'no-store',
            headers: Object.assign({ Authorization: 'Bearer ' + token(), Accept: 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28' }, opts.body ? { 'Content-Type': 'application/json' } : {}, opts.headers || {}),
            body: opts.body ? JSON.stringify(opts.body) : undefined
        });
        if (opts.raw) return res;
        if (!res.ok) {
            var msg = ''; try { msg = (await res.json()).message || ''; } catch (e) {}
            throw Object.assign(new Error('GitHub ' + res.status + ' ' + msg), { status: res.status });
        }
        return res.status === 204 ? null : res.json();
    }
    var enc = function (p) { return p.split('/').map(encodeURIComponent).join('/'); };

    // 파일 읽기 → { text, sha } (없으면 null)
    async function readText(p) {
        var res = await api('/contents/' + enc(p) + '?ref=' + BRANCH + '&t=' + Date.now(), { raw: true });
        if (res.status === 404) return null;
        if (!res.ok) throw Object.assign(new Error('GitHub ' + res.status), { status: res.status });
        var j = await res.json();
        if (j.encoding === 'base64' && j.content) return { text: td.decode(unb64(j.content)), sha: j.sha };
        // 1MB 넘는 파일은 내용이 안 옴 → raw 로 다시
        var r2 = await api('/contents/' + enc(p) + '?ref=' + BRANCH + '&t=' + Date.now(), { raw: true, headers: { Accept: 'application/vnd.github.raw' } });
        return { text: await r2.text(), sha: j.sha };
    }
    async function readJSON(p, fallback) {
        var f = await readText(p);
        if (!f) return { data: fallback, sha: null };
        return { data: JSON.parse(td.decode(await unseal(f.text))), sha: f.sha };
    }
    async function putText(p, text, sha, message) {
        return api('/contents/' + enc(p), { method: 'PUT', body: Object.assign({ message: message || ('저장: ' + p), content: btoa(text), branch: BRANCH }, sha ? { sha: sha } : {}) });
    }

    // 고치기: 최신본을 받아서 mutate(data) 로 바꾸고 저장. 그 사이 AI가 먼저 저장했으면(409) 다시 받아서 한 번 더
    var queue = Promise.resolve();
    function modifyJSON(p, fallback, mutate, message) {
        var job = queue.then(async function () {
            for (var i = 0; i < 5; i++) {
                var cur = await readJSON(p, JSON.parse(JSON.stringify(fallback)));
                var next = mutate(cur.data) || cur.data;
                try {
                    await putText(p, await seal(te.encode(JSON.stringify(next, null, 1))), cur.sha, message);
                    return next;
                } catch (e) {
                    if (e.status !== 409 && e.status !== 422) throw e;
                    await new Promise(function (r) { setTimeout(r, 800 * (i + 1)); });
                }
            }
            throw new Error('저장이 계속 겹쳐요. 잠시 뒤 다시 해 주세요.');
        });
        queue = job.catch(function () {});
        return job;
    }

    // ---------------------------------------------------------------- 사진
    // 줄여서(긴 변 1280) JPEG → 암호화 → data/images/<이름>.enc
    async function uploadImage(file, folder) {
        var bmp = await createImageBitmap(file);
        var s = Math.min(1, 1280 / Math.max(bmp.width, bmp.height));
        var c = document.createElement('canvas');
        c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
        c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
        var blob = await new Promise(function (r) { c.toBlob(r, 'image/jpeg', 0.85); });
        var bytes = new Uint8Array(await blob.arrayBuffer());
        var p = 'data/images/' + (folder || 'chat') + '/' + Date.now() + '_' + Math.random().toString(36).slice(2, 7) + '.enc';
        await putText(p, await seal(bytes), null, '사진');
        imgCache[p] = URL.createObjectURL(blob);
        return { path: p, land: c.width > c.height, url: imgCache[p] };
    }
    var imgCache = {};
    async function imageURL(p) {         // 암호화된 사진 → 화면에 띄울 주소
        if (imgCache[p]) return imgCache[p];
        var f = await readText(p);
        if (!f) return '';
        imgCache[p] = URL.createObjectURL(new Blob([await unseal(f.text)], { type: 'image/jpeg' }));
        return imgCache[p];
    }

    // ---------------------------------------------------------------- AI 실행 (GitHub Actions)
    // mode: chat | letter | reply | memory. 끝날 때까지 기다림 → 'success' | 'failure' | 'timeout'
    async function runAI(mode, inputs) {
        var wf = '/actions/workflows/' + WORKFLOW;
        var before = {};
        try { ((await api(wf + '/runs?per_page=10')).workflow_runs || []).forEach(function (r) { before[r.id] = 1; }); } catch (e) {}
        await api(wf + '/dispatches', { method: 'POST', body: { ref: BRANCH, inputs: Object.assign({ mode: mode }, inputs || {}) } });
        for (var i = 0; i < 40; i++) {                         // 최대 약 6분
            await new Promise(function (r) { setTimeout(r, i < 3 ? 5000 : 9000); });
            var run = null;
            try { run = ((await api(wf + '/runs?event=workflow_dispatch&per_page=10')).workflow_runs || []).filter(function (r) { return !before[r.id]; }).pop(); } catch (e) {}
            if (!run || run.status !== 'completed') continue;
            return run.conclusion === 'success' ? 'success' : 'failure';
        }
        return 'timeout';
    }

    // AI가 저장한 뒤 바로 읽으면 옛 파일이 올 때가 있음 → updated_at 이 바뀔 때까지 몇 번 더
    async function reloadUntilChanged(p, fallback, oldStamp, tries) {
        var cur;
        for (var i = 0; i < (tries || 6); i++) {
            cur = await readJSON(p, fallback);
            if ((cur.data && cur.data.updated_at) !== oldStamp) return cur.data;
            await new Promise(function (r) { setTimeout(r, 2500); });
        }
        return cur.data;
    }

    g.Core = {
        repo: function () { return OWNER + '/' + REPO; },
        token: token, keyText: keyText, newKey: newKey, memoryOnly: memoryOnly,
        seal: seal, unseal: unseal, b64: b64, unb64: unb64,
        api: api, readJSON: readJSON, modifyJSON: modifyJSON,
        uploadImage: uploadImage, imageURL: imageURL,
        runAI: runAI, reloadUntilChanged: reloadUntilChanged
    };
})(typeof window !== 'undefined' ? window : globalThis);
