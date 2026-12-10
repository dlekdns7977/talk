"""AI 캐릭터 메시지 · 편지 · 답글 · 기억 만들기 (GitHub Actions에서 실행)

  python ai.py chat   --out p.json                 # 내가 보낸 메시지에 답장
  python ai.py letter [--date D] [--force] --out p.json   # 오늘의 편지 (하루 한 통)
  python ai.py reply  --date D --out p.json        # 편지에 단 내 답장에 답글
  python ai.py memory --out p.json                 # 기억 지금 바로 다시 정리
  python ai.py nudge  --out p.json                 # (30분마다) 때가 됐으면 캐릭터가 먼저 메시지
  python ai.py ping   --out p.json                 # 알림 시험
  python ai.py call   --out p.json                 # 통화 중인 전화에 대답 (받기 · 한마디 · 끊기)
  python ai.py notify p.json                       # 저장 뒤, 결과에 알림이 있으면 폰으로 푸시 (VAPID_PRIVATE_KEY)
  python ai.py apply  p.json                       # 만든 결과를 최신 data/chat.json 에 덧붙임 (두 번 해도 같음)

필요한 Secret: VAULT_KEY 와, 아래 중 하나 이상 (있는 것을 이 순서로 씀 · 한도가 차거나 안 되면 다음으로)
  GCP_WIF_PROVIDER + GCP_SERVICE_ACCOUNT : Vertex AI 키 없이 로그인 (워크플로가 VERTEX_ACCESS_TOKEN 을 만들어 줌)
  VERTEX_SA_JSON  : Vertex AI 서비스 계정 키 (JSON 파일 내용 통째로)
  VERTEX_API_KEY  : Vertex AI API 키 (서브 키 VERTEX_API_KEY_2)
  GEMINI_API_KEY  : Google AI Studio 키 (서브 키 _2 ~ _4)
공개 저장소의 Actions 기록은 누구나 볼 수 있으니 대화 내용은 절대 print 하지 않음.
"""
import argparse
import base64
import hashlib
import hmac
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, padding
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
STORE = 'data/chat.json'
PUSH = 'data/push.json'
CONFIG = 'data/config.json'
ARCHIVE = 'data/archive/'
KEEP_DAYS = 90
TXT = 'ENC1.'

# ---------------------------------------------------------------- 암호화 (core.js 와 같은 방식)
#   파일 내용 = "ENC1." + base64( iv 12바이트 + AES-256-GCM 암호문 )


def _aes():
    k = ''.join((os.environ.get('VAULT_KEY') or '').split())
    if not k:
        sys.exit('VAULT_KEY 가 없어요. 저장소 Settings → Secrets and variables → Actions 에 넣어 주세요.')
    raw = base64.b64decode(k + '=' * (-len(k) % 4))
    if len(raw) != 32:
        sys.exit('VAULT_KEY 모양이 틀려요 (설정 화면에서 만든 열쇠를 그대로 넣어 주세요).')
    return AESGCM(raw)


def seal(data: bytes) -> str:
    iv = os.urandom(12)
    return TXT + base64.b64encode(iv + _aes().encrypt(iv, data, None)).decode()


def unseal(text: str) -> bytes:
    text = text.strip()
    if not text.startswith(TXT):
        return text.encode()          # 아직 안 잠긴 파일 (처음 한 번)
    raw = base64.b64decode(text[len(TXT):])
    return _aes().decrypt(raw[:12], raw[12:], None)


def path(p):
    return os.path.join(ROOT, p)


def load(p, fallback):
    try:
        with open(path(p), encoding='utf-8') as f:
            return json.loads(unseal(f.read()).decode('utf-8'))
    except FileNotFoundError:
        return fallback


def write(p, data):
    os.makedirs(os.path.dirname(path(p)), exist_ok=True)
    with open(path(p), 'w', encoding='utf-8') as f:
        f.write(seal(json.dumps(data, ensure_ascii=False, indent=1).encode('utf-8')))


def write_plain(p, data):        # 패치 파일 (러너 임시 폴더, 저장소에 안 올라감)
    with open(p, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False)


# ---------------------------------------------------------------- 시간
TZ = ZoneInfo('Asia/Seoul')
WEEK = '월화수목금토일'


def now():
    return datetime.now(TZ)


def stamp(t=None):
    return (t or now()).isoformat(timespec='seconds')


def new_id(prefix):
    return prefix + format(int(time.time() * 1000), 'x') + os.urandom(2).hex()


def letter_day(t=None):
    """새벽 5시 전은 아직 '어제' 밤"""
    return ((t or now()) - timedelta(hours=5)).strftime('%Y-%m-%d')


def date_label(day):
    d = datetime.strptime(day, '%Y-%m-%d')
    return f'{d.year}년 {d.month}월 {d.day}일 {WEEK[d.weekday()]}요일'


def clip(s, n):
    s = (s or '').strip()
    return s if len(s) <= n else s[:n] + '…'


# ---------------------------------------------------------------- 설정 (data/config.json — 설정 화면에서 고침)
DEFAULTS = {
    'ai_name': 'AI', 'user_name': '나', 'timezone': 'Asia/Seoul',
    'prompt': {},
    'models': {'main': [], 'light': []},
    'think': {'chat': 'high', 'letter': 'high'},
    'temperature': 0.95,
    'max_bubbles': 4,
    'one_sentence': False,
    'max_chat_replies_per_day': 60,
    'max_letter_replies': 5,
    'memory_every': 40,
    'memory_chars': 600,
    'history': 30,
    'history_days': 3,
    'nudge': False,
    'nudge_min_hours': 2,
    'nudge_max_hours': 7,
    'nudge_quiet': '',
    'nudge_max_unanswered': 3,
    'notify_preview': False,
    'notify_replies': False,
    'calls': True,
    'call_chance': 0.2,
    'call_ring_minutes': 10,
}


def C(cfg, k):
    v = cfg.get(k)
    return DEFAULTS[k] if v in (None, '', []) else v


def P(cfg, k, d=''):
    return str((cfg.get('prompt') or {}).get(k) or d).strip()


def models(cfg, kind):
    m = (cfg.get('models') or {})
    out = [x.strip() for x in (m.get(kind) or []) + (m.get('light') if kind == 'main' else m.get('main') or []) if x and x.strip()]
    out = list(dict.fromkeys(out))
    if not out:
        sys.exit('설정 → AI 에 모델 이름을 한 줄 이상 넣어 주세요.')
    return out


def think(cfg, kind):
    v = str((cfg.get('think') or {}).get(kind) or 'high').lower()
    return v if v in ('off', 'low', 'medium', 'high') else 'high'


OOC = []
OOC_RE = re.compile(r'\*\s*OOC\s*[:：]\s*([\s\S]*?)\s*\*', re.I)

PROMPT_PARTS = [('character', ''), ('user', '{user}에 대해'), ('examples', '말투 예시'), ('rules', '절대 규칙')]


JOSA = [('이(가)', '이', '가'), ('은(는)', '은', '는'), ('을(를)', '을', '를'), ('와(과)', '과', '와'), ('아(야)', '아', '야')]


def fix_josa(s):
    """하루이(가) → 하루가, 지민이(가) → 지민이 (받침 따라)"""
    for pat, yes, no in JOSA:
        s = re.sub(r'([가-힣])' + re.escape(pat),
                   lambda m: m.group(1) + (yes if (ord(m.group(1)) - 0xAC00) % 28 else no), s)
    return s


def names(cfg, s):
    return fix_josa(s.replace('{ai}', C(cfg, 'ai_name')).replace('{user}', C(cfg, 'user_name')))


def system_prompt(cfg):
    parts = []
    for k, title in PROMPT_PARTS:
        v = P(cfg, k)
        if v:
            parts.append((names(cfg, title) + '\n' if title else '') + names(cfg, v))
    parts.append(names(cfg, '형식 규칙\n- 지금은 {ai}이(가) {user}와(과) 휴대폰 메신저로 대화하는 상황이야.\n'
                       '- 행동 묘사(*…*, (웃음) 같은 괄호)는 쓰지 말고, 실제로 보낼 말만 써.\n'
                       '- 아래 [대화] 안의 [시각] 표시는 참고용이야. 답에는 시각을 붙이지 마.'))
    if OOC:
        parts.append(names(cfg, '{user}의 지시 (OOC · 대화 밖에서 남긴 지시. 여기에 대답하거나 언급하지 말고, 모든 답에 그대로 따를 것. 서로 겹치면 나중 것 우선)\n')
                     + '\n'.join(f'- {t}' for t in OOC))
    return '\n\n'.join(parts)


# ---------------------------------------------------------------- Gemini 호출 (모델 차례로 · 키 차례로)
KEY_NAMES = ['VERTEX_API_KEY', 'VERTEX_API_KEY_2', 'GEMINI_API_KEY', 'GEMINI_API_KEY_2', 'GEMINI_API_KEY_3', 'GEMINI_API_KEY_4']
URLS = {   # Vertex AI (API 키 방식, global) · Gemini API
    'vertex': 'https://aiplatform.googleapis.com/v1/publishers/google/models/{}:generateContent',
    'gemini': 'https://generativelanguage.googleapis.com/v1beta/models/{}:generateContent',
}
SA_URL = 'https://aiplatform.googleapis.com/v1/projects/{}/locations/global/publishers/google/models/{}:generateContent'
_SA = {}


def _b64url(b):
    return base64.urlsafe_b64encode(b).rstrip(b'=').decode()


def sa_token(raw):
    """서비스 계정 키(JSON) → 1시간짜리 출입증(access token). 키 내용은 절대 출력하지 않음"""
    if _SA.get('token') and _SA['exp'] > time.time() + 60:
        return _SA['token'], _SA['project']
    info = json.loads(raw)
    t = int(time.time())
    head = _b64url(json.dumps({'alg': 'RS256', 'typ': 'JWT', 'kid': info.get('private_key_id', '')}).encode())
    body = _b64url(json.dumps({'iss': info['client_email'], 'scope': 'https://www.googleapis.com/auth/cloud-platform',
                               'aud': info.get('token_uri') or 'https://oauth2.googleapis.com/token', 'iat': t, 'exp': t + 3600}).encode())
    key = serialization.load_pem_private_key(info['private_key'].encode(), password=None)
    sig = _b64url(key.sign(f'{head}.{body}'.encode(), padding.PKCS1v15(), hashes.SHA256()))
    data = ('grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + f'{head}.{body}.{sig}').encode()
    req = urllib.request.Request(info.get('token_uri') or 'https://oauth2.googleapis.com/token', data=data, method='POST',
                                 headers={'Content-Type': 'application/x-www-form-urlencoded'})
    with urllib.request.urlopen(req, timeout=30) as r:
        tok = json.load(r)
    _SA.update(token=tok['access_token'], exp=t + int(tok.get('expires_in', 3600)), project=info['project_id'])
    return _SA['token'], _SA['project']
SAFETY = [{'category': c, 'threshold': 'BLOCK_ONLY_HIGH'} for c in (
    'HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_HATE_SPEECH', 'HARM_CATEGORY_DANGEROUS_CONTENT', 'HARM_CATEGORY_SEXUALLY_EXPLICIT')]
SPENT = set()
NO_THINK = set()


def api_keys():
    out = []
    tok = os.environ.get('VERTEX_ACCESS_TOKEN', '').strip()
    if tok and os.environ.get('VERTEX_PROJECT', '').strip():
        out.append(('Vertex AI (키 없이 로그인)', tok, 'vertex_token'))
    sa = os.environ.get('VERTEX_SA_JSON', '').strip()
    if sa:
        out.append(('VERTEX_SA_JSON', sa, 'vertex_sa'))
    for n in KEY_NAMES:
        k = os.environ.get(n, '').strip()
        if k and k not in [x for _, x, _ in out]:
            out.append((n, k, 'vertex' if n.startswith('VERTEX') else 'gemini'))
    if not out:
        sys.exit('VERTEX_SA_JSON · VERTEX_API_KEY · GEMINI_API_KEY 중 하나도 없어요. 저장소 Settings → Secrets and variables → Actions 에 넣어 주세요.')
    return out


def gemini(model_list, system, prompt, max_tokens=4096, temperature=0.95, think_level='high', images=None):
    """위 모델부터 써 봄. 한도(429)면 다음 키, 모델 이름이 틀렸거나(404) 막히면 다음 모델"""
    if os.environ.get('AI_MOCK'):       # 테스트용: 실제 호출 없이
        return os.environ['AI_MOCK'], 'mock'
    keys = api_keys()
    body = {
        'systemInstruction': {'parts': [{'text': system}]},
        'contents': [{'role': 'user', 'parts': [{'text': prompt}] + [{'inlineData': {'mimeType': m, 'data': d}} for m, d in images or []]}],
        'generationConfig': {'temperature': temperature, 'maxOutputTokens': max_tokens},
        'safetySettings': SAFETY,
    }
    errors = []
    for model in model_list:
        skip = False
        if re.search(r'[\s/]', model):
            errors.append(f'{model}: 모델 이름에 띄어쓰기나 / 가 있어요. 화면에 보이는 이름 말고 모델 ID(예: gemini-3.7-flash)를 넣어 주세요')
            continue
        body['generationConfig'].pop('thinkingConfig', None)
        if think_level != 'off' and model not in NO_THINK:
            body['generationConfig']['thinkingConfig'] = {'thinkingLevel': think_level}
        for name, key, kind in keys:
            if skip:
                break
            if (name, model) in SPENT:
                continue
            for attempt in range(3):
                if kind == 'vertex_sa':
                    try:
                        tok, proj = sa_token(key)
                    except urllib.error.HTTPError as e:
                        errors.append(f'{name}: 출입증 받기 실패 HTTP {e.code} {e.read().decode(errors="replace")[:200]}')
                        SPENT.add((name, model))
                        break
                    except Exception as e:
                        errors.append(f'{name}: 서비스 계정 키를 읽지 못했어요 ({type(e).__name__}). JSON 파일 내용을 통째로 넣었는지 확인해 주세요')
                        SPENT.add((name, model))
                        break
                    url, auth = SA_URL.format(proj, model), {'Authorization': 'Bearer ' + tok}
                elif kind == 'vertex_token':
                    url, auth = SA_URL.format(os.environ['VERTEX_PROJECT'].strip(), model), {'Authorization': 'Bearer ' + key}
                else:
                    url, auth = URLS[kind].format(model), {'x-goog-api-key': key}
                req = urllib.request.Request(
                    url, data=json.dumps(body).encode(), method='POST',
                    headers=dict({'Content-Type': 'application/json'}, **auth))
                try:
                    with urllib.request.urlopen(req, timeout=180) as r:
                        data = json.load(r)
                    cand = (data.get('candidates') or [{}])[0]
                    text = ''.join(p.get('text', '') for p in (cand.get('content') or {}).get('parts') or [] if not p.get('thought')).strip()
                    if text:
                        print(f'[모델] {model} · {name}')
                        return text, model
                    errors.append(f'{model} · {name}: 빈 응답 ({cand.get("finishReason") or data.get("promptFeedback")})')
                    skip = True
                    break
                except urllib.error.HTTPError as e:
                    msg = e.read().decode(errors='replace')[:300]
                    errors.append(f'{model} · {name}: HTTP {e.code} {msg}')
                    if e.code == 400 and 'thinkingConfig' in body['generationConfig'] and 'think' in msg.lower():
                        del body['generationConfig']['thinkingConfig']      # 이 모델은 thinkingLevel 을 모름 → 빼고 다시
                        NO_THINK.add(model)
                        continue
                    if e.code == 400 and 'api key' in msg.lower():
                        SPENT.add((name, model))
                        break
                    if e.code in (400, 404):
                        skip = True
                        break
                    if e.code == 429:
                        if attempt == 0 and 'per day' not in msg.lower() and 'PerDay' not in msg:
                            time.sleep(20)          # 분당 한도 → 잠깐 쉬고 한 번 더
                            continue
                        SPENT.add((name, model))
                        print(f'[한도] {name} · {model} → 다음 키')
                        break
                    if e.code in (500, 503) and attempt == 0:
                        time.sleep(8)
                        continue
                    if e.code in (500, 503):
                        skip = True
                        break
                    if e.code in (401, 403):
                        SPENT.add((name, model))
                    break
                except Exception as e:
                    errors.append(f'{model} · {name}: {type(e).__name__}')
                    break
    sys.exit('AI 호출 실패\n' + '\n'.join(errors))


# ---------------------------------------------------------------- 저장소 읽기
def load_store():
    s = load(STORE, {}) or {}
    s.setdefault('chat', [])
    s.setdefault('letters', {})
    s.setdefault('memory', {'summary': '', 'upto': ''})
    s.setdefault('calls', [])
    OOC[:] = [m.strip() for r in s['chat'] if r.get('from') == 'me'
              for m in OOC_RE.findall(str(r.get('text') or '')) if m.strip()]
    view = []                       # AI 에게 보여 줄 땐 OOC 를 뺀 대화 (지시만 있던 메시지는 없는 걸로)
    for r in s['chat']:
        t = re.sub(r'[ \t]{2,}', ' ', OOC_RE.sub(' ', str(r.get('text') or ''))).strip()
        if r.get('from') == 'me' and not t and not r.get('img') and not r.get('call'):
            continue
        view.append(dict(r, text=t))
    s['view'] = view
    return s


def who(cfg, r):
    return C(cfg, 'ai_name') if r['from'] == 'ai' else C(cfg, 'user_name')


def history(store, cfg, n=None, days=None):
    n = n or int(C(cfg, 'history'))
    days = days if days is not None else float(C(cfg, 'history_days'))
    cut = (now() - timedelta(days=days)).isoformat()
    rows = [r for r in store['view'] if r['at'] >= cut][-n:]
    if not rows:                    # 며칠 쉬었다 와도 마지막 몇 마디는 보이게
        rows = store['view'][-6:]

    def react(r):
        x = r.get('react') or {}
        out = [f"{C(cfg, 'user_name')}의 반응 {x['me']}" for _ in [0] if x.get('me')] + \
              [f"{C(cfg, 'ai_name')}의 반응 {x['ai']}" for _ in [0] if x.get('ai')]
        return f"  [{', '.join(out)}]" if out else ''

    def line(r):
        t = f"[{r['at'][5:16].replace('T', ' ')}] {who(cfg, r)}: "
        if r.get('call'):
            return f"[{r['at'][5:16].replace('T', ' ')}] " + call_line(store, cfg, r['call'])
        if r.get('img'):
            return (t + f"(사진을 보냄{' — 아래 첨부' if r.get('_new') else ''}) {r.get('text') or ''}").rstrip() + react(r)
        return t + r['text'] + react(r)
    return '\n'.join(line(r) for r in rows)


CALL_STATUS = {'ended': '통화함', 'missed': '부재중 (안 받음)', 'declined': '거절함', 'canceled': '걸었다가 취소함'}


def call_line(store, cfg, k):
    c = next((c for c in store.get('calls') or [] if c['id'] == k.get('id')), {})
    a, u = C(cfg, 'ai_name'), C(cfg, 'user_name')
    caller = fix_josa(f"{a}이(가) {u}에게" if c.get('dir') == 'in' else f"{u}이(가) {a}에게")
    s = f"(전화: {caller} 건 전화 · {CALL_STATUS.get(k.get('status'), k.get('status'))}"
    if k.get('dur'):
        s += f" · {int(k['dur']) // 60}분 {int(k['dur']) % 60}초"
    s += ')'
    talk = [f"{a if l['from'] == 'ai' else u}: {l['text']}" for l in (c.get('lines') or []) if c.get('status') == 'ended'][-8:]
    return s + (' 통화 내용 일부 — ' + ' / '.join(clip(x, 60) for x in talk) if talk else '')


def memory(store):
    return store['memory'].get('summary') or '(아직 없음)'


# ---------------------------------------------------------------- 답을 말풍선으로
PHOTO = re.compile(r'\(\s*사진\s*[:：]\s*([^()]+?)\s*\)')
PHOTO_RULE = ('- 아주 가끔(대화 여러 번에 한 번 정도), 상황에 어울릴 때만 사진을 보낼 수 있어. '
              '그때는 말풍선 하나를 통째로 (사진: 무엇을 찍은 사진인지 짧은 설명) 형식으로 써. 괄호는 사진에만 써.')
SENT_END = re.compile(r'(?<=[.!?…~])\s+(?=\S)')


def clean(text):
    text = re.sub(r'\*[^*\n]+\*', '', text)
    lines = []
    for l in text.split('\n'):
        t = l.strip()
        if re.fullmatch(r'\([^()]*\)', t) and not PHOTO.fullmatch(t):
            continue
        t = re.sub(r'^\[[0-9: \-]+\]\s*', '', t)                      # [11-28 14:30] 같은 시각 표시
        lines.append(t)
    return '\n'.join(lines).strip()


def bubbles(cfg, text):
    limit = int(C(cfg, 'max_bubbles'))
    name = re.escape(C(cfg, 'ai_name'))
    text = PHOTO.sub(lambda m: f'\n(사진: {m.group(1).strip()})\n', clean(text))
    parts = []
    for p in re.split(r'\n+', text):
        p = re.sub(rf'^{name}\s*[:：]\s*', '', p.strip()).strip().strip('"“”').strip()
        if p:
            parts.append(p)
    if C(cfg, 'one_sentence'):      # 말풍선 하나에 한 문장
        out = []
        for p in parts:
            out += [p] if PHOTO.fullmatch(p) else [x.strip() for x in SENT_END.split(p) if x.strip()]
        parts = out
    while len(parts) > limit:       # 넘치면 뒤에서부터 옆 말풍선과 합침 (말이 잘리지 않게, 사진은 따로)
        i = next((i for i in range(len(parts) - 1, 0, -1)
                  if not PHOTO.fullmatch(parts[i]) and not PHOTO.fullmatch(parts[i - 1])), None)
        if i is None:
            parts = parts[:limit]
            break
        parts[i - 1:i + 1] = [parts[i - 1] + ' ' + parts[i]]
    return parts or ['…']


# ---------------------------------------------------------------- 이모지 반응
REACT = re.compile(r'^\s*\(\s*반응\s*(\d*)\s*[:：]\s*([^()\n]{1,24}?)\s*\)\s*$')


def is_emoji(e):
    return bool(e) and len(e) <= 16 and not re.search(r'[\w가-힣ㄱ-ㅎㅏ-ㅣ\s]', e)


def pull_reactions(text, targets):
    """답 안의 (반응: 😂) / (반응 2: 😂) 줄을 빼내서 [{id, emoji}] 로. targets = 방금 온 내 메시지들 (1번부터)"""
    keep, out = [], {}
    for l in text.split('\n'):
        m = REACT.match(l)
        if not m:
            keep.append(l)
            continue
        n, e = m.group(1), m.group(2).strip()
        if targets and is_emoji(e):
            i = int(n) - 1 if n else len(targets) - 1
            if 0 <= i < len(targets):
                out[targets[i]['id']] = e
    return '\n'.join(keep), [{'id': k, 'emoji': v} for k, v in out.items()]


def react_rule(cfg, targets, recent=()):
    u = C(cfg, 'user_name')
    lines = '\n'.join(f"  {i + 1}) {clip(r.get('text') or '(사진)', 60)}" for i, r in enumerate(targets[-9:]))
    used = ' '.join(dict.fromkeys(recent)) or '(없음)'
    return fix_josa(f"\n# 반응 달기 (선택)\n- {u}이(가) 방금 보낸 메시지에 이모지 하나로 반응을 달 수 있어. "
                    f"캐릭터 성격과 지금 기분에 맞을 때만, 매번 달 필요는 없어.\n"
                    f"- 이모지는 정해진 게 없어. 유니코드 이모지라면 무엇이든 돼 "
                    f"(예: 🥹 🫠 😤 🙄 🫶 🤭 🥺 😳 🤔 👀 💀 🔥 ✨ 🫡 😮‍💨 🙈 💢 🍜 ☔ 🎉 🌙 …). "
                    f"그 메시지 내용, 지금 네 기분, 캐릭터 성격에 가장 딱 맞는 걸 골라. 흔한 ❤️ 😂 👍 만 쓰지 말고 다양하게.\n"
                    f"- 최근에 네가 단 반응: {used} — 같은 걸 되풀이하지 마.\n"
                    f"- 달려면 답장 맨 앞 줄에 (반응: 이모지) 라고 써. 여러 개 중 고르려면 (반응 2: 이모지)처럼 번호를 써.\n"
                    f"- 방금 온 메시지:\n{lines}")


# ---------------------------------------------------------------- 내 메시지에 답장
def new_photos(store, pending):
    out = []
    for r in store['view']:
        if r.get('img') and r['id'] in pending:
            r['_new'] = True
            try:
                with open(path(r['img']), encoding='utf-8') as f:
                    out.append(('image/jpeg', base64.b64encode(unseal(f.read())).decode()))
            except OSError:
                print('[사진 못 읽음]')
    return out[-3:]


def make_chat(store, cfg):
    upto = store.get('answered_upto') or ''
    pending = [r for r in store['view'] if r['from'] == 'me' and r['at'] > upto and not r.get('call')]
    if not pending:
        print('답할 메시지가 없어요.')
        return None
    t = now()
    day = t.strftime('%Y-%m-%d')
    today = len({r['at'] for r in store['chat'] if r['from'] == 'ai' and r['at'][:10] == day})
    if today >= int(C(cfg, 'max_chat_replies_per_day')):
        print('오늘 답장 한도를 넘었어요.')
        return None
    imgs = new_photos(store, {r['id'] for r in pending})
    u = C(cfg, 'user_name')
    prompt = (fix_josa(f"지금은 {date_label(day)} {t.strftime('%H:%M')}. {u}이(가) 메시지를 보냈어. 이어서 답장해.\n\n") +
              f"# 기억 (지금까지 알게 된 것)\n{memory(store)}\n\n"
              f"# 최근 편지\n{clip((store['letters'].get(max(store['letters'] or [''])) or {}).get('body'), 400) or '(없음)'}\n\n"
              f"# 대화 (마지막이 방금 온 메시지)\n{history(store, cfg)}\n\n"
              f"# 쓰는 법\n{names(cfg, P(cfg, 'chat', '짧은 말풍선 1~3개. 메신저처럼 자연스럽게.'))}\n"
              f"- 말풍선마다 줄을 바꿔. 메시지 본문만, 최대 {C(cfg, 'max_bubbles')}줄.\n"
              f"{names(cfg, P(cfg, 'photo', PHOTO_RULE))}")
    if imgs:
        prompt += fix_josa(f'\n- {u}이(가) 사진을 보냈어 (첨부). 사진을 직접 보고 그 내용에 맞게 반응해.')
    targets = pending[-9:]
    recent = [(r.get('react') or {}).get('ai') for r in sorted(store['chat'], key=lambda r: r['at']) if (r.get('react') or {}).get('ai')][-8:]
    prompt += react_rule(cfg, targets, recent)
    text, model = gemini(models(cfg, 'light'), system_prompt(cfg), prompt, temperature=float(C(cfg, 'temperature')),
                         think_level=think(cfg, 'chat'), images=imgs)
    text, reacts = pull_reactions(text, targets)
    at = stamp()
    patch = {'chat': [{'id': new_id('a'), 'from': 'ai', 'text': b, 'at': at, 'model': model} for b in bubbles(cfg, text)],
             'answered_upto': max(r['at'] for r in pending)}
    if reacts:
        patch['reactions'] = reacts
    if C(cfg, 'notify_replies'):
        patch['notify'] = {'kind': 'reply', 'text': patch['chat'][0]['text']}
    mem = make_memory(store, cfg, extra_chat=patch['chat'])
    if mem:
        patch['memory'] = mem
    return patch


# ---------------------------------------------------------------- 편지 · 답글
def make_letter(store, cfg, day, force):
    if day in store['letters'] and not force:
        print('오늘 편지는 이미 있어요.')
        return None
    u = C(cfg, 'user_name')
    prev = sorted(k for k in store['letters'] if k < day)[-1:]
    prompt = (f"오늘은 {date_label(day)}. 하루를 마무리하며 {u}에게 오늘의 편지를 써 줘.\n\n"
              f"# 기억\n{memory(store)}\n\n"
              f"# 지난 편지 (같은 말 되풀이하지 않기)\n{''.join(clip(store['letters'][k]['body'], 500) for k in prev) or '(없음)'}\n\n"
              f"# 오늘 주고받은 메시지\n{history(store, cfg, n=40, days=1) or '(없음)'}\n\n"
              f"# 쓰는 법\n{names(cfg, P(cfg, 'letter', '손편지. 500~900자. 오늘 나눈 이야기를 떠올리며.'))}\n- 편지 본문만 출력.")
    body, model = gemini(models(cfg, 'main'), system_prompt(cfg), prompt, max_tokens=8192,
                         temperature=float(C(cfg, 'temperature')), think_level=think(cfg, 'letter'))
    body = re.sub(r'\*[^*\n]+\*', '', body).strip()
    patch = {'letter': {'date': day, 'body': body, 'at': stamp(), 'model': model, 'replies': []}, 'force': force}
    mem = make_memory(store, cfg, letter=(day, body))
    if mem:
        patch['memory'] = mem
    return patch


def make_reply(store, cfg, day):
    lt = store['letters'].get(day)
    if not lt:
        sys.exit('그 날 편지가 없어요.')
    reps = lt.get('replies') or []
    if not reps or reps[-1]['from'] != 'me':
        print('답할 답장이 없어요.')
        return None
    if sum(1 for r in reps if r['from'] == 'ai') >= int(C(cfg, 'max_letter_replies')):
        print('이 편지에는 답글을 더 달지 않아요.')
        return None
    thread = '\n'.join(f"{who(cfg, r)}: {r['text']}" for r in reps)
    prompt = (fix_josa(f"{date_label(day)}에 네가 쓴 편지와, {C(cfg, 'user_name')}이(가) 거기에 단 답장이야. 마지막 답장에 답글을 써.\n\n") +
              f"# 네 편지\n{lt['body']}\n\n# 답장\n{thread}\n\n"
              f"# 쓰는 법\n{names(cfg, P(cfg, 'reply', '짧은 추신. 2~5문장.'))}\n- 본문만.")
    text, model = gemini(models(cfg, 'light'), system_prompt(cfg), prompt,
                         temperature=float(C(cfg, 'temperature')), think_level=think(cfg, 'letter'))
    text = re.sub(r'\*[^*\n]+\*', '', text).strip()
    return {'reply': {'date': day, 'item': {'id': new_id('r'), 'from': 'ai', 'text': text, 'at': stamp(), 'model': model}}}


# ---------------------------------------------------------------- 기억 (메시지 N개마다 · 편지 쓸 때 · 버튼)
def make_memory(store, cfg, extra_chat=(), letter=None, force=False):
    m = store['memory']
    upto = m.get('upto') or ''
    rows = [r for r in store['view'] if r['at'] > upto] + list(extra_chat)
    if not force and len(rows) < int(C(cfg, 'memory_every')) and not letter:
        return None
    if not rows and not letter:
        return None
    convo = '\n'.join(f"[{r['at'][5:16].replace('T', ' ')}] " + (call_line(store, cfg, r['call']) if r.get('call') else f"{who(cfg, r)}: {r.get('text') or '(사진)'}")
                      for r in rows[-200:])
    lt = f"\n\n# 오늘 쓴 편지\n{letter[1]}" if letter else ''
    u, a = C(cfg, 'user_name'), C(cfg, 'ai_name')
    prompt = (fix_josa(f"아래는 기존 기억과 그 뒤로 나눈 대화야. {a}이(가) {u}와(과) 대화할 때 참고할 기억을 ") +
              f"{C(cfg, 'memory_chars')}자 안쪽으로 다시 정리해 줘.\n"
              f"- {u}에 대해 새로 알게 된 사실, 요즘 상태, 약속·앞으로 있을 일(날짜 포함), 둘 사이에 있었던 중요한 일 위주.\n"
              "- 오래되고 덜 중요한 건 과감히 빼. 기존 기억에 사람이 직접 고친 내용은 존중해.\n"
              "- 짧은 문장 목록으로, 대화에 실제로 나온 것만. 지어내지 마.\n\n"
              f"# 기존 기억\n{m.get('summary') or '(없음)'}\n\n# 새 대화\n{convo or '(없음)'}{lt}")
    try:
        summary, _ = gemini(models(cfg, 'light'), '너는 대화 기록을 간결하게 정리하는 비서야.', prompt, temperature=0.3, think_level='low')
    except SystemExit:
        print('[기억 정리 건너뜀]')
        return None
    last = max([r['at'] for r in rows] or [upto])
    return {'summary': summary.strip(), 'upto': last, 'at': stamp()}


# ---------------------------------------------------------------- 먼저 연락 (선톡) — 30분마다 불려서 때가 됐는지 봄
def in_quiet(cfg, t):
    m = re.fullmatch(r'\s*(\d{1,2}):?(\d{2})?\s*[-~]\s*(\d{1,2}):?(\d{2})?\s*', str(C(cfg, 'nudge_quiet') or ''))
    if not m:
        return False
    a = int(m.group(1)) * 60 + int(m.group(2) or 0)
    b = int(m.group(3)) * 60 + int(m.group(4) or 0)
    x = t.hour * 60 + t.minute
    return a <= x < b if a <= b else (x >= a or x < b)


def make_nudge(store, cfg, force=False):
    if not C(cfg, 'nudge') and not force:
        print('먼저 연락하기가 꺼져 있어요.')
        return None
    t = now()
    missed = [c['id'] for c in store['calls'] if c.get('status') == 'ringing' and c.get('dir') == 'in'
              and c.get('expires') and datetime.fromisoformat(c['expires']) < t]
    if missed:                                      # 안 받은 전화 → 부재중
        print(f'부재중 전화 {len(missed)}통')
        return {'missed': missed}
    if any(c.get('status') in ('ringing', 'active') for c in store['calls']):
        print('통화 중이거나 전화가 울리는 중이에요.')
        return None
    view = store['view']
    if not view:
        print('아직 대화가 없어요.')
        return None
    if any(r['from'] == 'me' and r['at'] > (store.get('answered_upto') or '') and not r.get('call') for r in view):
        print('답장 기다리는 메시지가 있어요.')
        return None
    last = max(r['at'] for r in view)
    lo, hi = float(C(cfg, 'nudge_min_hours')), float(C(cfg, 'nudge_max_hours'))
    if hi < lo:
        lo, hi = hi, lo
    frac = int(hashlib.sha256(last.encode()).hexdigest()[:8], 16) / 0xffffffff     # 마지막 대화마다 정해지는 무작위 간격
    due = datetime.fromisoformat(last) + timedelta(hours=lo + (hi - lo) * frac)
    if not force:
        if t < due:
            print(f'아직 때가 아니에요 ({int((due - t).total_seconds() // 60)}분 남음).')
            return None
        if in_quiet(cfg, t):
            print('조용한 시간이에요.')
            return None
    last_me = max([x['at'] for x in view if x['from'] == 'me'] or [''])
    streak = len({r['at'] for r in view if r.get('nudge') and r['at'] > last_me})     # 내가 답 안 한 선톡이 몇 번 연속인지
    if streak >= int(C(cfg, 'nudge_max_unanswered')) and not force:
        print('답 없는 선톡이 많아서 쉬어요.')
        return None
    day = t.strftime('%Y-%m-%d')
    if len({r['at'] for r in store['chat'] if r['from'] == 'ai' and r['at'][:10] == day}) >= int(C(cfg, 'max_chat_replies_per_day')):
        print('오늘 답장 한도를 넘었어요.')
        return None
    if C(cfg, 'calls') and int.from_bytes(os.urandom(2), 'big') / 65535 < float(C(cfg, 'call_chance')):
        return make_ring(store, cfg)
    u = C(cfg, 'user_name')
    gap = (t - datetime.fromisoformat(last_me or last)).total_seconds() / 3600
    prompt = (fix_josa(f"지금은 {date_label(day)} {t.strftime('%H:%M')}. {u}에게서 마지막 메시지가 온 지 약 {gap:.0f}시간 지났어. "
                       f"이번엔 네가 먼저 {u}에게 메시지를 보내.\n\n") +
              f"# 기억 (지금까지 알게 된 것)\n{memory(store)}\n\n"
              f"# 최근 편지\n{clip((store['letters'].get(max(store['letters'] or [''])) or {}).get('body'), 400) or '(없음)'}\n\n"
              f"# 대화 (마지막이 가장 최근)\n{history(store, cfg)}\n\n"
              f"# 쓰는 법\n{names(cfg, P(cfg, 'nudge', '지금 시각과 요즘 일에 어울리게, 먼저 연락하는 짧은 말풍선 1~3개. 근황을 묻거나 하던 이야기를 잇거나 생각나서 보낸 것처럼 자연스럽게.'))}\n"
              + (fix_josa(f"- 지난번에 먼저 보낸 메시지에 {u}이(가) 아직 답하지 않았어. 재촉하지 말고 가볍게.\n") if streak else '') +
              f"- 말풍선마다 줄을 바꿔. 메시지 본문만, 최대 {C(cfg, 'max_bubbles')}줄.\n"
              f"{names(cfg, P(cfg, 'photo', PHOTO_RULE))}")
    text, model = gemini(models(cfg, 'light'), system_prompt(cfg), prompt, temperature=float(C(cfg, 'temperature')),
                         think_level=think(cfg, 'chat'))
    text, _ = pull_reactions(text, [])
    at = stamp()
    chat = [{'id': new_id('a'), 'from': 'ai', 'text': b, 'at': at, 'model': model, 'nudge': True} for b in bubbles(cfg, text)]
    return {'chat': chat, 'notify': {'kind': 'nudge', 'text': chat[0]['text']}}


# ---------------------------------------------------------------- 전화 (글자로 주고받는 통화)
END_CALL = re.compile(r'^\s*\(\s*끊기\s*\)\s*$')
CALL_STYLE = '전화 통화야. 메신저가 아니라 말로 하는 대화라서 짧고 자연스러운 구어체로, 한 번에 1~3문장.'


def call_prompt(store, cfg, c, first=False):
    t = now()
    u, a = C(cfg, 'user_name'), C(cfg, 'ai_name')
    who_called = f"{u}이(가) 너에게 전화를 걸었어" if c.get('dir') == 'out' else f"네가 {u}에게 전화를 걸었어"
    mins = int((t - datetime.fromisoformat(c['started'])).total_seconds() // 60) if c.get('started') else 0
    talk = '\n'.join(f"{a if l['from'] == 'ai' else u}: {l['text']}" for l in (c.get('lines') or [])[-40:]) or '(아직 없음)'
    return (fix_josa(f"지금은 {date_label(t.strftime('%Y-%m-%d'))} {t.strftime('%H:%M')}. {who_called}. "
                     + ("방금 전화가 연결됐어. 첫마디를 해.\n\n" if first else f"지금 통화 중이야 (통화 {mins}분째).\n\n")) +
            f"# 기억 (지금까지 알게 된 것)\n{memory(store)}\n\n"
            f"# 최근 메시지 대화 (참고)\n{history(store, cfg, n=12)}\n\n"
            + ('' if first else fix_josa(f"# 통화 내용 (마지막이 방금 {u}이(가) 한 말)\n{talk}\n\n")) +
            f"# 쓰는 법 (중요: 지금은 메신저가 아니라 전화 통화야)\n{names(cfg, P(cfg, 'call', CALL_STYLE))}\n"
            "- 이모지, 사진, (괄호) 행동 묘사는 쓰지 마. 실제로 소리 내어 할 말만.\n"
            "- 말 덩어리마다 줄을 바꿔. 최대 3줄.\n"
            + ('' if first else fix_josa(f"- 통화를 끝낼 때가 되면(작별 인사를 했거나 {u}이(가) 끊자고 하면) 마지막 줄에 (끊기) 라고만 써.\n")))


def call_say(store, cfg, c, first=False):
    text, model = gemini(models(cfg, 'light'), system_prompt(cfg), call_prompt(store, cfg, c, first),
                         temperature=float(C(cfg, 'temperature')), think_level='low')
    end = any(END_CALL.match(l) for l in text.split('\n'))
    text = '\n'.join(l for l in text.split('\n') if not END_CALL.match(l))
    text = PHOTO.sub('', text)
    text = re.sub(r'[\U0001F000-\U0001FAFF\u2600-\u27BF\uFE0F\u200D\u2B50\u2764]', '', text)     # 통화엔 이모지 없이
    at = stamp()
    lines = [{'id': new_id('l'), 'from': 'ai', 'text': b, 'at': at, 'model': model}
             for b in bubbles(dict(cfg, max_bubbles=3, one_sentence=False), text) if b != '…' or first]
    return lines, end


def make_call(store, cfg):
    live = [c for c in store['calls'] if c.get('status') == 'active' or (c.get('status') == 'ringing' and c.get('dir') == 'out')]
    if not live:
        print('통화 중인 전화가 없어요.')
        return None
    c = max(live, key=lambda c: c['at'])
    lines = c.get('lines') or []
    if c['status'] == 'ringing':                        # 내가 건 전화 → 받기
        said, end = call_say(store, cfg, c, first=True)
        return {'call': {'id': c['id'], 'answer': True, 'lines': said, 'end': False}}
    if not lines:                                       # 걸려 온 전화를 받았는데 첫마디가 없으면
        said, end = call_say(store, cfg, c, first=True)
        return {'call': {'id': c['id'], 'lines': said, 'end': False}}
    upto = c.get('answered_upto') or ''
    pending = [l for l in lines if l['from'] == 'me' and l['at'] > upto]
    if not pending:
        print('대답할 말이 없어요.')
        return None
    said, end = call_say(store, cfg, c)
    return {'call': {'id': c['id'], 'lines': said, 'answered_upto': max(l['at'] for l in pending), 'end': end}}


def make_ring(store, cfg):
    """캐릭터가 먼저 거는 전화: 울리게 하고, 받았을 때 할 첫마디는 미리 만들어 둠"""
    t = now()
    c = {'id': new_id('c'), 'dir': 'in', 'status': 'ringing', 'at': stamp(t),
         'expires': stamp(t + timedelta(minutes=float(C(cfg, 'call_ring_minutes')))), 'lines': []}
    said, _ = call_say(store, cfg, c, first=True)
    c['lines'] = said
    return {'call_new': c, 'notify': {'kind': 'call', 'text': '📞 전화가 왔어요'}}


def call_secs(c):
    if not c.get('started') or not c.get('ended'):
        return 0
    return max(0, int((datetime.fromisoformat(c['ended']) - datetime.fromisoformat(c['started'])).total_seconds()))


def call_record(store, c):
    rid = 'k' + c['id']
    if any(r.get('id') == rid for r in store['chat']):
        return
    store['chat'].append({'id': rid, 'from': 'ai' if c.get('dir') == 'in' else 'me', 'text': '', 'at': c.get('ended') or c['at'],
                          'call': {'id': c['id'], 'status': c['status'], 'dur': call_secs(c)},
                          **({'nudge': True} if c.get('dir') == 'in' else {})})


# ---------------------------------------------------------------- 폰 알림 (웹 푸시: RFC 8291 aes128gcm + VAPID) — 내용은 폰만 풀 수 있게 암호화
def _ub64(s):
    return base64.urlsafe_b64decode(s + '=' * (-len(s) % 4))


def _hkdf(salt, ikm, info, n):
    prk = hmac.new(salt, ikm, hashlib.sha256).digest()
    return hmac.new(prk, info + b'\x01', hashlib.sha256).digest()[:n]


def push_encrypt(payload: bytes, p256dh: str, auth: str):
    ua_pub = _ub64(p256dh)
    as_key = ec.generate_private_key(ec.SECP256R1())
    as_pub = as_key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    shared = as_key.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_pub))
    ikm = _hkdf(_ub64(auth), shared, b'WebPush: info\x00' + ua_pub + as_pub, 32)
    salt = os.urandom(16)
    cek = _hkdf(salt, ikm, b'Content-Encoding: aes128gcm\x00', 16)
    nonce = _hkdf(salt, ikm, b'Content-Encoding: nonce\x00', 12)
    body = AESGCM(cek).encrypt(nonce, payload + b'\x02', None)
    return salt + (4096).to_bytes(4, 'big') + bytes([len(as_pub)]) + as_pub + body


def vapid_header(endpoint, priv_b64):
    key = ec.derive_private_key(int.from_bytes(_ub64(priv_b64.strip()), 'big'), ec.SECP256R1())
    pub = key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    u = urllib.parse.urlsplit(endpoint)
    repo = os.environ.get('GITHUB_REPOSITORY', 'talk/talk').split('/')
    claims = {'aud': f'{u.scheme}://{u.netloc}', 'exp': int(time.time()) + 12 * 3600, 'sub': f'https://{repo[0]}.github.io/{repo[-1]}/'}
    head = _b64url(json.dumps({'typ': 'JWT', 'alg': 'ES256'}).encode())
    body = _b64url(json.dumps(claims).encode())
    r, s_ = decode_dss_signature(key.sign(f'{head}.{body}'.encode(), ec.ECDSA(hashes.SHA256())))
    sig = _b64url(r.to_bytes(32, 'big') + s_.to_bytes(32, 'big'))
    return f'vapid t={head}.{body}.{sig}, k={_b64url(pub)}'


def notify(patch, cfg):
    n = patch.get('notify')
    if not n:
        return
    priv = os.environ.get('VAPID_PRIVATE_KEY', '').strip()
    if not priv:
        print('[알림] VAPID_PRIVATE_KEY 가 없어서 건너뜀')
        return
    subs = (load(PUSH, None) or {}).get('subs') or []
    if not subs:
        print('[알림] 알림을 켠 기기가 없어요')
        return
    body = n.get('text') if C(cfg, 'notify_preview') else '새 메시지가 왔어요'
    if n.get('kind') in ('ping', 'call'):
        body = n.get('text')
    data = json.dumps({'title': C(cfg, 'ai_name'), 'body': clip(body, 120), 'tag': 'talk-' + n.get('kind', 'msg')}, ensure_ascii=False).encode()
    for i, sub in enumerate(subs):
        try:
            req = urllib.request.Request(sub['endpoint'], data=push_encrypt(data, sub['keys']['p256dh'], sub['keys']['auth']), method='POST', headers={
                'Content-Type': 'application/octet-stream', 'Content-Encoding': 'aes128gcm', 'TTL': '43200', 'Urgency': 'high',
                'Authorization': vapid_header(sub['endpoint'], priv)})
            with urllib.request.urlopen(req, timeout=20) as r:
                print(f'[알림] 기기 {i + 1}: {r.status}')
        except urllib.error.HTTPError as e:
            print(f'[알림] 기기 {i + 1}: HTTP {e.code}' + (' (만료됨 — 그 기기에서 알림을 다시 켜 주세요)' if e.code in (404, 410) else ''))
        except Exception as e:
            print(f'[알림] 기기 {i + 1}: {type(e).__name__}')


# ---------------------------------------------------------------- 결과 덧붙이기
def archive(chat):
    month = now().strftime('%Y-%m')
    by = {}
    for r in chat:
        if r['at'][:7] < month:
            by.setdefault(r['at'][:7], []).append(r)
    for mth, rows in by.items():
        f = f'{ARCHIVE}chat-{mth}.json'
        old = load(f, None) or {'month': mth, 'chat': []}
        have = {x.get('id'): x for x in old['chat']}
        changed = not os.path.exists(path(f))
        for r in rows:
            if have.get(r['id']) != r:
                have[r['id']] = r
                changed = True
        if changed:
            write(f, {'month': mth, 'chat': sorted(have.values(), key=lambda x: x.get('at', ''))})


def apply(store, patch):
    store.pop('view', None)
    ids = {r.get('id') for r in store['chat']}
    for r in patch.get('chat') or []:
        if r['id'] not in ids:
            store['chat'].append(r)
    if patch.get('answered_upto') and patch['answered_upto'] > (store.get('answered_upto') or ''):
        store['answered_upto'] = patch['answered_upto']
    lt = patch.get('letter')
    if lt and (lt['date'] not in store['letters'] or patch.get('force')):
        store['letters'][lt['date']] = lt
    rp = patch.get('reply')
    if rp and rp['date'] in store['letters']:
        reps = store['letters'][rp['date']].setdefault('replies', [])
        if rp['item']['id'] not in {x.get('id') for x in reps}:
            reps.append(rp['item'])
    calls = store.setdefault('calls', [])
    nc = patch.get('call_new')
    if nc and not any(c['id'] == nc['id'] for c in calls) and not any(c.get('status') in ('ringing', 'active') for c in calls):
        calls.append(nc)
    cp = patch.get('call')
    c = next((c for c in calls if c['id'] == cp['id']), None) if cp else None
    if c and c.get('status') in ('ringing', 'active'):
        if cp.get('answer') and c['status'] == 'ringing' and c.get('dir') == 'out':
            c['status'] = 'active'
            c['started'] = (cp.get('lines') or [{}])[0].get('at') or stamp()
        if c['status'] == 'active':
            have = {l.get('id') for l in c.setdefault('lines', [])}
            c['lines'] += [l for l in cp.get('lines') or [] if l['id'] not in have]
            if cp.get('answered_upto') and cp['answered_upto'] > (c.get('answered_upto') or ''):
                c['answered_upto'] = cp['answered_upto']
            if cp.get('end'):
                c['status'], c['ended'] = 'ended', stamp()
                call_record(store, c)
    for cid in patch.get('missed') or []:
        c = next((c for c in calls if c['id'] == cid), None)
        if c and c.get('status') == 'ringing':
            c['status'], c['ended'] = 'missed', c.get('expires') or stamp()
            call_record(store, c)
    for x in patch.get('reactions') or []:
        r = next((r for r in store['chat'] if r.get('id') == x['id']), None)
        if r is not None:
            r.setdefault('react', {})['ai'] = x['emoji']
    if patch.get('memory'):
        old = store.get('memory') or {}
        if old.get('summary'):
            log = store.setdefault('memory_log', [])
            if not any(x.get('summary') == old['summary'] for x in log):
                log.append(old)
            store['memory_log'] = log[-40:]
        store['memory'] = patch['memory']
    archive(store['chat'])                       # 지난달까지 대화는 월별 기록으로 (지워지기 전에)
    store['calls'] = [c for c in calls if c['at'][:10] >= (now() - timedelta(days=KEEP_DAYS)).strftime('%Y-%m-%d')]
    cut = (now() - timedelta(days=KEEP_DAYS)).strftime('%Y-%m-%d')
    store['chat'] = sorted((r for r in store['chat'] if r['at'][:10] >= cut), key=lambda r: r['at'])
    store['updated_at'] = stamp()
    return store


def main():
    global TZ
    ap = argparse.ArgumentParser()
    ap.add_argument('mode', choices=['chat', 'letter', 'reply', 'memory', 'nudge', 'ping', 'call', 'apply', 'notify'])
    ap.add_argument('patch', nargs='?')
    ap.add_argument('--date', default='')
    ap.add_argument('--force', action='store_true')
    ap.add_argument('--out')
    a = ap.parse_args()
    cfg = load(CONFIG, None) or {}
    try:
        TZ = ZoneInfo(C(cfg, 'timezone'))
    except Exception:
        pass
    if a.mode == 'notify':
        try:
            with open(a.patch, encoding='utf-8') as f:
                notify(json.load(f), cfg)
        except (OSError, TypeError):
            print('보낼 알림이 없어요.')
        return
    if a.mode == 'apply':
        try:
            with open(a.patch, encoding='utf-8') as f:
                patch = json.load(f)
        except (OSError, TypeError):
            print('덧붙일 결과가 없어요.')
            return
        if not set(patch) - {'notify'}:          # 알림 시험처럼 저장할 게 없으면 그대로
            print('저장할 것 없음')
            return
        write(STORE, apply(load_store(), patch))
        print('저장했어요.')
        return
    if not cfg:
        sys.exit(f'{CONFIG} 를 읽지 못했어요. 사이트 설정에서 먼저 저장해 주세요.')
    store = load_store()
    if a.mode == 'chat':
        patch = make_chat(store, cfg)
    elif a.mode == 'nudge':
        patch = make_nudge(store, cfg, force=a.force)
    elif a.mode == 'call':
        patch = make_call(store, cfg)
    elif a.mode == 'ping':
        patch = {'notify': {'kind': 'ping', 'text': '알림 시험이에요 🔔 잘 보이면 성공!'}}
    elif a.mode == 'letter':
        patch = make_letter(store, cfg, a.date or letter_day(), a.force)
    elif a.mode == 'reply':
        patch = make_reply(store, cfg, a.date or letter_day())
    else:
        mem = make_memory(store, cfg, force=True)
        patch = {'memory': mem} if mem else None
    if patch and a.out:
        write_plain(a.out, patch)
        print('만들었어요.')


if __name__ == '__main__':
    main()
