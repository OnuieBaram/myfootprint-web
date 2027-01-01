'use strict';
/* MyFootPrint 웹 — UI/저장/재생/녹화. 순수 로직은 core.js. 서버 없이 브라우저에만 데이터가 저장된다. */
const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtKm = m => (m / 1000).toFixed(2) + ' km';

function toast(msg, ms = 4000) {
  const t = $('#toast'); t.textContent = msg; t.style.display = 'block';
  clearTimeout(toast._t); toast._t = setTimeout(() => t.style.display = 'none', ms);
}

// ---------- IndexedDB ----------
const DB = {
  _db: null,
  open() {
    if (this._db) return Promise.resolve(this._db);
    return new Promise((res, rej) => {
      const r = indexedDB.open('trekreplay', 1);
      r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('trips', { keyPath: 'id', autoIncrement: true }); d.createObjectStore('kv'); };
      r.onsuccess = () => { this._db = r.result; res(this._db); };
      r.onerror = () => rej(r.error);
    });
  },
  async tx(store, mode, fn) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const t = db.transaction(store, mode), s = t.objectStore(store); const req = fn(s);
      t.oncomplete = () => res(req && req.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  },
  get: (store, key) => DB.tx(store, 'readonly', s => s.get(key)),
  all: store => DB.tx(store, 'readonly', s => s.getAll()),
  put: (store, val, key) => DB.tx(store, 'readwrite', s => key === undefined ? s.put(val) : s.put(val, key)).then(r => (DB.changed(store, key), r)),
  del: (store, key) => DB.tx(store, 'readwrite', s => s.delete(key)).then(r => (DB.changed(store, key), r)),
  /** 트립·지도 키가 바뀌면 폴더 자동 백업을 깨운다 */
  changed(store, key) { if ((store === 'trips' || (store === 'kv' && String(key).startsWith('byok'))) && typeof AutoSave !== 'undefined') AutoSave.kick(); },
};

// ---------- 설정: BYOK 키는 비추출(non-extractable) AES-GCM으로 암호화해 저장 ----------
const Settings = {
  async masterKey() {
    let k = await DB.get('kv', 'masterKey');
    if (!k) { k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']); await DB.put('kv', k, 'masterKey'); }
    return k;
  },
  async saveKey(plain, status) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await this.masterKey(), new TextEncoder().encode(plain));
    await DB.put('kv', { iv, ct, status }, await this.keyName());
    const me = License.user(); if (me) localStorage.removeItem('byok_deleted:' + me); // 키를 다시 넣으면 "키 지움" 표시를 푼다
  },
  /** 지도 키는 아이디(로그인한 이메일)마다 따로 둔다. 예전 공용 키는 처음 읽는 아이디의 것으로 옮긴다(앱과 같은 규칙) */
  async keyName() {
    await License.ready; const e = License.user(); if (!e) return 'byok';
    const k = 'byok:' + e;
    if (!(await DB.get('kv', k))) { const old = await DB.get('kv', 'byok'); if (old) { await DB.put('kv', old, k); await DB.del('kv', 'byok'); } }
    return k;
  },
  // 안드로이드 앱에 내장됐을 때는 앱 설정의 키를 메모리로만 받아 쓴다(웹 저장소에 남기지 않음).
  memKey: null, memStatus: 'VALID',
  /**
   * 앱 기본 지도 키(Core.builtinKey). 웹은 빌드 때 만든 mapbox-builtin.js(저장소에 안 넣음)의 self.MFP_BUILTIN,
   * 앱 안에서는 앱이 키를 mapKey()로 넘겨 주므로 안내 문구용 상태만 builtinKeyState()로 받는다.
   */
  builtin() {
    if (typeof AndroidBridge !== 'undefined') { try { const s = (AndroidBridge.builtinKeyState && AndroidBridge.builtinKeyState()) || '', [st, txt] = s.split(':'); return st === 'on' ? { state: 'on', untilText: txt } : st === 'expired' ? { state: 'expired', endText: txt } : { state: 'none' }; } catch { return { state: 'none' }; } }
    return Core.builtinKey(self.MFP_BUILTIN, Date.now());
  },
  biStatus: 'VALID',
  /** 내 키가 확인(VALID)됐으면 내 키, 아니면 기한 안의 앱 기본 키(앱과 같은 순서) */
  async usingBuiltin() { if (this.memKey) return false; const b = await DB.get('kv', await this.keyName()); return !(b && b.status === 'VALID') && this.builtin().state === 'on'; },
  async plainKey() {
    if (this.memKey) return this.memKey;
    if (await this.usingBuiltin()) return this.builtin().key;
    const b = await DB.get('kv', await this.keyName()); if (!b) return null;
    try { return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.iv }, await this.masterKey(), b.ct)); } catch { return null; }
  },
  async config() { if (this.memKey) return { hasKey: true, status: this.memStatus }; if (await this.usingBuiltin()) return { hasKey: true, status: this.biStatus, builtin: true }; const b = await DB.get('kv', await this.keyName()); return b ? { hasKey: true, status: b.status } : { hasKey: false, status: 'UNVERIFIED' }; },
  async setStatus(status) { if (this.memKey) { this.memStatus = status; return; } if (await this.usingBuiltin()) { this.biStatus = status; return; } const k = await this.keyName(), b = await DB.get('kv', k); if (b) { b.status = status; await DB.put('kv', b, k); } },
  /** 사용자가 지운 키는 폴더 자동 백업에 남아 있어도 되살리지 않는다(앱 SettingsStore.keyDeleted와 같은 규칙) */
  clearKey: async () => { const k = await Settings.keyName(), me = License.user(); if (me) localStorage.setItem('byok_deleted:' + me, '1'); return DB.del('kv', k); },
  keyDeleted: email => !!email && localStorage.getItem('byok_deleted:' + License.normEmail(email)) === '1',
  /** 탈퇴: 키와 "키 지움" 표시를 함께 지워, 다시 가입하면 처음과 같게 한다 */
  clearKeyFor: email => { localStorage.removeItem('byok_deleted:' + License.normEmail(email)); return DB.del('kv', 'byok:' + License.normEmail(email)); },
  audio: () => DB.get('kv', 'audio'),
  saveAudio: (file) => DB.put('kv', { blob: file, name: file.name }, 'audio'),
  clearAudio: () => DB.del('kv', 'audio'),
  /** 음악에서 쓸 구간(초). 영상·재생은 이 구간만 쓰고, 영상이 더 길면 이 구간을 반복한다 */
  setAudioRange: async (start, end) => { const a = await DB.get('kv', 'audio'); if (a) await DB.put('kv', { ...a, start, end }, 'audio'); },
  get testOffline() { return localStorage.getItem('testOffline') === '1'; },
  set testOffline(v) { localStorage.setItem('testOffline', v ? '1' : '0'); },
  get season() { return localStorage.getItem('season') === 'winter' ? 'winter' : ''; }, // 예전에 고른 봄·여름·가을은 기본으로
  set season(v) { localStorage.setItem('season', v); },
  get video() { try { return Core.videoOptions(JSON.parse(localStorage.getItem('videoOpts') || '{}')); } catch { return Core.videoOptions(); } },
  set video(v) { localStorage.setItem('videoOpts', JSON.stringify(v)); },
  get mapLook() { return localStorage.getItem('mapLook') || 'sat'; },
  set mapLook(v) { localStorage.setItem('mapLook', v); },
  /** 지도 글자: place = 지명만(건물·가게·길 이름 숨김, 기본), all = 전부, none = 끄기 */
  get mapLabels() { const v = localStorage.getItem('mapLabels'); return ['all', 'place', 'none'].includes(v) ? v : 'place'; },
  set mapLabels(v) { localStorage.setItem('mapLabels', v); },
  // 키 없이 쓰는 3D(OpenFreeMap + 공개 고도 타일). 기본은 켜짐(사용자가 끄면 '0'을 저장). 끄면 외부 요청 없이 기본 2.5D.
  get keyless() { return localStorage.getItem('keyless') !== '0'; },
  set keyless(v) { localStorage.setItem('keyless', v ? '1' : '0'); },
};
const isOnline = () => navigator.onLine && !Settings.testOffline;

// ---------- 탭 ----------
function showTab(name) {
  document.body.dataset.tab = name; document.body.classList.toggle('hasTrip', !!Replay.trip);
  document.querySelectorAll('main section').forEach(s => s.classList.toggle('show', s.id === name));
  document.querySelectorAll('nav button').forEach(b => { const on = b.dataset.tab === (name === 'import' ? 'trips' : name); b.classList.toggle('active', on); if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  { const nb = document.querySelector(`nav button[data-tab="${name === 'import' ? 'trips' : name}"] svg`); $('#pageIcon').innerHTML = nb ? nb.outerHTML : ''; }
  $('#pageTitle').textContent = { trips: '트립', import: importState.edit ? '트립 수정' : '새 트립', record: '기록', replay: '재생', settings: '설정' }[name] || '';
  $('#hdAdd').hidden = name !== 'trips'; $('#hdBack').hidden = name !== 'import';
  const cr = $('#credit'); if (cr) { cr.hidden = true; const v = $('#appVer'); if (v) v.textContent = APP_VERSION; } // 만든 사람·배포 안내는 설정 페이지에만 있다(트립 페이지에는 두지 않음)
  if (name !== 'import' && importState.edit) importState = { gpx: [], photos: [] }; // 수정 도중 다른 화면으로 가면 수정 상태를 버린다
  if (name !== 'replay') Replay.stop();
  if (name === 'trips') renderTrips(); if (name === 'import') renderImport(); if (name === 'record') renderRecord(); if (name === 'settings') renderSettings(); if (name === 'replay') Replay.render();
  scrollTo(0, 0);
}
/** 탭 누름. 재생은 보던 트립(없으면 가장 최근 트립)을 연다. 앱 안의 재생 화면에서는 앱이 그 탭을 연다 */
async function goTab(name) {
  if (window.AndroidBridge) { if (name === 'replay') return; if (Replay.recording) { toast('영상을 만드는 중입니다. 끝난 뒤에 옮겨 주세요.'); return; } if (AndroidBridge.goTab) AndroidBridge.goTab(name); return; }
  if (name === 'replay' && !(Replay.trip && await DB.get('trips', Replay.trip.id))) { const t = (await Backup.mine()).sort((a, b) => b.createdAt - a.createdAt)[0]; if (t) await Replay.open(t.id); else Replay.trip = null; }
  showTab(name);
}
document.querySelectorAll('nav button').forEach(b => b.onclick = () => goTab(b.dataset.tab));
$('#hdAdd').onclick = () => { if (importState.edit) importState = { gpx: [], photos: [] }; showTab('import'); }; $('#hdBack').onclick = () => showTab('trips');

// ---------- 고르기 창 · 도움말 (?) ----------
/** 아래에서 올라오는 고르기 창. items = [이름, 할 일, 'on'|'red'|''] */
function sheetPop(title, items) {
  const back = document.activeElement, bg = document.createElement('div'); bg.className = 'sheetPop';
  bg.innerHTML = `<div class="box" role="dialog" aria-modal="true" aria-label="${esc(title)}"><p>${esc(title)}</p>${items.map(([t, , c, icon], i) => `<button type="button" data-i="${i}" class="${c || ''}">${icon ? `<span class="optIc">${icon}</span>` : ''}${esc(t)}</button>`).join('')}</div><div class="box"><button type="button"><b>취소</b></button></div>`;
  const key = e => { if (e.key === 'Escape') close(); }, close = () => { bg.remove(); document.removeEventListener('keydown', key); if (back && back.isConnected) back.focus(); };
  bg.onclick = e => { const b = e.target.closest('button'); if (e.target !== bg && !b) return; close(); if (b && b.dataset.i) items[+b.dataset.i][1](); };
  document.addEventListener('keydown', key); (document.fullscreenElement || document.body).appendChild(bg); (bg.querySelector('.on') || bg.querySelector('button')).focus();
}
/** 도움말 (?) 단추와 팝업. 자세한 설명은 여기에만 두고 화면에는 짧은 이름만 보인다(앱 HelpButton과 같은 글) */
const HELP = {
  account: ['사용 인증', () => `<p>이메일과 비밀번호 확인 값은 이 기기에만 저장됩니다(비밀번호는 저장하지 않음).</p><p>로그아웃하면 다시 로그인해야 하고, 다른 이메일로 로그인하면 이 기기의 다른 사람 트립은 보이지 않습니다.</p><p>비밀번호를 바꾸려면 로그아웃한 뒤 "사용 등록"에서 같은 이메일로 새 비밀번호를 정하세요.</p><p>사용 기간에는 제한이 없습니다. (Mapbox 3D 지도의 게스트 키만 기한이 있습니다.)</p>`],
  rd: ['재생 기본 설정', () => '<p>재생 화면의 설정(⚙)과 같은 항목입니다. 여기서 바꾸면 기본값이 됩니다.</p><p>재생 화면 설정에서 "전체설정으로 적용하기"를 누르면 그 재생에 적용됩니다.</p><p>음악은 아래 "배경 음악"에서 고릅니다.</p>'],
  sync: ['전체 설정과 맞추기', () => '<p>전체설정에 적용하기: 지금 재생 설정을 전체 설정(기본값)으로 저장합니다.</p><p>전체설정으로 적용하기: 전체 설정 값을 지금 재생에 적용합니다.</p>'],
  len: ['재생 시간', () => '<p>1배 속도로 재생할 때 걸리는 시간입니다. "자동"은 산행 시간에 맞춰 정합니다.</p>'],
  camMode: ['드론 위치', () => '<p>자동 연출: 다양한 각도로 바꿔 가며 보여 줍니다.<br>뒤에서 따라가기: 걷는 방향 뒤에서 봅니다.<br>선회: 주위를 천천히 돕니다.<br>위에서 내려보기: 지도처럼 봅니다.<br>직접 조작: 손으로 지도를 움직입니다.</p>'],
  labels: ['지도 글자', () => '<p>"지명만"은 건물·가게·길 이름을 숨기고 산·마을 이름만 보여 줍니다.</p>'],
  season: ['계절 분위기', () => '<p>위성 지도의 색감만 바꿉니다. 실제 그 계절의 사진은 아닙니다.</p>'],
  key: ['Mapbox 키', () => '<p>mapbox.com에서 무료로 받은 공개 토큰(pk.…)을 넣으면 Mapbox 3D 지도로 재생합니다. 넣지 않아도 모든 기본 기능을 쓸 수 있습니다.</p><p>키는 이 브라우저에 암호화(AES-GCM, 추출 불가 키)해 저장하고, 개발자는 수집하지 않습니다. 앱 기본 지도 키는 정해진 날까지만 임시로 제공합니다.</p><p>지도 사용에 따른 요금과 한도는 키 소유자 본인에게 부과됩니다. 내 키 3D 화면을 영상으로 만들 때 지도 화면의 녹화·공유가 Mapbox 약관에 맞는지는 키 소유자가 확인해야 합니다.</p>'],
  keyless: ['키 없이 3D 지도', () => '<p>기본은 켜져 있습니다. 켜 두면 이 브라우저가 외부 무료 공개 서비스에 직접 접속합니다: 지도 라이브러리(unpkg.com), 위성영상(tiles.maps.eox.at), 지도 타일(tiles.openfreemap.org), 기록 화면·트립 목록의 평면 지도(tile.openstreetmap.org), 고도 타일(s3.amazonaws.com).</p><p>이 서버들에는 사용자의 IP와 보고 있는 지도 영역이 전달될 수 있고, 트립 파일·사진은 전송되지 않습니다. 끄면 기본 2.5D로만 동작하며 외부 요청이 없습니다.</p><p>위성영상 Sentinel-2 cloudless by EOX(CC BY-NC-SA 4.0, 비상업용) · 지도 데이터 © OpenStreetMap contributors, OpenMapTiles, OpenFreeMap · 지형 Mapzen/AWS Terrain Tiles.</p><p>무료 서비스라 응답 속도·가용성을 보장하지 않으며, 실패하면 자동으로 2.5D로 바뀝니다. 내 Mapbox 키가 유효하면 키 쪽이 우선합니다.</p>'],
  audio: ['배경 음악', () => '<p>이 앱은 음악을 제공하지 않습니다. 선택한 음악의 사용·공유에 대한 저작권 책임은 사용자에게 있습니다.</p><p>재생 화면 설정(⚙)에서 음악의 어느 구간을 쓸지 고를 수 있습니다.</p>'],
  backup: ['백업 파일', () => '<p>내 트립과 사진을 파일 하나(zip)로 저장합니다. 브라우저 데이터를 지우거나 다른 PC·폰으로 옮길 때 "백업 불러오기"로 되살릴 수 있고, 앱에서 만든 백업도 불러올 수 있습니다.</p><p>파일은 이 기기에만 저장되고 밖으로 보내지 않습니다. 이미 있는 트립(이름과 시작 시각이 같음)은 건너뜁니다.</p>'],
  autosave: ['자동 백업', () => '<p>폴더를 한 번 고르면 트립을 저장하거나 고칠 때마다 그 폴더의 MyFootPrint 폴더에 아이디별·트립별로 자동 저장합니다(경로 GPX, 트립 정보, 재생용으로 줄인 사진). 앱과 같은 구조라 폰의 Documents/MyFootPrint 폴더를 PC로 옮겨 와 골라도 됩니다.</p><p>사진은 사진이 아닌 파일로 저장하고, 지도 키는 비밀번호로 암호화합니다.</p><p>브라우저를 다시 열면 같은 아이디로 로그인할 때 그 폴더를 계속 사용할지 묻습니다. 브라우저 데이터를 지운 뒤에는 "폴더 고르기"로 그 폴더를 고르면 되살아납니다.</p>'],
  offline: ['오프라인으로 간주', () => '<p>실제 네트워크를 끄지 않고도 3D 지도가 기본 2.5D로 바뀌는 동작을 확인하는 시험용 설정입니다.</p>'],
  privacy: ['개인정보', () => '<p>트립·사진 정보는 이 브라우저의 저장소(IndexedDB)에만 저장되며 서버로 전송되지 않습니다. 3D 지도를 켠 경우에만 지도 제공업체에 지도 요청이 전송됩니다.</p>'],
};
const helpBtn = k => `<button type="button" class="q" data-help="${k}" aria-label="${esc(HELP[k][0])} 도움말"></button>`;
document.addEventListener('click', e => {
  const q = e.target.closest && e.target.closest('[data-help]'); if (!q) return; e.preventDefault(); e.stopPropagation();
  const [title, body] = HELP[q.dataset.help], d = document.createElement('div'); d.className = 'dlgBack';
  d.innerHTML = `<div class="dlg" role="dialog" aria-modal="true" aria-label="${esc(title)}"><h3>${esc(title)}</h3>${body()}<div class="row dlgBtns"><button class="primary" type="button">확인</button></div></div>`;
  const key = ev => { if (ev.key === 'Escape') close(); }, close = () => { d.remove(); document.removeEventListener('keydown', key); if (q.isConnected) q.focus(); };
  d.onclick = ev => { if (ev.target === d || ev.target.closest('.dlgBtns')) close(); }; document.addEventListener('keydown', key); (document.fullscreenElement || document.body).appendChild(d); d.querySelector('button').focus();
}, true);
/** 묶음 목록의 한 줄들 */
const svgI = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const CHEV = '<svg class="cv" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>';
const RI = { play: svgI('<circle cx="12" cy="12" r="9"/><path d="M10 8.5v7l5.5-3.5z" fill="currentColor"/>'), time: svgI('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>'), walk: svgI('<path d="M2.5 19.5L9 4.5l4.5 9 2.5-4.5 5.5 10.5z"/>'), cam: svgI('<path d="M4 8h4l1.5-2.5h5L16 8h4v11H4z"/><circle cx="12" cy="13" r="3.4"/>'), map: svgI('<path d="M4 6l5-2 6 2 5-2v14l-5 2-6-2-5 2zM9 4v14M15 6v14"/>'), text: svgI('<path d="M5 7V5h14v2M12 5v14M9 19h6"/>'), sun: svgI('<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6L7 7M17 17l1.4 1.4M18.4 5.6L17 7M7 17l-1.4 1.4"/>'),
  film: svgI('<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M8 5v14M16 5v14M4 12h16"/>'), drone: svgI('<rect x="9.5" y="10" width="5" height="4" rx="1.2"/><path d="M9.5 11L5.8 7.8M14.5 11l3.7-3.2M9.5 13l-3.7 3.2M14.5 13l3.7 3.2"/><circle cx="4.5" cy="6.5" r="2.2"/><circle cx="19.5" cy="6.5" r="2.2"/><circle cx="4.5" cy="17.5" r="2.2"/><circle cx="19.5" cy="17.5" r="2.2"/>'), zoom: svgI('<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>'), key: svgI('<circle cx="8" cy="15" r="4"/><path d="M11 12l8-8M16 7l3 3"/>'), note: svgI('<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>'), save: svgI('<path d="M12 4v11M8 11.5l4 4 4-4M5 20h14"/>'), load: svgI('<path d="M12 16V5M8 8.5l4-4 4 4M5 20h14"/>'), dir: svgI('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'), info: svgI('<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>'), pin: svgI('<path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/>'), lock: svgI('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>') };
const ic = (k, gy) => `<span class="ic${gy ? ' gy' : ''}">${RI[k]}</span>`;
const swRow = (icon, label, id, on, help) => `<label class="sRow">${icon}<span class="tx">${label}</span>${help ? helpBtn(help) : ''}<input type="checkbox" role="switch" class="switch" id="${id}" ${on ? 'checked' : ''}></label>`;
const actRow = (icon, label, id, o = {}) => `<button type="button" class="sRow" id="${id}"${o.off ? ' disabled' : ''}>${icon}<span class="tx">${label}</span>${o.val ? `<span class="vl">${o.val}</span>` : ''}${CHEV}</button>`;
function updateNet() { const b = $('#netBadge'); b.textContent = isOnline() ? '온라인' : '오프라인' + (Settings.testOffline ? ' (테스트)' : ''); b.className = 'badge warn'; b.hidden = isOnline(); } // 온라인이 보통이므로 오프라인일 때만 알린다
addEventListener('online', () => { updateNet(); }); addEventListener('offline', () => { updateNet(); });

// ---------- 트립 목록 ----------
/**
 * 트립 목록: 카드마다 "재생 첫 화면"(시작 지점의 경로 화면)과 주요 사진 최대 3장을 한 장의 표지로 보여 준다.
 * 사진은 시간순으로 고르게 뽑는다.
 */
let coverUrls = [];
/**
 * 트립 목록 표지: 키 없는 위성 타일(EOX)을 45도쯤 비스듬히 본 모습으로, 전체 경로가 들어가게 그린다(앱 StaticCover.kt와 같은 계산).
 * 평면 지도(경로 포함)를 만든 뒤 한 줄씩 원근에 맞춰 늘려 그린다. 만든 그림은 이번 세션 동안 기억한다. 실패하면 null.
 */
const COVER_CACHE = new Map();
function obliqueCover(t, aspect) {
  const a = Math.max(6, Math.min(16, Math.floor(aspect * 4))), key = t.id + ':' + t.points.length + ':' + (t.points[t.points.length - 1].t | 0) + ':' + a; // 칸 비율(0.25 단위)대로 그려 잘리지 않게
  if (!COVER_CACHE.has(key)) COVER_CACHE.set(key, makeObliqueCover(t.points, a / 4).catch(() => null));
  return COVER_CACHE.get(key);
}
/** 2D 지도(위에서 본 위성 지도) 위에 경로만 그린 그림. 사진이 있는 트립 표지의 오른쪽 위 칸 */
function flatCover(t, aspect) {
  const a = Math.max(4, Math.min(16, Math.round(aspect * 4))), key = 'g' + t.id + ':' + t.points.length + ':' + (t.points[t.points.length - 1].t | 0) + ':' + a;
  if (!COVER_CACHE.has(key)) COVER_CACHE.set(key, makeFlatCover(t.points, a / 4).catch(() => null));
  return COVER_CACHE.get(key);
}
async function makeFlatCover(pts, aspect) {
  const H = 300, W = Math.max(240, Math.min(900, Math.floor(H * aspect)));
  const wx = (lon, z) => (lon + 180) / 360 * 256 * 2 ** z;
  const wy = (lat, z) => { const r = Math.max(-85, Math.min(85, lat)) * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 256 * 2 ** z; };
  const lons = pts.map(p => p.lon), lats = pts.map(p => p.lat), lon0 = Math.min(...lons), lon1 = Math.max(...lons), lat0 = Math.min(...lats), lat1 = Math.max(...lats);
  let z = 3; for (let zz = 14; zz >= 3; zz--) if (wx(lon1, zz) - wx(lon0, zz) <= W - 44 && wy(lat0, zz) - wy(lat1, zz) <= H - 44) { z = zz; break; } // 경로가 칸 안에 들어오는 가장 큰 확대
  const cx = (wx(lon0, z) + wx(lon1, z)) / 2, cy = (wy(lat0, z) + wy(lat1, z)) / 2, left = cx - W / 2, top = cy - H / 2;
  const out = document.createElement('canvas'); out.width = W; out.height = H; const g = out.getContext('2d');
  g.fillStyle = '#e8e6e0'; g.fillRect(0, 0, W, H); // 평면 일반 지도(OpenStreetMap)
  const n = 2 ** z, jobs = [];
  for (let ty = Math.floor(top / 256); ty <= Math.floor((top + H) / 256); ty++) for (let tx = Math.floor(left / 256); tx <= Math.floor((left + W) / 256); tx++) {
    if (ty < 0 || ty >= n) continue;
    jobs.push(new Promise(ok => { const im = new Image(); im.crossOrigin = 'anonymous'; im.onload = () => { g.drawImage(im, tx * 256 - left, ty * 256 - top, 256, 256); ok(1); }; im.onerror = () => ok(0);
      im.src = `https://tile.openstreetmap.org/${z}/${((tx % n) + n) % n}/${ty}.png`; }));
  }
  if (!(await Promise.all(jobs)).some(Boolean)) return null;
  g.lineCap = g.lineJoin = 'round'; g.beginPath(); pts.forEach((p, i) => { const x = wx(p.lon, z) - left, y = wy(p.lat, z) - top; i ? g.lineTo(x, y) : g.moveTo(x, y); });
  g.strokeStyle = 'rgba(255,255,255,.9)'; g.lineWidth = 6.5; g.stroke(); g.strokeStyle = '#ff3b30'; g.lineWidth = 3.5; g.stroke();
  const sx = wx(pts[0].lon, z) - left, sy = wy(pts[0].lat, z) - top; g.fillStyle = '#fff'; g.beginPath(); g.arc(sx, sy, 7, 0, 7); g.fill(); g.fillStyle = '#2b8a3e'; g.beginPath(); g.arc(sx, sy, 4.5, 0, 7); g.fill();
  g.font = '11px sans-serif'; g.textAlign = 'right'; g.fillStyle = 'rgba(0,0,0,.6)'; g.fillText('© OpenStreetMap contributors', W - 6, H - 6);
  return out;
}
async function makeObliqueCover(pts, aspect) {
  const H = 400, T = 0.45, W = Math.max(480, Math.min(1600, Math.floor(H * aspect))), A = W * 0.5 * 1.52, B = A * 0.7, N = 512 * W / 960;
  const VT = -(H / 2) / (B - T * H / 2) - 0.02, VB = (H / 2) / (B + T * H / 2) + 0.02, VC = (VT + VB) / 2, FW = Math.floor(2 * N), FH = Math.floor((VB - VT) * N);
  const wx = (lon, z) => (lon + 180) / 360 * 256 * 2 ** z;
  const wy = (lat, z) => { const r = Math.max(-85, Math.min(85, lat)) * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 256 * 2 ** z; };
  const project = (fx, fy) => { const u = fx / N - 1, v = fy / N + VT, w = 1 - T * v; return [W / 2 + u * A / w, H / 2 + v * B / w]; };
  const lons = pts.map(p => p.lon), lats = pts.map(p => p.lat), lon0 = Math.min(...lons), lon1 = Math.max(...lons), lat0 = Math.min(...lats), lat1 = Math.max(...lats);
  let z = 3, s = 1;
  search: for (let zz = 14; zz >= 3; zz--) for (const ss of [2, 1.6, 1.3, 1]) {
    const cx = (wx(lon0, zz) + wx(lon1, zz)) / 2, cy = (wy(lat1, zz) + wy(lat0, zz)) / 2;
    if (pts.every(p => { const [x, y] = project((wx(p.lon, zz) - cx) * ss + N, (wy(p.lat, zz) - cy) * ss + (VC - VT) * N); return x >= 50 && x <= W - 50 && y >= 40 && y <= H - 34; })) { z = zz; s = ss; break search; }
  }
  const left = (wx(lon0, z) + wx(lon1, z)) / 2 - N / s, top = (wy(lat1, z) + wy(lat0, z)) / 2 - (VC - VT) * N / s;
  const fx = p => (wx(p.lon, z) - left) * s, fy = p => (wy(p.lat, z) - top) * s;
  const flat = document.createElement('canvas'); flat.width = FW; flat.height = FH; const g = flat.getContext('2d');
  g.fillStyle = '#2f3b2f'; g.fillRect(0, 0, FW, FH); g.filter = 'brightness(1.18) saturate(1.15)';
  const n = 2 ** z, jobs = [];
  for (let ty = Math.floor(top / 256); ty <= Math.floor((top + FH / s) / 256); ty++) for (let tx = Math.floor(left / 256); tx <= Math.floor((left + FW / s) / 256); tx++) {
    if (ty < 0 || ty >= n) continue;
    jobs.push(new Promise(ok => { const im = new Image(); im.crossOrigin = 'anonymous'; im.onload = () => { g.drawImage(im, (tx * 256 - left) * s, (ty * 256 - top) * s, 256 * s, 256 * s); ok(1); }; im.onerror = () => ok(0);
      im.src = `https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/${z}/${ty}/${((tx % n) + n) % n}.jpg`; }));
  }
  if (!(await Promise.all(jobs)).some(Boolean)) return null;
  g.filter = 'none'; g.lineCap = g.lineJoin = 'round'; g.beginPath(); pts.forEach((p, i) => i ? g.lineTo(fx(p), fy(p)) : g.moveTo(fx(p), fy(p)));
  g.strokeStyle = 'rgba(0,0,0,.45)'; g.lineWidth = 6; g.stroke(); g.strokeStyle = '#ffd200'; g.lineWidth = 3.5; g.stroke();
  const out = document.createElement('canvas'); out.width = W; out.height = H; const o = out.getContext('2d');
  o.fillStyle = '#2f3b2f'; o.fillRect(0, 0, W, H);
  for (let y = 0; y < H; y++) { const yy = y + 0.5 - H / 2, v = yy / (B + T * yy), w = 1 - T * v, row = Math.max(0, Math.min(FH - 1, Math.floor((v - VT) * N))), half = A / w; o.drawImage(flat, 0, row, FW, 1, W / 2 - half, y, half * 2, 1); }
  const fog = o.createLinearGradient(0, 0, 0, H * 0.35); fog.addColorStop(0, 'rgba(200,214,224,.33)'); fog.addColorStop(1, 'rgba(200,214,224,0)'); o.fillStyle = fog; o.fillRect(0, 0, W, H * 0.35);
  const [sx, sy] = project(fx(pts[0]), fy(pts[0])); o.fillStyle = '#fff'; o.beginPath(); o.arc(sx, sy, 8, 0, 7); o.fill(); o.fillStyle = '#2b8a3e'; o.beginPath(); o.arc(sx, sy, 5.5, 0, 7); o.fill();
  o.font = '17px sans-serif'; o.textAlign = 'right'; o.fillStyle = 'rgba(255,255,255,.8)'; o.shadowColor = '#000'; o.shadowBlur = 2; o.fillText('Sentinel-2 cloudless by EOX', W - 10, H - 10);
  return out;
}

function pickCoverPhotos(photos, n = 3) {
  const s = [...photos].sort((a, b) => a.t - b.t); if (s.length <= n) return s;
  return Array.from({ length: n }, (_, i) => s[Math.round(i * (s.length - 1) / (n - 1))]);
}
/** 화면에 보이는 버전(앱 build.gradle의 versionName과 같게) */
const APP_VERSION = '1.25';
/** 드론이 물러날 때 전체 경로 시점까지의 얼마만큼 물러나는가(1=끝까지, 0.35=35%)와 그때의 카메라 기울기(도). 재생 설정에서 바꾼다 */
const wideShare = () => { const v = parseFloat(localStorage.getItem('wideShare')); return isFinite(v) ? Math.min(1, Math.max(0.1, v)) : 0.35; };
// ---------- 재생 기본값(전체 설정) ----------
/** 재생 설정과 같은 항목의 '전체 설정' 값. 재생 화면의 현재 값과 서로 복사한다(전체설정에 적용하기 / 전체설정으로 적용하기) */
/** 사진 나타나기(보여주는 방법) 효과마다 작은 선 아이콘 */
const PHOTO_ICO = (() => { const w = d => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`; return {
  pop: w('<path d="M12 21s-6-5.5-6-10a6 6 0 0112 0c0 4.5-6 10-6 10z"/><circle cx="12" cy="11" r="2"/>'), fade: w('<circle cx="12" cy="12" r="8" stroke-dasharray="2.2 3"/><circle cx="12" cy="12" r="3.5"/>'),
  slide: w('<path d="M21 12H8m4-4l-4 4 4 4"/><path d="M3 5v14"/>'), zoom: w('<circle cx="11" cy="11" r="6"/><path d="M16 16l4 4M11 8v6M8 11h6"/>'),
  drop: w('<path d="M12 3v13m-5-5l5 5 5-5"/><path d="M5 21h14"/>'), rise: w('<path d="M12 21V8m-5 5l5-5 5 5"/><path d="M5 3h14"/>'),
  spin: w('<path d="M20 12a8 8 0 11-3-6.2"/><path d="M20 4v5h-5"/>'), flip: w('<path d="M12 3v18"/><path d="M9 7l-6 5 6 5zM15 7l6 5-6 5z"/>'),
  random: w('<path d="M3 7h3.5c3 0 4 2 5.5 5s2.5 5 5.5 5H21M3 17h3.5c1.4 0 2.4-.4 3.2-1.2M14.3 8.2c.8-.7 1.8-1.2 3.2-1.2H21"/><path d="M18.5 4.5L21 7l-2.5 2.5M18.5 14.5L21 17l-2.5 2.5"/>') }; })();
/**
 * 재생 화면 사진 나타나기: 효과마다 시작 모양 → 보이는 모양. CSS 전환 대신 Web Animations로 움직인다.
 * CSS 전환은 기기의 '애니메이션 제거·움직임 줄이기'(prefers-reduced-motion)에서 꺼져 사진이 그냥 나타났고(앱에서 확인),
 * 시작 모양을 넣자마자 보이게 해 앞 사진과 다른 효과(랜덤)는 시작 위치가 틀어졌다. 사용자가 고른 효과이므로 늘 보여 준다.
 */
const PHOTO_IN = (s, dx, dy) => { const C = 'translate(-50%,-50%)';
  return { pop: [`translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(.06)`, `${C} scale(1)`], fade: [`${C} scale(1)`, `${C} scale(1)`],
    slide: ['translate(calc(-50% + 130%), -50%) scale(1)', `${C} scale(1)`], zoom: [`${C} scale(.5)`, `${C} scale(1)`],
    drop: ['translate(-50%, calc(-50% - 140%)) scale(1)', `${C} scale(1)`], rise: ['translate(-50%, calc(-50% + 140%)) scale(1)', `${C} scale(1)`],
    spin: [`${C} rotate(-270deg) scale(.2)`, `${C} rotate(0deg) scale(1)`], flip: [`${C} perspective(900px) rotateY(90deg)`, `${C} perspective(900px) rotateY(0deg)`] }[s] || [`${C} scale(.96)`, `${C} scale(1)`]; };
function playPhotoIn(ov, style, dx, dy) {
  ov.getAnimations().forEach(a => a.cancel());
  ov.style.transition = 'none'; ov.className = style + ' show'; // 끝 모양은 CSS(.show)와 같다. 움직임은 아래 애니메이션이 맡는다
  if (!ov.animate) return;
  const [from, to] = PHOTO_IN(style, dx, dy);
  ov.animate({ transform: [from, to] }, { duration: 550, easing: 'cubic-bezier(.2,1.1,.4,1)' });
  ov.animate({ opacity: [0, 1] }, { duration: 400, easing: 'ease-out' });
}
function photoOut(ov) {
  ov.getAnimations().forEach(a => a.cancel());
  if (!ov.classList.contains('show')) return;
  if (ov.animate) ov.animate({ opacity: [1, 0] }, { duration: 400, easing: 'ease-in' });
  ov.classList.remove('show');
}
/** 사진 나타나기 효과와 사진 보는 시간(재생 설정·전체 설정·영상 만들기에서 같은 목록) */
const PHOTO_STYLE_OPTS = [['pop', '핀에서 떠오르기'], ['fade', '서서히 나타나기'], ['slide', '옆에서 날아오기'], ['zoom', '확대되며 나타나기'], ['drop', '위에서 떨어지기'], ['rise', '아래에서 올라오기'], ['spin', '돌며 나타나기'], ['flip', '뒤집히며 나타나기'], ['random', '랜덤']], PHOTO_SEC_OPTS = [[1, '1초'], [2, '2초'], [3, '3초'], [4, '4초'], [5, '5초']];
const RD_FALLBACK = { speed: 1, len: 'auto', camMode: 'auto', zoomSat: 14.1, zoomMap: 15.3, wideShare: 0.35, widePitch: 40, look: 'sat', labels: 'place', season: '', orient: 'land', photoStyle: 'pop', photoSec: 3 };
function rdGet() { let s = {}; try { s = JSON.parse(localStorage.getItem('replayDefaults') || '{}'); } catch { } const r = { ...RD_FALLBACK, ...s }; if (r.zoomSat === 14.9) r.zoomSat = RD_FALLBACK.zoomSat; if (r.zoomMap === 16.1) r.zoomMap = RD_FALLBACK.zoomMap; return r; } // 예전 기본 거리로 저장된 값은 새 기본(더 멀리)으로
/** 전체 설정의 영상 방향·사진 나타나기·사진 보는 시간을 지금 재생·영상 설정에 반영한다(바꾸면 바로 적용) */
function rdApplyVideo() { const d = rdGet(); Settings.video = Core.videoOptions({ ...Settings.video, orient: d.orient, photoStyle: d.photoStyle, photoSec: d.photoSec }); }
function rdSet(patch) {
  localStorage.setItem('replayDefaults', JSON.stringify({ ...rdGet(), ...patch }));
  try { if (window.AndroidBridge && AndroidBridge.saveReplayDefaults) AndroidBridge.saveReplayDefaults(localStorage.getItem('replayDefaults')); } catch { } // 앱 설정 화면과 같은 값
  if ('orient' in patch || 'photoStyle' in patch || 'photoSec' in patch) rdApplyVideo();
}
// 활동유형은 트립마다 정해지므로(가져오기·기록에서 고름) 전체 설정에는 두지 않는다. 예전에 저장된 값은 쓰지 않는다
/** 재생 화면의 지금 값을 모은다 */
function rdFromReplay() {
  const f = (k, d) => { const v = parseFloat(localStorage.getItem(k)); return isFinite(v) ? v : d; }, v = Settings.video;
  return { speed: Replay.speed, len: localStorage.getItem('liveLen') || 'auto', camMode: Replay.camMode,
    zoomSat: f('camZoomSat4', RD_FALLBACK.zoomSat), zoomMap: f('camZoomMap4', RD_FALLBACK.zoomMap), wideShare: wideShare(), widePitch: widePitch(),
    look: Settings.mapLook, labels: Settings.mapLabels, season: Settings.season, orient: v.orient, photoStyle: v.photoStyle, photoSec: v.photoSec };
}
/** 전체 설정 값을 재생 화면에 적용한다 */
async function rdToReplay(d) {
  localStorage.setItem('liveLen', d.len); localStorage.setItem('camMode', d.camMode);
  localStorage.setItem('camZoomSat4', d.zoomSat); localStorage.setItem('camZoomMap4', d.zoomMap); localStorage.setItem('wideShare', d.wideShare); localStorage.setItem('widePitch', d.widePitch);
  Settings.mapLook = d.look; Settings.mapLabels = d.labels; Settings.season = d.season;
  Settings.video = Core.videoOptions({ ...Settings.video, orient: d.orient, photoStyle: d.photoStyle, photoSec: d.photoSec });
  Replay.speed = +d.speed; Replay.camMode = d.camMode; Replay.camBearing = Replay.camCenter = null;
}
const widePitch = () => { const v = parseFloat(localStorage.getItem('widePitch')); return isFinite(v) ? Math.min(75, Math.max(0, v)) : 40; };
/** 삼성헬스는 안드로이드에서만 쓴다(윈도우·아이폰·맥 등에서는 버튼을 끈다). 앱 안의 웹 화면도 안드로이드다 */
const IS_ANDROID = /Android/i.test(navigator.userAgent);
/** 작은 아이콘(글자색을 따름) */
const PHOTO_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3"/><circle cx="9" cy="10.5" r="1.8"/><path d="M4 17l5-4.5 4 3.5 3-2.5 4 3.5"/></svg>';
/** 카드 통계 아이콘: 자(거리) · 타이머(시간) · 오르막 산(상승 고도). 앱 LineIcons.ruler/timer/altitude 와 같은 선 */
const STAT_IC = { dist: '<path d="M3.5 15.5l12-12 5 5-12 12z"/><path d="M7 12l2.5 2.5M10 9l2.5 2.5M13 6l2.5 2.5"/>', time: '<circle cx="12" cy="13.5" r="7.5"/><path d="M12 13.5V9.5M9.5 3h5M12 3v3"/>', alt: '<path d="M2.5 20L9 8l4 7 2.5-4 6 9z"/><path d="M19 8V3M16.5 5.5L19 3l2.5 2.5"/>', trips: '<path d="M2.5 19.5L9 4.5l4.5 9 2.5-4.5 5.5 10.5z"/>', photo: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><circle cx="9" cy="10.5" r="1.8"/><path d="M3.5 17l5-4.5 4 3.5 3-2.5 5 4"/>' };
const statIc = (k, label) => `<span class="sti" role="img" aria-label="${label}" title="${label}">${svgI(STAT_IC[k])}</span>`;
const MORE_SVG = '<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
const TRASH_SVG ='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>';
const SEARCH_SVG ='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>';
const CLEAR_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M7 7l10 10M17 7L7 17"/></svg>';
/** 트립 목록 보기 방식(트랙 보기 card / 목록 보기 list)과 검색어 */
let TRIP_VIEW = (() => { try { return localStorage.getItem('tripView') === 'list' ? 'list' : 'card'; } catch { return 'card'; } })(), TRIP_Q = '', TRIP_Y = '';
/** 검색: 년도·월(빈 값 = 전체)은 출발 날짜로, 제목은 띄어 쓴 낱말이 모두 제목에 들어 있으면 맞음 */
function tripMatch(t, q, y, m) {
  if (y || m) { if (!t.points || !t.points.length) return false; const d = new Date(t.points[0].t); if (y && d.getFullYear() !== +y) return false; if (m && d.getMonth() + 1 !== +m) return false; }
  const words = String(q || '').toLowerCase().trim().split(/\s+/).filter(Boolean), name = String(t.name || '').toLowerCase();
  return words.every(w => name.includes(w));
}

/** 사진 파일의 촬영 시각(EXIF)과 GPS 좌표. 둘 다 없으면 null */
async function readPhotoMeta(f) {
  const buf = await f.slice(0, 262144).arrayBuffer(), localTime = Core.parseExifTime(Core.readExifDateString(buf)), gps = Core.readExifGps(buf);
  return localTime == null && !gps ? null : { name: f.name, localTime, gps, blob: f };
}

async function renderTrips() {
  await License.ready; const me = License.user(); let trips = await DB.all('trips');
  for (const t of trips) if (me && !t.owner) { t.owner = me; await DB.put('trips', t); } // 로그인 도입 전에 만든 트립은 처음 로그인한 사람의 것으로
  trips = trips.filter(t => !me || t.owner === me).sort((a, b) => b.createdAt - a.createdAt); // 다른 이메일의 트립은 보이지 않음
  coverUrls.forEach(u => URL.revokeObjectURL(u)); coverUrls = [];
  // 표지: 첫 장은 재생 첫 화면(시작 지점 경로), 옆으로 넘기면 주요 사진 최대 3장. 누르면 재생
  const cover = t => { const ph = pickCoverPhotos(t.photos || []), urls = ph.map(p => { const u = URL.createObjectURL(p.blob); coverUrls.push(u); return u; });
    // 사진이 있으면: 왼쪽 절반 = 트랙(45도), 오른쪽 위 = 2D 지도 위 경로만, 오른쪽 아래 = 사진과 사진 갯수
    if (urls.length) return `<div class="cover split" title="재생"><div class="cL" data-play="${t.id}"><canvas data-cv="${t.id}"></canvas></div>
      <div class="cR"><div class="cM" data-play="${t.id}"><canvas data-fm="${t.id}"></canvas></div><div class="cP" data-play="${t.id}"><img src="${urls[0]}" alt="" loading="lazy"><span class="cnt">${PHOTO_SVG}${t.photos.length}장</span></div></div></div>`;
    return `<div class="cover" title="재생"><div class="slides" data-slides="${t.id}"><div class="sl" data-play="${t.id}"><canvas data-cv="${t.id}"></canvas></div></div></div>`; };
  // 날짜 글자 + 활동유형 아이콘(여러 개면 나란히) + 사진 아이콘과 장수
  const typeIcons = t => { const ks = t.segs && t.segs.length ? [...new Set(t.segs.map(x => normMove(x.type)))] : [globalMove()]; return `<span class="tyI" title="${esc(tripTypeLabel(t))}">${ks.map(k => `<img class="mvI" src="${moveIconSrc(k)}" alt="${esc(moveName(k))}">`).join('')}${Core.hasPlan(t.segs) ? '<small>계획 경로</small>' : ''}</span>`; };
  const dateLine = t => `${t.points && t.points.length ? `<span>${fmtDay(t.points[0].t)}</span>` : ''}${typeIcons(t)}<span class="phI">${statIc('photo', '사진 수')}${t.photos.length}장</span>`;
  const stats = t => `<span>${statIc('dist', '거리')}${fmtKm(t.distanceM)}</span><span>${statIc('time', '시간')}${fmtDur(t.durationMin)}</span><span>${statIc('alt', '상승 고도')}${Math.round(t.gain)} m</span><span>${statIc('photo', '사진 수')}${t.photos.length}장</span>`;
  const listDate = t => `${t.points && t.points.length ? `<span>${fmtDay(t.points[0].t)}</span>` : ''}${typeIcons(t)}`;
  // 재생은 표지·제목을 누르면 되고, 제목 바꾸기·삭제는 … 단추에 모은다
  const acts = t => `<button class="icon" data-more="${t.id}" title="더 보기" aria-label="${esc(t.name)} 더 보기: 제목 바꾸기, 삭제">${MORE_SVG}</button>`;
  // 년도별 통계 카드(옆으로 넘김). 가운데 카드의 년도에 해당하는 트립만 아래에 보여 준다. 년도는 트립의 시작 시각 기준(없으면 만든 해)
  const startOf = t => (t.points && t.points.length ? t.points[0].t : t.createdAt), yearOf = t => new Date(startOf(t)).getFullYear();
  const all = trips.length, found = trips.filter(t => tripMatch(t, TRIP_Q, '')), card = TRIP_VIEW === 'card', groups = [];
  for (const t of found) { const y = yearOf(t); let g = groups.find(x => x.y === y); if (!g) groups.push(g = { y, list: [], km: 0, min: 0, gain: 0, ph: 0 }); g.list.push(t); g.km += t.distanceM || 0; g.min += t.durationMin || 0; g.gain += t.gain || 0; g.ph += (t.photos || []).length; }
  groups.sort((a, b) => b.y - a.y); groups.forEach(g => g.list.sort((a, b) => startOf(b) - startOf(a)));
  if (!groups.some(g => g.y === +TRIP_Y)) TRIP_Y = groups.length ? String(groups[0].y) : '';
  const yCard = g => `<div class="ycard" data-y="${g.y}"><div class="yTop"><span class="yl">${statIc('trips', '트립 개수')}<b>${g.list.length}개</b></span><b class="yy">${g.y}년</b><span class="yr">${statIc('photo', '사진 수')}<b>${g.ph}장</b></span></div>
      <dl class="nums"><div><dt>${statIc('dist', '총 거리')}</dt><dd>${fmtKm(g.km)}</dd></div><div><dt>${statIc('time', '총 시간')}</dt><dd>${fmtDur(g.min)}</dd></div><div><dt>${statIc('alt', '총 상승 고도')}</dt><dd>${Math.round(g.gain)} m</dd></div></dl></div>`;
  $('#trips').innerHTML = `<div class="tripBar"><div class="findRow">
      <label class="searchBox">${SEARCH_SVG}<input id="tripQ" type="text" placeholder="제목 검색" aria-label="제목 검색" value="${esc(TRIP_Q)}" autocomplete="off"><button class="icon clr" id="tripQx" title="지우기" aria-label="지우기"${TRIP_Q ? '' : ' hidden'}>${CLEAR_SVG}</button></label></div>
      <div class="seg" role="group" aria-label="보기"><button class="${card ? 'on' : ''}" aria-pressed="${card}" data-view="card">트랙 보기</button><button class="${card ? '' : 'on'}" aria-pressed="${!card}" data-view="list">목록 보기</button></div></div>` +
    (!all ? '<p class="hint" style="margin-top:14px">저장된 트립이 없습니다. 오른쪽 위 ＋를 눌러 GPX 파일로 트립을 만드세요.</p>'
      : !found.length ? '<p class="hint" style="margin-top:14px">조건에 맞는 트립이 없습니다.</p>'
      : `<div class="yearNav"><div class="yearPager${groups.length === 1 ? ' one' : ''}" id="yearPager" tabindex="0" aria-label="년도">${groups.map(yCard).join('')}</div></div><div id="tripList"></div>`);
  document.querySelectorAll('[data-view]').forEach(b => b.onclick = () => { TRIP_VIEW = b.dataset.view; try { localStorage.setItem('tripView', TRIP_VIEW); } catch { } renderTrips(); });
  const q = $('#tripQ'); q.oninput = () => { TRIP_Q = q.value; clearTimeout(renderTrips._q); renderTrips._q = setTimeout(async () => { await renderTrips(); const n = $('#tripQ'); n.focus(); n.setSelectionRange(n.value.length, n.value.length); }, 200); };
  $('#tripQx').onclick = e => { e.preventDefault(); TRIP_Q = ''; renderTrips(); };
  renderTrips._ac && renderTrips._ac.abort(); const ac = renderTrips._ac = new AbortController(), winOn = (ev, fn) => window.addEventListener(ev, fn, { signal: ac.signal });
  /** 고른 년도의 트립을 아래에 그린다 */
  // 트립명 오른쪽에 지난 나라의 국기(기기 안에서 좌표로 판별)
  const nameHtml = t => { let f = []; try { f = Geo.flagsOf(t); } catch (e) { /* 국기는 없어도 됨 */ } return `<span class="tn">${esc(t.name)}</span>${f.length ? `<span class="flags" aria-label="국가: ${f.map(x => x.cc).join(', ')}" title="${f.map(x => x.cc).join(', ')}">${f.map(x => x.e).join('')}</span>` : ''}`; };
  let list = [];
  const renderList = () => {
    const g = groups.find(x => x.y === +TRIP_Y), box = $('#tripList'); if (!g || !box) return; list = g.list;
    coverUrls.forEach(u => URL.revokeObjectURL(u)); coverUrls = [];
    box.innerHTML = card ? `<div class="cardList">${list.map(t => `<div class="tcard">${cover(t)}<div class="tHead"><div class="tMain" data-play="${t.id}" title="재생"><div class="tName">${nameHtml(t)}</div><div class="tDate">${dateLine(t)}</div></div>${acts(t)}</div>
        <dl class="nums" data-play="${t.id}"><div><dt>${statIc('dist', '거리')}</dt><dd>${fmtKm(t.distanceM)}</dd></div><div><dt>${statIc('time', '시간')}</dt><dd>${fmtDur(t.durationMin)}</dd></div><div><dt>${statIc('alt', '상승 고도')}</dt><dd>${Math.round(t.gain)} m</dd></div></dl></div>`).join('')}</div>`
      : `<div class="tlist">${list.map(t => `<div class="trow"><div class="tMain" data-play="${t.id}"><div class="tName">${nameHtml(t)}</div><div class="tDate">${listDate(t)}</div><div class="tStats">${stats(t)}</div></div><div class="tAct">${acts(t)}</div></div>`).join('')}</div>`;
  // 표지 첫 장: 먼저 경로 그림을 그려 두고, 위성 지도를 45도로 본 그림이 준비되면 바꾼다(오프라인이면 경로 그림 그대로)
  list.forEach(t => { const c = document.querySelector(`[data-cv="${t.id}"]`); if (c && t.points && t.points.length > 1) { const [w, h] = fitCanvas(c, devicePixelRatio || 1); draw25D(c.getContext('2d'), w, h, t, 0, null);
    obliqueCover(t, w / h).then(img => { if (!img || !c.isConnected) return; const g = c.getContext('2d'), s = Math.max(w / img.width, h / img.height); g.clearRect(0, 0, w, h); g.drawImage(img, (w - img.width * s) / 2, (h - img.height * s) / 2, img.width * s, img.height * s); }); } });
  // 사진 있는 표지 오른쪽 위: 2D 지도 위 경로(타일이 없으면 경로만 그린 그림)
  list.forEach(t => { const c = document.querySelector(`[data-fm="${t.id}"]`); if (!c || !t.points || t.points.length < 2) return; const [w, h] = fitCanvas(c, devicePixelRatio || 1);
    const plain = () => { const g = c.getContext('2d'); g.fillStyle = '#e8e6e0'; g.fillRect(0, 0, w, h); const xs = t.points.map(p => p.lon), ys = t.points.map(p => p.lat), x0 = Math.min(...xs), y0 = Math.min(...ys), sx = Math.max(...xs) - x0 || 1e-9, sy = Math.max(...ys) - y0 || 1e-9, k = Math.cos(y0 * Math.PI / 180), sc = Math.min((w - 24) / (sx * k), (h - 24) / sy);
      g.lineCap = g.lineJoin = 'round'; g.beginPath(); t.points.forEach((p, i) => { const x = w / 2 + ((p.lon - x0 - sx / 2) * k) * sc, y = h / 2 - (p.lat - y0 - sy / 2) * sc; i ? g.lineTo(x, y) : g.moveTo(x, y); }); g.strokeStyle = '#ff3b30'; g.lineWidth = 3; g.stroke(); };
    plain(); flatCover(t, w / h).then(img => { if (!img || !c.isConnected) return; const g = c.getContext('2d'), k = Math.max(w / img.width, h / img.height); g.clearRect(0, 0, w, h); g.drawImage(img, (w - img.width * k) / 2, (h - img.height * k) / 2, img.width * k, img.height * k); }); });
  // 넘긴 위치에 맞춰 아래 점 표시
  box.querySelectorAll('[data-slides]').forEach(s => s.addEventListener('scroll', () => {
    const k = Math.round(s.scrollLeft / Math.max(1, s.clientWidth)); s.parentElement.querySelectorAll('.dots i').forEach((d, i) => d.classList.toggle('on', i === k));
  }, { passive: true }));
  // PC 마우스로도 끌어서 넘길 수 있게(손가락은 브라우저가 바로 넘긴다). 끌었으면 재생 클릭으로 보지 않는다
  box.querySelectorAll('[data-slides]').forEach(s => {
    let x0 = null, l0 = 0, moved = false;
    s.addEventListener('pointerdown', e => { if (e.pointerType !== 'mouse') return; e.preventDefault(); x0 = e.clientX; l0 = s.scrollLeft; moved = false; s.style.scrollSnapType = 'none'; });
    winOn('pointermove', e => { if (x0 == null) return; const dx = e.clientX - x0; if (Math.abs(dx) > 4) moved = true; s.scrollLeft = l0 - dx; });
    winOn('pointerup', e => {
      if (x0 == null) return; const dx = e.clientX - x0, w = s.clientWidth, n = s.children.length; x0 = null;
      const k0 = Math.round(l0 / w), k = Math.max(0, Math.min(n - 1, dx < -30 ? k0 + 1 : dx > 30 ? k0 - 1 : k0)); // 조금만 끌어도 다음 장으로
      s.scrollTo({ left: k * w, behavior: 'smooth' }); setTimeout(() => { s.style.scrollSnapType = ''; }, 450);
    });
    s.addEventListener('click', e => { if (moved) { e.stopPropagation(); e.preventDefault(); moved = false; } }, true);
  });
  box.querySelectorAll('[data-play]').forEach(b => b.onclick = async () => { await Replay.open(+b.dataset.play); showTab('replay'); });
  box.querySelectorAll('[data-more]').forEach(b => b.onclick = e => { e.stopPropagation(); const id = +b.dataset.more, t = list.find(x => x.id === id); sheetPop(t.name, [
    ['공유', () => shareTrip(id)], ['수정', () => editTrip(id)], ['제목 바꾸기', () => renameTrip(id)], ['삭제', async () => { if (!await IosUI.confirm('이 트립을 삭제할까요?', { ok: '삭제', danger: true })) return; await DB.del('trips', id); renderTrips(); }, 'red']]); });
  };
  const pg = $('#yearPager');
  if (pg) {
    const cards = [...pg.children], step = () => cards.length > 1 ? cards[1].offsetLeft - cards[0].offsetLeft : pg.clientWidth, cur = () => Math.max(0, Math.min(cards.length - 1, Math.round(pg.scrollLeft / Math.max(1, step()))));
    const go = k => pg.scrollTo({ left: Math.max(0, Math.min(cards.length - 1, k)) * step(), behavior: 'smooth' });
    const fx = () => { const st = step(), pos = pg.scrollLeft / Math.max(1, st); cards.forEach((c, i) => { const d = Math.min(1, Math.abs(i - pos)); c.style.transform = `scale(${1 - 0.07 * d})`; c.style.opacity = String(1 - 0.35 * d); c.classList.toggle('sel', d < 0.5); }); };
    let t0 = 0; // 가운데에 온 카드의 년도로 아래 목록을 바꾼다(넘기는 동안은 잠깐 기다림)
    const sync = () => { const y = groups[cur()].y; if (y !== +TRIP_Y) { TRIP_Y = String(y); renderList(); } };
    pg.addEventListener('scroll', () => { fx(); clearTimeout(t0); t0 = setTimeout(sync, 140); }, { passive: true });
    pg.scrollLeft = Math.max(0, groups.findIndex(g => g.y === +TRIP_Y)) * step(); fx(); requestAnimationFrame(() => { pg.scrollLeft = Math.max(0, groups.findIndex(g => g.y === +TRIP_Y)) * step(); fx(); });
    pg.onkeydown = e => { if (e.key === 'ArrowLeft') go(cur() - 1); else if (e.key === 'ArrowRight') go(cur() + 1); };
    // PC 마우스로 끌어서 넘기기(손가락은 브라우저가 바로 넘긴다)
    let x0 = null, l0 = 0, moved = false;
    pg.addEventListener('pointerdown', e => { if (e.pointerType !== 'mouse') return; x0 = e.clientX; l0 = pg.scrollLeft; moved = false; pg.style.scrollSnapType = 'none'; });
    winOn('pointermove', e => { if (x0 == null) return; const dx = e.clientX - x0; if (Math.abs(dx) > 4) moved = true; pg.scrollLeft = l0 - dx; });
    winOn('pointerup', e => { if (x0 == null) return; const dx = e.clientX - x0, k0 = Math.round(l0 / step()); x0 = null; go(dx < -30 ? k0 + 1 : dx > 30 ? k0 - 1 : k0); setTimeout(() => { pg.style.scrollSnapType = ''; }, 450); });
    // 옆 카드를 누르면 가운데로 가져온다
    pg.addEventListener('click', e => { if (moved) { e.preventDefault(); moved = false; return; } const c = e.target.closest('.ycard'), i = cards.indexOf(c); if (c && i !== cur()) go(i); });
    rubberBand(pg.parentElement, 'x', pg);
    renderList();
  }
}
/**
 * 끝에서 더 밀면 고무줄처럼 늘었다가 튕겨 돌아오는 효과(손가락 터치만). 아이폰은 브라우저가 이미 하므로 건너뛴다.
 * 세로: 페이지 맨 위/아래, 가로: 년도 카드 맨 왼쪽/오른쪽. host = 움직일 요소, scroller = 끝을 재는 요소(null이면 페이지)
 */
function rubberBand(host, axis, scroller) {
  if (!host || host._rb || /iPhone|iPad|iPod/.test(navigator.userAgent)) return; host._rb = true;
  let p0 = null, off = 0, locked = false;
  const pos = () => axis === 'y' ? { v: scroller ? scroller.scrollTop : window.scrollY, max: scroller ? scroller.scrollHeight - scroller.clientHeight : document.documentElement.scrollHeight - innerHeight }
    : { v: scroller.scrollLeft, max: scroller.scrollWidth - scroller.clientWidth };
  const put = (v, anim) => { host.style.transition = anim ? 'transform .38s cubic-bezier(.2,.9,.3,1.25)' : 'none'; host.style.transform = v ? (axis === 'y' ? `translateY(${v}px)` : `translateX(${v}px)`) : ''; };
  host.addEventListener('touchstart', e => { if (e.touches.length !== 1 || document.body.dataset.tab === 'replay') { p0 = null; return; } p0 = axis === 'y' ? e.touches[0].clientY : e.touches[0].clientX; off = 0; locked = false; }, { passive: true });
  host.addEventListener('touchmove', e => {
    if (p0 == null) return; const d = (axis === 'y' ? e.touches[0].clientY : e.touches[0].clientX) - p0, { v, max } = pos();
    const atStart = v <= 0 && d > 0, atEnd = v >= max - 1 && d < 0;
    if (!locked && !(atStart || atEnd)) return; // 끝이 아니면 보통 스크롤
    if (!locked) { locked = true; p0 += d; return; } // 끝에 닿은 뒤부터 센다
    const k = (axis === 'y' ? e.touches[0].clientY : e.touches[0].clientX) - p0; off = Math.sign(k) * Math.min(90, Math.abs(k) * 0.4);
    if ((off > 0 && v > 0) || (off < 0 && v < max - 1)) { off = 0; locked = false; put(0, false); return; }
    put(off, false); if (e.cancelable) e.preventDefault();
  }, { passive: false });
  const end = () => { if (p0 != null && off) put(0, true); p0 = null; off = 0; locked = false; };
  host.addEventListener('touchend', end, { passive: true }); host.addEventListener('touchcancel', end, { passive: true });
}
document.addEventListener('DOMContentLoaded', () => rubberBand(document.querySelector('main'), 'y', null)); // 모든 페이지 위아래 끝
// 트립 제목 바꾸기: 빈 제목·같은 제목은 저장하지 않는다. 다른 이메일의 트립은 바꾸지 않는다
async function renameTrip(id) {
  const t = await DB.get('trips', id), me = License.user(); if (!t || (me && t.owner && t.owner !== me)) return;
  const v = await IosUI.prompt('트립 제목 (100자까지)', t.name, { ok: '저장' }); if (v == null) return;
  const name = Core.cleanTripName(v); if (!name) { await IosUI.alert('제목을 입력하세요.'); return; }
  if (name === t.name) return;
  t.name = name; await DB.put('trips', t); renderTrips();
}
// ---------- 가져오기 ----------
let importState = { gpx: [], photos: [] };

/**
 * 웹 GPS 기록: 브라우저 위치(watchPosition)로 점을 모아 이 브라우저(localStorage)에만 저장한다.
 * 웹은 화면이 켜져 있고 이 탭이 앞에 있을 때만 위치를 받는다(아이폰 사파리 포함). 그래서 기록 중에는 화면 꺼짐을 막는다(Wake Lock).
 * 화면을 끄거나 다른 앱으로 가면 그동안은 기록되지 않는다. 백그라운드 기록은 안드로이드 앱에서 한다.
 */
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1); // 아이폰·아이패드(웹은 화면이 꺼지면 기록이 멈춘다)
const WebRec = {
  KEY: 'webRec', watch: null, lock: null,
  get st() { try { return JSON.parse(localStorage.getItem(this.KEY)) || null; } catch { return null; } },
  set st(v) { if (v) localStorage.setItem(this.KEY, JSON.stringify(v)); else localStorage.removeItem(this.KEY); },
  async wake() { try { if (this.watch != null && navigator.wakeLock && document.visibilityState === 'visible') this.lock = await navigator.wakeLock.request('screen'); } catch { } },
  start(type, resume) {
    if (!navigator.geolocation) { toast('이 브라우저는 위치를 지원하지 않습니다.'); return; }
    if (!isSecureContext) { toast('위치 기록은 https 주소에서만 쓸 수 있습니다.'); return; }
    const s = resume && this.st ? this.st : { type, pts: [] }; s.on = true; this.st = s;
    this.watch = navigator.geolocation.watchPosition(p => {
      const c = p.coords; this.cur = { lat: c.latitude, lon: c.longitude, acc: c.accuracy, t: Date.now() }; this.showPos(); // 현재 위치는 정확도가 낮아도 보여 준다
      if (c.accuracy > 35) return; // 크게 튄 점은 기록에서 버린다
      const st = this.st; if (!st || !st.on) return; const q = { t: p.timestamp || Date.now(), lat: c.latitude, lon: c.longitude, ele: c.altitude ?? null }, last = st.pts[st.pts.length - 1];
      if (last && (q.t - last.t < 2000 || Core.totalDistanceM([last, q]) < 3)) return;
      st.pts.push(q); this.st = st; this.show();
    }, e => { toast(e.code === 1 ? '위치 권한을 허용해야 기록할 수 있습니다.' : '위치를 받지 못했습니다. (' + e.message + ')'); if (e.code === 1) this.stop(); }, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
    this.wake(); this.show();
  },
  stop() { if (this.watch != null) navigator.geolocation.clearWatch(this.watch); this.watch = null; try { this.lock && this.lock.release(); } catch { } this.lock = null; const s = this.st; if (s) { s.on = false; this.st = s; } this.show(); },
  async save() {
    const s = this.st; if (!s || s.pts.length < 2) { toast('기록된 위치가 너무 적어 저장할 수 없습니다.'); return; }
    const d = new Date(s.pts[0].t), name = ($('#wrName') && $('#wrName').value.trim()) || `GPS 기록 ${d.getMonth() + 1}월 ${d.getDate()}일 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const file = new File([Core.writeGpx(name, s.pts)], 'gps-record.gpx', { type: 'application/gpx+xml' });
    this.st = null; await runImport(name, [file], [], 9, [], { types: [s.type] });
  },
  /** 현재 위치 한 줄(기록 전·중·멈춤 모두). 기록 전에는 누르면 한 번 확인한다 */
  posHtml() {
    const c = this.cur, on = this.watch != null;
    const xy = c ? `${Math.abs(c.lat).toFixed(5)}°${c.lat >= 0 ? 'N' : 'S'} ${Math.abs(c.lon).toFixed(5)}°${c.lon >= 0 ? 'E' : 'W'}` : (on ? '위치를 받는 중…' : '눌러서 현재 위치를 확인합니다');
    const st = this.posBusy ? '확인 중…' : c ? `±${Math.round(c.acc)} m` : on ? '' : '확인';
    return `<span class="tx">현재 위치<small>${xy}</small></span><span class="vl">${st}</span>${!on && c && !this.posBusy ? CHEV : ''}`;
  },
  showPos() { const b = $('#wrPos'); if (b) b.innerHTML = ic('pin') + this.posHtml(); this.drawMap(); },
  /** 현재 위치 2D 지도(위성 타일 + 빨간 점 + 정확도 원). 위치를 못 받았으면 전 세계 지도 */
  tiles: new Map(),
  drawMap() {
    const cv = $('#wrMap'); if (!cv) return;
    const now = Date.now(); if (this._mapAt && now - this._mapAt < 800 && !this._mapForce) { clearTimeout(this._mapT); this._mapT = setTimeout(() => { this._mapForce = true; this.drawMap(); }, 850); return; } this._mapAt = now; this._mapForce = false;
    const dpr = devicePixelRatio || 1, w = cv.clientWidth || 340, h = cv.clientHeight || 220, c = this.cur;
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); const g = cv.getContext('2d'); g.scale(dpr, dpr);
    const z = c ? 16 : (w > 520 ? 2 : 1), wx = (lon, z) => (lon + 180) / 360 * 256 * 2 ** z, wy = (lat, z) => { const r = Math.max(-85, Math.min(85, lat)) * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 256 * 2 ** z; };
    const clat = c ? c.lat : 20, clon = c ? c.lon : 0, cx = wx(clon, z), cy = wy(clat, z), left = cx - w / 2, top = cy - h / 2, n = 2 ** z;
    g.fillStyle = '#e8e6e0'; g.fillRect(0, 0, w, h); // 위성이 아니라 평면 일반 지도
    let loaded = 0;
    for (let ty = Math.floor(top / 256); ty <= Math.floor((top + h) / 256); ty++) for (let tx = Math.floor(left / 256); tx <= Math.floor((left + w) / 256); tx++) {
      if (ty < 0 || ty >= n) continue;
      const url = `https://tile.openstreetmap.org/${z}/${((tx % n) + n) % n}/${ty}.png`; let im = this.tiles.get(url);
      if (!im) { im = new Image(); im.crossOrigin = 'anonymous'; im.onload = () => { this._mapForce = true; this.drawMap(); }; im.src = url; this.tiles.set(url, im); if (this.tiles.size > 120) this.tiles.delete(this.tiles.keys().next().value); }
      if (im.complete && im.naturalWidth) { g.drawImage(im, tx * 256 - left, ty * 256 - top, 256, 256); loaded++; }
    }
    if (!loaded) { g.fillStyle = 'rgba(0,0,0,.55)'; g.font = '13px sans-serif'; g.textAlign = 'center'; g.fillText(c ? '지도를 불러오는 중…(오프라인이면 점만 표시)' : '지도를 불러오는 중…', w / 2, h - 16); }
    if (c) {
      const mpp = 156543.03 * Math.cos(c.lat * Math.PI / 180) / 2 ** z, r = Math.min(Math.max(c.acc / mpp, 0), Math.min(w, h) / 2);
      if (r > 8) { g.fillStyle = 'rgba(255,60,48,.16)'; g.strokeStyle = 'rgba(255,60,48,.5)'; g.lineWidth = 1; g.beginPath(); g.arc(w / 2, h / 2, r, 0, 7); g.fill(); g.stroke(); }
      g.fillStyle = '#fff'; g.beginPath(); g.arc(w / 2, h / 2, 9, 0, 7); g.fill(); g.fillStyle = '#ff3b30'; g.beginPath(); g.arc(w / 2, h / 2, 6, 0, 7); g.fill();
    } else { g.fillStyle = 'rgba(0,0,0,.7)'; g.font = '600 12px sans-serif'; g.textAlign = 'left'; g.fillText('현재 위치를 아직 받지 못했습니다 · 전 세계 지도', 10, 20); }
    g.fillStyle = 'rgba(0,0,0,.6)'; g.font = '10px sans-serif'; g.textAlign = 'right'; g.fillText('© OpenStreetMap contributors', w - 6, h - 6);
  },
  checkPos() {
    if (this.watch != null || this.posBusy) return;
    if (!navigator.geolocation) { toast('이 브라우저는 위치를 지원하지 않습니다.'); return; }
    if (!isSecureContext) { toast('위치 확인은 https 주소에서만 쓸 수 있습니다.'); return; }
    this.posBusy = true; this.showPos();
    navigator.geolocation.getCurrentPosition(p => { this.posBusy = false; this.cur = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, t: Date.now() }; this.showPos(); },
      e => { this.posBusy = false; this.showPos(); toast(e.code === 1 ? '위치 권한을 허용해야 확인할 수 있습니다.' : '위치를 받지 못했습니다. (' + e.message + ')'); }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
  },
  /** 기록 카드 내용 */
  show() {
    const box = $('#recBox2'); if (!box) return; const s = this.st, on = this.watch != null, pts = s ? s.pts : [], km = (Core.totalDistanceM(pts) / 1000).toFixed(2);
    if (!this.pickType) this.pickType = (s && s.type) || globalMove(); clearInterval(this.tick);
    const clock = ms => { const n = Math.max(0, Math.floor(ms / 1000)), p = v => String(v).padStart(2, '0'); return `${p(Math.floor(n / 3600))}:${p(Math.floor(n / 60) % 60)}:${p(n % 60)}`; }, last = pts[pts.length - 1];
    const span = () => !pts.length ? 0 : (on ? Date.now() : last.t) - pts[0].t;
    box.innerHTML = `${on || s ? '' : `<div class="gr"><div class="sRow"><span class="tx">활동유형</span>${moveBtnHtml('wrType', this.pickType)}</div></div>`}
      <div class="recClock"><strong id="wrClock">${clock(span())}</strong><span class="${on ? 'on' : ''}">${on ? '기록 중' : s ? '기록 멈춤' : '기록 전'}</span></div>
      <dl class="gr nums recNums"><div><dt>거리</dt><dd>${km}<small>km</small></dd></div><div><dt>고도</dt><dd>${last && last.ele != null ? Math.round(last.ele) + '<small>m</small>' : '–'}</dd></div><div><dt>위치</dt><dd>${pts.length}<small>개</small></dd></div></dl>
      <canvas id="wrMap" aria-label="현재 위치 지도" style="display:block;width:100%;height:220px;margin-top:14px;border-radius:14px;background:#e8e6e0"></canvas>
      <div class="gr" style="margin-top:10px"><button class="sRow" id="wrPos" type="button">${ic('pin')}${this.posHtml()}</button></div>
      ${on ? '<button class="recBtn stop" id="wrStop" type="button" aria-label="기록 멈춤"><i></i></button><p class="hint" style="text-align:center">이 화면을 켜 둔 채로 두세요.<br>화면을 끄거나 다른 앱으로 가면 그동안은 기록되지 않습니다.</p>'
      : s ? `<div class="gr" style="margin-top:14px"><label class="sRow"><span class="vl">이름</span><input type="text" id="wrName" placeholder="비우면 날짜로"></label></div>
        <button class="primary big" id="wrSave" type="button">저장하고 재생</button>
        <div class="gr" style="margin-top:14px"><button class="sRow act" id="wrResume" type="button">이어서 기록</button><button class="sRow red" id="wrDrop" type="button">기록 버리기</button></div>`
      : '<button class="recBtn" id="wrStart" type="button" aria-label="기록 시작"><i></i></button><p class="hint" style="text-align:center">화면이 켜져 있는 동안만 기록됩니다.<br>화면이 꺼져도 기록하려면 안드로이드 앱을 쓰세요.<br>위치는 이 브라우저 안에만 저장됩니다.</p>' + (IS_IOS ? `<div class="gr" style="margin-top:14px"><div class="sRow" style="display:block;white-space:normal"><b>아이폰에서 화면을 꺼도 기록하려면</b><ol class="hint" style="margin:6px 0 0;padding-left:20px"><li>App Store에서 <b>Open GPX Tracker</b>를 검색해 받습니다.</li><li>그 앱에서 기록을 시작하고, 끝나면 기록을 저장합니다.</li><li>저장한 기록을 GPX 파일로 내보내 <b>파일</b> 앱에 저장합니다(앱의 공유·내보내기 메뉴).</li><li>여기로 돌아와 오른쪽 위 ＋에서 그 GPX 파일을 가져옵니다.</li><li>트립이 만들어지면 재생과 영상 만들기를 쓸 수 있습니다.</li></ol></div></div>` : '')}`;
    this._mapForce = true; this.drawMap();
    if (!on && !this.cur && !this.posBusy && navigator.permissions) navigator.permissions.query({ name: 'geolocation' }).then(q => { if (q.state === 'granted') this.checkPos(); }).catch(() => { }); // 이미 허용돼 있으면 묻지 않고 현재 위치를 받는다
    if (on) this.tick = setInterval(() => { const c = $('#wrClock'); if (c) c.textContent = clock(span()); else clearInterval(this.tick); }, 1000);
    const b = (id, fn) => { const e = $(id); if (e) e.onclick = fn; };
    b('#wrPos', () => this.checkPos()); b('#wrStart', () => this.start(this.pickType)); b('#wrType', () => pickMoveType(this.pickType, k => { this.pickType = k; this.show(); })); b('#wrStop', () => this.stop()); b('#wrSave', () => this.save());
    b('#wrResume', () => this.start(s.type, true)); b('#wrDrop', async () => { if (await IosUI.confirm('기록을 버릴까요?', { ok: '버리기', danger: true })) { this.st = null; this.show(); } });
  },
};
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') WebRec.wake(); });

/** 활동유형 아이콘: 색을 채우지 않은 단색 연필 스케치(48칸). 앱 LineIcons.activity 와 같은 선 */
const MOVE_PATH = {"trek": "M27 7.5a3.5 3.5 0 1 0 7 0a3.5 3.5 0 1 0-7 0 M29 15 L27 29 M28 17 L35 22 L36 44 M25 15 L19 15 Q16 15 16 18 L16 27 Q16 29 18 29 L26 28 M27 29 L32 37 L31 44 M27 29 L22 37 L20 44", "walk": "M22.5 8a3.5 3.5 0 1 0 7 0a3.5 3.5 0 1 0-7 0 M25 15 L23 28 M25 17 L31 25 M25 17 L19 23 L17 27 M23 28 L29 36 L28 44 M23 28 L18 37 L14 43", "run": "M26.5 8a3.5 3.5 0 1 0 7 0a3.5 3.5 0 1 0-7 0 M28 15 L22 27 M27 17 L34 23 L39 20 M27 17 L20 20 L17 26 M22 27 L31 31 L29 41 M22 27 L16 33 L9 36", "bike": "M3 32a8 8 0 1 0 16 0a8 8 0 1 0-16 0 M29 32a8 8 0 1 0 16 0a8 8 0 1 0-16 0 M11 32 L19 17 H33 L37 32 M19 17 L23 32 H11 M23 32 L33 17 M15 14 H22 M33 17 L31 11 H37", "moto": "M4 34a6 6 0 1 0 12 0a6 6 0 1 0-12 0 M32 34a6 6 0 1 0 12 0a6 6 0 1 0-12 0 M10 34 L13 24 H21 L24 28 H30 M30 28 L35 34 M30 28 L34 19 M34 19 H28 M34 19 L32 14 M17 30 H28 V35 H17 Z M10 34 H17 M12 21 H19", "ski": "M23.5 9a3.5 3.5 0 1 0 7 0a3.5 3.5 0 1 0-7 0 M26 16 L22 28 M25 18 L32 23 L37 31 M25 18 L19 23 L14 27 M22 28 L27 35 L22 40 M22 28 L18 35 L14 40 M8 42 L34 37 M37 31 L41 40", "car": "M5 32 V27 Q5 25 8 24.5 L14 23 L19 15 H31 L36 23 L41 24.5 Q44 25.5 44 28 V32 H40 M9 32 H5 M20 17 L18 23 H27 V17 Z M29 17 V23 H34.5 L31.5 17 Z M9.5 32.5a4.5 4.5 0 1 0 9 0a4.5 4.5 0 1 0-9 0 M31.5 32.5a4.5 4.5 0 1 0 9 0a4.5 4.5 0 1 0-9 0 M18.5 32 H31.5", "plane": "M24 3 Q26 3 26 6 V18 L44 29 V33 L26 27 V38 L31 42 V45 L24 43 L17 45 V42 L22 38 V27 L4 33 V29 L22 18 V6 Q22 3 24 3 Z"};
const moveSvg = (k, color = '#3a3a3c') => { const d = MOVE_PATH[normMove(k)]; return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none" stroke="${color}" stroke-linecap="round" stroke-linejoin="round"><path d="${d}" stroke-width="2"/><path d="${d}" stroke-width="1" opacity=".45" transform="translate(.7 .6)"/></svg>`; };
const moveIconSrc = k => 'data:image/svg+xml,' + encodeURIComponent(moveSvg(k));
/** 지금 활동유형 버튼(그림+이름). 누르면 pickMoveType 팝업 */
const moveBtnHtml = (id, k) => `<button class="sm moveBtn" id="${id}" type="button"><img src="${moveIconSrc(k)}" alt=""><span class="mvName">${esc((MOVE_TYPES.find(t => t[0] === k) || MOVE_TYPES[0])[1])}</span><i aria-hidden="true"></i></button>`;
/** 활동유형을 그림 배열 팝업에서 고른다. 바깥을 누르거나 Esc면 닫는다 */
function pickMoveType(cur, cb) {
  const bg = document.createElement('div'); bg.className = 'movePop';
  bg.innerHTML = `<div class="box" role="dialog" aria-label="활동유형"><b>활동유형</b><div class="grid">${MOVE_TYPES.map(([k, l]) =>
    `<button type="button" data-mv="${k}" class="${k === cur ? 'on' : ''}"><img src="${moveIconSrc(k)}" alt=""><span>${esc(l)}</span></button>`).join('')}</div></div>`;
  const close = () => { bg.remove(); document.removeEventListener('keydown', esc_); };
  const esc_ = e => { if (e.key === 'Escape') close(); };
  bg.onclick = e => { if (e.target === bg) close(); };
  bg.querySelectorAll('[data-mv]').forEach(b => b.onclick = () => { close(); cb(b.dataset.mv); });
  document.addEventListener('keydown', esc_); document.body.appendChild(bg);
}
/**
 * 앱 가져오기 화면(ImportList.kt)과 같은 구성: 트립 이름 → 사진(썸네일, 계속 추가·삭제) → GPX 목록(체크·순서 바꾸기·삭제·활동유형) → 이어 붙이기/각각.
 * importState.gpx = [{ id, f, on, type, pts, planned, span:[시작, 끝]|null, m }], photos = [{ id, f, url|null(만드는 중)|false(못 엶) }]
 */
const GRIP_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 8h14M5 12h14M5 16h14"/></svg>';
const PLUS_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
let importSeq = 0;
const sameFile = (a, b) => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;
/** "26.12.20 09:48 ~ 10:42" (끝나는 날이 다르면 날짜도) */
function fmtSpan([a, b]) {
  const p2 = n => String(n).padStart(2, '0'), day = d => `${p2(d.getFullYear() % 100)}.${d.getMonth() + 1}.${d.getDate()}`, hm = d => `${p2(d.getHours())}:${p2(d.getMinutes())}`, x = new Date(a), y = new Date(b);
  return `${day(x)} ${hm(x)} ~ ${day(x) === day(y) ? '' : day(y) + ' '}${hm(y)}`;
}
const fmtMs = ms => fmtDur(ms / 60000);
const gpxInfo = x => x.span ? `${fmtSpan(x.span)}<br>${fmtMs(x.span[1] - x.span[0])} · ${fmtKm(x.m)}`
  : (q => `시각 없음(계획 경로)<br>예상 ${fmtMs(q[q.length - 1].t)} · ${fmtKm(x.m)}`)(Core.planTimes(x.pts, x.type, 0));

/** 고른 GPX를 읽어 기록 시각 순서에 맞는 자리에 더한다. 이미 있는 파일은 건너뛰고, 읽지 못한 파일은 알려 준다 */
async function addGpxFiles(files) {
  const st = importState, bad = []; let dup = 0;
  for (const f of files) {
    if (st.gpx.some(x => sameFile(x.f, f))) { dup++; continue; }
    try {
      const { pts, planned } = Core.readGpx(await f.text()); if (!pts.length) throw new Error('경로 점 없음');
      const span = Core.trackSpan({ pts, planned }), x = { id: ++importSeq, f, on: true, type: globalMove(), pts, planned, span, m: Core.totalDistanceM(planned ? pts : pts.slice().sort((a, b) => a.t - b.t)) };
      st.gpx.splice(Core.insertIndex(st.gpx.map(y => y.span && y.span[0]), span && span[0]), 0, x);
    } catch (e) { bad.push(`${f.name}(${e.message})`); }
  }
  if (st === importState) renderImport();
  const msg = [bad.length ? `읽지 못한 파일: ${bad.join(', ')}` : '', dup ? `이미 있는 파일 ${dup}개는 건너뛰었습니다.` : ''].filter(Boolean).join(' '); if (msg) toast(msg, 6000);
}
/** 고른 사진을 더하고 썸네일을 한 장씩 만든다(큰 사진 여러 장을 한꺼번에 펼치지 않게) */
async function addPhotoFiles(files) {
  const st = importState, fresh = files.filter((f, i) => !st.photos.some(x => sameFile(x.f, f)) && files.findIndex(g => sameFile(g, f)) === i).map(f => ({ id: ++importSeq, f, url: null }));
  st.photos.push(...fresh); renderImport();
  if (fresh.length < files.length) toast(`이미 있는 사진 ${files.length - fresh.length}장은 건너뛰었습니다.`);
  for (const p of fresh) {
    if (st !== importState) return; if (!st.photos.includes(p)) continue;
    await makeThumb(p);
  }
}
/** 사진 칸 하나의 썸네일을 만든다(실패하면 미리보기 없음) */
async function makeThumb(p) {
  try {
    const b = await createImageBitmap(p.f, { resizeWidth: 240, resizeQuality: 'medium' }), c = document.createElement('canvas'); c.width = b.width; c.height = b.height; c.getContext('2d').drawImage(b, 0, 0); b.close();
    p.url = c.toDataURL('image/jpeg', 0.8);
  } catch { p.url = false; }
  const el = document.querySelector(`[data-ph="${p.id}"] .th`); if (el) el.outerHTML = photoThumbHtml(p);
}
const photoThumbHtml = p => p.url ? `<img class="th" src="${p.url}" alt="${esc(p.f.name)}">` : `<span class="th">${p.url === false ? '미리보기 없음' : ''}</span>`;

function renderImport(report) {
  const st = importState, fs = st.gpx, ph = st.photos, on = fs.filter(x => x.on), edit = !!st.edit, join = edit || st.join !== false;
  const starts = on.filter(x => x.span).map(x => x.span[0]), mixed = starts.some((t, i) => i && t < starts[i - 1]);
  $('#import').innerHTML = `<div class="gr"><label class="sRow"><span class="vl">이름</span><input type="text" id="imName" placeholder="예: 인왕산" value="${esc(st.name || '')}"></label></div>
    <div class="gh">사진${ph.length ? ` ${ph.length}장` : ''}</div>
    <div class="gr"><input type="file" id="imPhotos" accept="image/jpeg" multiple hidden>
      ${ph.length ? `<div class="imPhotos">${ph.map(p => `<div class="imPh" data-ph="${p.id}">${photoThumbHtml(p)}<button type="button" data-phx="${p.id}" title="사진 빼기" aria-label="${esc(p.f.name)} 빼기"></button></div>`).join('')}</div>` : ''}
      <button class="addBtn" id="imPhotoBtn" type="button">${PLUS_SVG}사진추가</button></div>
    <div class="gh">GPX 파일${fs.length ? ` ${fs.length}개` : ''}</div>
    <div class="gr"><input type="file" id="imGpx" accept=".gpx,application/gpx+xml,text/xml" multiple hidden>
      <div id="imFiles">${fs.map(x => `<div class="gpxRow${x.on ? '' : ' off'}" data-id="${x.id}">
        <button class="icon grip" type="button" title="끌어서 순서 바꾸기(키보드 ↑↓)" aria-label="${esc(x.f.name)} 순서 바꾸기">${GRIP_SVG}</button>
        <input type="checkbox" ${x.on ? 'checked' : ''} aria-label="${esc(x.f.name)} 넣기">
        <div class="gx"><b>${esc(x.f.name)}</b><span>${gpxInfo(x)}</span></div>
        ${moveBtnHtml('imT' + x.id, x.type)}
        <button class="icon del" type="button" title="목록에서 빼기" aria-label="${esc(x.f.name)} 빼기">${TRASH_SVG}</button></div>`).join('')}</div>
      <button class="addBtn" id="imGpxBtn" type="button">${PLUS_SVG}GPX 파일 추가</button></div>
    ${on.length > 1 && !edit ? `<div class="seg" style="margin-top:14px" role="group" aria-label="저장 방법"><button class="${join ? 'on' : ''}" aria-pressed="${join}" data-join="1" type="button">하나로 이어 붙이기</button><button class="${join ? '' : 'on'}" aria-pressed="${!join}" data-join="0" type="button">각각 트립으로</button></div>` : ''}
    ${on.length > 1 && join ? `<p class="gf">목록 순서대로 이어지고, 파일 사이의 빈 시간은 재생에서 건너뜁니다.${mixed ? ' 기록 시간과 순서가 다른 파일은 시각을 뒤로 옮겨 잇습니다(사진은 원래 촬영 시각으로 맞춤).' : ''}</p>` : ''}
    <button class="primary big" id="imGo" type="button"${on.length ? '' : ' disabled'}>${edit ? '수정 저장' : '트립 만들기'}</button>
    ${edit ? '<button class="sRow act" id="imCancel" type="button" style="margin-top:10px;width:100%;justify-content:center">수정 취소</button>' : ''}
    <p class="gf">모든 처리는 이 브라우저 안에서만 이루어지며 서버로 전송되지 않습니다.</p>
    <div id="imReport" style="margin-top:14px"></div>`;
  $('#imName').oninput = e => { st.name = e.target.value; };
  $('#imPhotoBtn').onclick = () => $('#imPhotos').click(); $('#imPhotos').onchange = e => addPhotoFiles([...e.target.files]);
  $('#imGpxBtn').onclick = () => $('#imGpx').click(); $('#imGpx').onchange = e => addGpxFiles([...e.target.files]);
  document.querySelectorAll('#import [data-phx]').forEach(b => b.onclick = () => { st.photos = st.photos.filter(p => p.id !== +b.dataset.phx); renderImport(); });
  document.querySelectorAll('#import [data-join]').forEach(b => b.onclick = () => { st.join = b.dataset.join === '1'; renderImport(); });
  document.querySelectorAll('#imFiles .gpxRow').forEach(row => {
    const x = fs.find(y => y.id === +row.dataset.id);
    row.querySelector('input').onchange = e => { x.on = e.target.checked; renderImport(); };
    row.querySelector('.del').onclick = () => { st.gpx = fs.filter(y => y !== x); renderImport(); };
    row.querySelector('.moveBtn').onclick = () => pickMoveType(x.type, k => { x.type = k; renderImport(); });
    dragRow(row, row.querySelector('.grip'), to => { const from = fs.indexOf(x); if (to === from || to < 0 || to >= fs.length) return; fs.splice(from, 1); fs.splice(to, 0, x); renderImport(); const g = document.querySelector(`.gpxRow[data-id="${x.id}"] .grip`); if (g) g.focus(); });
  });
  if ($('#imCancel')) $('#imCancel').onclick = () => { importState = { gpx: [], photos: [] }; showTab('trips'); };
  $('#imGo').onclick = () => st.edit ? saveEditedTrip() : runImport(st.name || '', on.map(x => x.f), ph.map(p => p.f), 9, [], { types: on.map(x => x.type), mode: join ? 'join' : 'each', ordered: true });
  if (report) $('#imReport').innerHTML = report;
}
/**
 * 트립 수정: "새 트립"과 같은 화면에 저장된 트립을 채워 연다.
 * 저장된 트립에는 GPX 파일이 남아 있지 않으므로, 이어 붙인 구간(segs)마다 한 줄("구간 1…")로 되살린다.
 * 줄마다 끄기·순서 바꾸기·활동유형·빼기가 되고, GPX 파일·사진을 더 넣을 수 있다.
 */
// ---------- 트립 공유: 내용(경로 GPX / 사진 zip / 경로+사진) → 보낼 곳(카카오톡·문자·클라우드·폴더·다른 앱) ----------
const APP_LINKS = { web: 'https://onuiebaram.github.io/myfootprint-web/', play: 'https://play.google.com/store/apps/details?id=com.myfootprint.app' };
const safeTripName = n => String(n || '').replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_|_$/g, '') || 'trip';
/** 문자·카카오톡에 같이 보낼 글: 트립 요약 + 앱 링크 */
function shareText(t) {
  let flags = ''; try { flags = Geo.flagsOf(t).map(x => x.e).join(''); } catch (e) { /* 국기는 없어도 됨 */ }
  return `${t.name}${flags ? ' ' + flags : ''}\n${fmtDay(t.points[0].t)} · ${fmtKm(t.distanceM)} · 상승 ${Math.round(t.gain)} m · ${fmtDur(t.durationMin)}${t.photos.length ? ` · 사진 ${t.photos.length}장` : ''}\n\nMyFootPrint로 열기\n웹: ${APP_LINKS.web}\n안드로이드: ${APP_LINKS.play}`;
}
/** 내용에 맞는 파일을 만든다. gpx = 경로 파일(문자에는 이것만 붙일 수 있다), main = 보낼 파일 */
async function buildShareFiles(t, what) {
  const enc = new TextEncoder(), base = safeTripName(t.name), gpxText = Core.writeGpx(t.name, t.points);
  const gpx = new File([gpxText], base + '.gpx', { type: 'application/gpx+xml' });
  if (what === 'gpx') return { main: gpx, gpx };
  const used = new Set(), uniq = n => { let k = n, i = 1; while (used.has(k)) k = `${i++}_${n}`; used.add(k); return k; };
  const photos = []; for (const p of t.photos) photos.push({ name: 'photos/' + uniq(p.name), data: new Uint8Array(await p.blob.arrayBuffer()), p });
  if (what === 'photos') return { main: new File([Core.zipStore(photos.map(x => ({ name: x.name, data: x.data })))], base + '_photos.zip', { type: 'application/zip' }), gpx: null };
  // 경로+사진 = MyFootPrint에서 다시 불러올 수 있는 패키지(trip.gpx + photos.csv + photos/)
  const files = [{ name: 'trip.gpx', data: enc.encode(gpxText) }, { name: 'photos.csv', data: enc.encode(t.photos.map((p, i) => `${p.t},${p.lat},${p.lon},${photos[i].name.slice(7)}`).join('\n')) }, ...photos.map(x => ({ name: x.name, data: x.data }))];
  return { main: new File([Core.zipStore(files)], base + '.trekpkg.zip', { type: 'application/zip' }), gpx };
}
async function shareTrip(id) {
  const t = await DB.get('trips', id); if (!t) return;
  const has = t.photos.length > 0;
  const what = await new Promise(res => { const pick = w => () => res(w); // 바깥을 눌러 닫으면 이대로 끝(아무것도 안 함)
    sheetPop('무엇을 공유할까요?', [['경로(GPX)만', pick('gpx')], ...(has ? [['사진(ZIP)만 · ' + t.photos.length + '장', pick('photos')], ['경로 + 사진', pick('both')]] : [])]);
  });
  if (!what) return;
  toast('공유할 파일을 준비하는 중…', 60000);
  let built; try { built = await buildShareFiles(t, what); } catch (e) { return toast('파일을 만들지 못했습니다.'); }
  toast(`${built.main.name} (${(built.main.size / 1048576).toFixed(1)} MB) 준비됨`);
  sheetPop('어디로 보낼까요?', [['카카오톡', () => shareDeliver(t, what, built, 'kakao')], ['문자 (글 + 링크 + GPX)', () => shareDeliver(t, what, built, 'sms')], ['클라우드 · 파일 앱', () => shareDeliver(t, what, built, 'cloud')],
    ['폴더에 저장', () => shareDeliver(t, what, built, 'folder')], ['다른 앱', () => shareDeliver(t, what, built, 'other')]]);
}
async function shareDeliver(t, what, built, dest) {
  const text = shareText(t);
  const sys = async (files, txt) => {
    if (!(navigator.canShare && navigator.share && navigator.canShare({ files }))) return false;
    try { await navigator.share({ files, title: t.name, text: txt }); } catch (e) { if (e.name !== 'AbortError') return false; }
    return true;
  };
  if (dest === 'folder') {
    if (!window.showDirectoryPicker) { Replay.download(built.main, built.main.name); return toast('이 브라우저는 폴더 저장을 지원하지 않아 파일을 내려받았습니다.'); }
    try { const dir = await showDirectoryPicker({ mode: 'readwrite' }), fh = await dir.getFileHandle(built.main.name, { create: true }), w = await fh.createWritable(); await w.write(built.main); await w.close(); toast('폴더에 저장했습니다.'); }
    catch (e) { if (e.name !== 'AbortError') toast('폴더에 쓸 수 없습니다. 다시 선택하세요.'); }
    return;
  }
  if (dest === 'sms') {
    // 문자는 용량 제한(MMS) 때문에 경로 파일(GPX)만 붙인다. 사진 zip은 보내지 않는다
    const files = built.gpx ? [built.gpx] : [];
    if (files.length && await sys(files, text)) return toast(what === 'both' ? '문자에는 경로(GPX)만 붙였습니다. 사진은 카카오톡이나 클라우드로 보내세요.' : '공유 창을 열었습니다.');
    const a = document.createElement('a'); a.href = 'sms:?&body=' + encodeURIComponent(text); document.body.appendChild(a); a.click(); a.remove();
    if (files.length) { Replay.download(built.gpx, built.gpx.name); toast('문자 글과 링크를 열었습니다. 경로 파일은 내려받았으니 직접 첨부하세요.'); }
    return;
  }
  // 카카오톡·클라우드·다른 앱: 브라우저의 공유 창(받는 앱은 거기서 고른다). 안 되는 브라우저는 내려받고 안내
  if (await sys([built.main], dest === 'kakao' ? text : t.name)) return;
  Replay.download(built.main, built.main.name);
  toast(dest === 'kakao' ? '이 브라우저는 카카오톡으로 바로 공유할 수 없어 파일을 내려받았습니다. 카카오톡에서 직접 첨부하세요.' : '이 브라우저는 공유 창을 지원하지 않아 파일을 내려받았습니다.');
}

async function editTrip(id) {
  const t = await DB.get('trips', id), me = License.user(); if (!t || (me && t.owner && t.owner !== me)) return;
  const segs = t.segs && t.segs.length ? t.segs : [{ t: t.points[0].t, type: globalMove() }], parts = segs.map(() => []);
  for (const p of t.points) parts[Core.segIndex(segs, p.t)].push(p);
  const gpx = [];
  parts.forEach((pts, i) => {
    if (!pts.length) return;
    const g = segs[i], shift = g.shift || 0, plan = !!g.plan, raw = pts.map(q => ({ ...q, t: q.t - (plan ? 0 : shift) })); // 옮겨 둔 시각을 원래 기록 시각으로 되돌림
    gpx.push({ id: ++importSeq, f: { name: `구간 ${i + 1}` }, saved: true, oldIdx: i, oldStart: Math.min(...pts.map(q => q.t)), on: true, type: g.type, pts: raw, planned: plan,
      span: plan ? null : Core.trackSpan({ pts: raw }), m: Core.totalDistanceM(raw) });
  });
  const photos = (t.photos || []).map(p => ({ id: ++importSeq, saved: p, f: new File([p.blob], p.name || '사진', { type: p.blob.type || 'image/jpeg' }), url: null }));
  importState = { edit: { id, trip: t, segs }, name: t.name, gpx, photos, join: true };
  showTab('import');
  for (const p of photos) { if (importState.photos !== photos) return; await makeThumb(p); }
}
/** 수정 저장: 줄 순서대로 구간을 다시 이어 붙이고, 사진은 구간이 옮겨진 만큼 같이 옮긴다 */
async function saveEditedTrip() {
  const st = importState, ed = st.edit, on = st.gpx.filter(x => x.on); if (!ed || !on.length) { toast('GPX 구간을 하나 이상 남겨 주세요.'); return; }
  const parts = on.map(x => ({ row: x, pts: x.pts, planned: x.planned, type: x.type, label: x.f.name }));
  const arranged = Core.arrangeTracks(parts, Core.planStart(Date.now())), merged = Core.mergeTracks(arranged.map(p => p.pts));
  if (!merged.length) { toast('경로 점이 없습니다.'); return; }
  const pts = Core.downsample(Core.smoothElevation(merged), 4000), segs = arranged.map(Core.segOf).sort((a, b) => a.t - b.t);
  // 저장돼 있던 사진: 속한 구간이 남아 있으면 그 구간이 옮겨진 만큼 시각을 옮긴다. 구간이 빠졌으면 함께 뺀다
  const keep = []; let dropped = 0;
  for (const p of st.photos.filter(x => x.saved)) {
    const oldI = Core.segIndex(ed.segs, p.saved.t), k = arranged.findIndex(a => a.row.oldIdx === oldI);
    if (k < 0) { dropped++; continue; }
    const newStart = Math.min(...arranged[k].pts.map(q => q.t)); keep.push({ ...p.saved, t: p.saved.t + (newStart - arranged[k].row.oldStart) });
  }
  const exif = []; let unreadable = 0;
  for (const p of st.photos.filter(x => !x.saved)) { const m = await readPhotoMeta(p.f); if (m) exif.push(m); else unreadable++; }
  const placed = exif.length ? Core.placePhotos(exif, pts, segs, 9) : { matched: [], unmatched: 0 }, photos = keep.concat(placed.matched).sort((a, b) => a.t - b.t);
  const name = Core.cleanTripName(st.name || '') || ed.trip.name;
  await DB.put('trips', { ...ed.trip, name, points: pts, photos, segs, distanceM: Core.movingDistM(pts, segs), gain: Core.elevationGain(pts), durationMin: Core.movingMin(pts, segs) });
  importState = { gpx: [], photos: [] }; showTab('trips');
  const note = [dropped ? `빠진 구간의 사진 ${dropped}장은 뺐습니다.` : '', placed.unmatched ? `새 사진 ${placed.unmatched}장은 위치를 찾지 못했습니다.` : '', unreadable ? `촬영 정보 없는 사진 ${unreadable}장` : ''].filter(Boolean).join(' ');
  toast('트립을 수정했습니다.' + (note ? ' ' + note : ''), note ? 6000 : 2500);
}
/** 손잡이를 끌어 줄을 위아래로 옮긴다(마우스·터치 같게). 놓으면 move(새 자리). 키보드는 ↑↓ */
function dragRow(row, grip, move) {
  const rows = () => [...row.parentNode.children];
  grip.onkeydown = e => { const d = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0; if (d) { e.preventDefault(); move(rows().indexOf(row) + d); } };
  grip.onpointerdown = e => {
    if (e.button) return; e.preventDefault(); grip.focus(); grip.setPointerCapture(e.pointerId);
    const list = rows(), from = list.indexOf(row), box = list.map(r => r.getBoundingClientRect()), h = box[from].height, y0 = e.clientY + scrollY; let to = from; row.classList.add('drag');
    grip.onpointermove = ev => {
      const dy = ev.clientY + scrollY - y0, mid = box[from].top + h / 2 + dy; row.style.transform = `translateY(${dy}px)`;
      to = box.filter((b, i) => i !== from && b.top + b.height / 2 < mid).length;
      list.forEach((r, i) => { if (i !== from) r.style.transform = i > from && i <= to ? `translateY(${-h}px)` : i < from && i >= to ? `translateY(${h}px)` : ''; });
    };
    const end = ok => { grip.onpointermove = grip.onpointerup = grip.onpointercancel = null; list.forEach(r => { r.style.transform = ''; }); row.classList.remove('drag'); if (ok) move(to); };
    grip.onpointerup = () => end(true); grip.onpointercancel = () => end(false);
  };
}

/** 앱 "GPS 기록" 화면과 같은 별도 페이지 */
function renderRecord() {
  $('#record').innerHTML = '<div id="recBox2"></div>';
  WebRec.show();
}
/** sample-data.js(base64 내장)에서 File 객체를 만든다 — 서버/fetch 없이 file:// 에서도 동작. */
function sampleFiles() {
  return (window.SAMPLE_DATA || []).map(s => {
    const bin = atob(s.b64), u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return new File([u], s.name, { type: s.type });
  });
}

async function loadSample() {
  try {
    const all = sampleFiles(); if (!all.length) throw new Error('sample-data.js 없음');
    await runImport('인왕산 (샘플)', all.filter(f => /\.gpx$/i.test(f.name)), all.filter(f => /\.jpe?g$/i.test(f.name)), 9);
  } catch (e) { toast('샘플을 불러오지 못했습니다. (' + e.message + ')'); }
}

/** 내장 예시 경로(sample-routes.js)를 저장하고 바로 연다. 사진은 실제 사진이 아니라 지점 이름을 쓴 예시 카드다. */
async function loadRoute(key) {
  const r = (window.SAMPLE_ROUTES || []).find(x => x.key === key); if (!r) return;
  try {
    const points = Core.smoothElevation(r.pts.map(([lat, lon, ele, t]) => ({ lat, lon, ele, t }))), cum = Core.cumDistM(points), photos = [];
    for (const [label, frac] of r.photos) {
      let k = 0; while (k < points.length - 1 && cum[k] < frac * cum[points.length - 1]) k++;
      photos.push({ name: label, t: points[k].t, lat: points[k].lat, lon: points[k].lon, blob: await sampleCard(label, photos.length) });
    }
    const same = (await DB.all('trips')).find(x => x.name === r.name && (!License.user() || x.owner === License.user()));
    const id = same ? same.id : await DB.put('trips', { owner: License.user(), name: r.name, createdAt: Date.now(), points, photos, distanceM: Core.totalDistanceM(points), gain: Core.elevationGain(points), durationMin: (points[points.length - 1].t - points[0].t) / 60000 });
    await Replay.open(id); showTab('replay');
  } catch (e) { toast('예시를 불러오지 못했습니다. (' + e.message + ')'); }
}

function sampleCard(label, n) {
  const c = document.createElement('canvas'); c.width = 1200; c.height = 900; const g = c.getContext('2d'), hue = (200 + n * 37) % 360;
  const sky = g.createLinearGradient(0, 0, 0, 900); sky.addColorStop(0, `hsl(${hue},55%,62%)`); sky.addColorStop(1, `hsl(${hue},45%,88%)`); g.fillStyle = sky; g.fillRect(0, 0, 1200, 900);
  const ridge = (y, color, step) => { g.fillStyle = color; g.beginPath(); g.moveTo(0, 900); for (let x = 0; x <= 1200; x += 100) g.lineTo(x, y + Math.sin(x / step + n) * 90 + Math.sin(x / 47 + n * 2) * 25); g.lineTo(1200, 900); g.fill(); };
  ridge(520, `hsl(${hue},20%,48%)`, 130); ridge(680, `hsl(${(hue + 260) % 360},28%,28%)`, 210);
  g.fillStyle = '#fff'; g.textAlign = 'center'; g.font = 'bold 84px "Malgun Gothic",sans-serif'; g.fillText(label, 600, 220); g.font = '34px "Malgun Gothic",sans-serif'; g.fillText('예시 사진 (실제 사진 아님)', 600, 290);
  return new Promise(res => c.toBlob(res, 'image/jpeg', 0.9));
}

/**
 * GPX(와 삼성헬스 기록)를 트립으로 저장한다.
 * opt.mode: 'join'(기본) = 이어 붙여 트립 하나(opt.ordered면 준 순서대로, 아니면 기록 시각 순서), 'each' = 파일마다 트립 하나.
 * 시각이 하나도 없는 GPX는 계획 경로로 보고 예상 시각을 넣는다(구간에 plan: true).
 * opt.types: 파일마다 활동유형. 트립에는 구간 segs=[{t: 시작 시각, type}]로 남는다(구간 사이 빈 시간은 재생에서 건너뜀).
 */
async function runImport(name, gpxFiles, photoFiles, offsetHours, preTracks = [], opt = {}) {
  if (!gpxFiles.length && !preTracks.length) { toast('GPX 파일을 선택하세요.'); return; }
  const lines = preTracks.map((t, i) => `✔ 삼성헬스 기록 ${i + 1}: ${t.length}점`); let gpxFailed = 0;
  const tracks = preTracks.map(pts => ({ pts, type: globalMove(), label: '삼성헬스 기록' }));
  for (let i = 0; i < gpxFiles.length; i++) {
    const f = gpxFiles[i];
    try { const { pts, planned } = Core.readGpx(await f.text()); if (!pts.length) throw new Error('경로 점 없음'); tracks.push({ pts, planned, type: (opt.types && opt.types[i]) || globalMove(), label: f.name.replace(/\.gpx$/i, '') }); lines.push(`✔ ${esc(f.name)}: ${pts.length}점${planned ? ' · 시각이 없어 예상 시간으로 넣음(계획 경로)' : ''}`); }
    catch (e) { gpxFailed++; lines.push(`✘ ${esc(f.name)}: 읽지 못함 (${esc(e.message)})`); }
  }
  if (!tracks.length) { renderImport(`<div class="card">유효한 GPX 포인트가 없습니다.<br>${lines.join('<br>')}</div>`); return; }
  if (!opt.ordered) tracks.splice(0, tracks.length, ...Core.sortParts(tracks));
  const exif = []; let unreadable = 0;
  for (const f of photoFiles) {
    const m = await readPhotoMeta(f);
    if (!m) { unreadable++; lines.push(`✘ ${esc(f.name)}: 촬영 시각·위치 없음`); } else exif.push(m);
  }
  const base = (name || '').trim();
  const groups = opt.mode === 'each' && tracks.length > 1
    ? tracks.map((tr, i) => ({ name: base ? `${base} (${i + 1})` : tr.label || `트립 ${i + 1}`, parts: [tr] }))
    : [{ name: base || (tracks.length === 1 && tracks[0].label) || '트립', parts: tracks }];
  const saved = [];
  for (const g of groups) {
    g.parts = Core.arrangeTracks(g.parts, Core.planStart(Date.now() + saved.length));
    const merged = Core.mergeTracks(g.parts.map(p => p.pts)); if (!merged.length) continue;
    const pts = Core.downsample(Core.smoothElevation(merged), 4000);
    const segs = g.parts.map(Core.segOf).sort((a, b) => a.t - b.t);
    const m = Core.placePhotos(exif, pts, segs, offsetHours);
    const distanceM = Core.movingDistM(pts, segs), gain = Core.elevationGain(pts), durationMin = Core.movingMin(pts, segs);
    const id = await DB.put('trips', { owner: License.user(), name: g.name, createdAt: Date.now(), points: pts, photos: m.matched, segs, distanceM, gain, durationMin });
    saved.push({ id, name: g.name, pts: pts.length, distanceM, durationMin, gain, matched: m.matched.length, unmatched: m.unmatched, off: exif.length ? m.offset : null, types: segs.map(s => moveName(s.type) + (s.plan ? '(계획)' : '')).join(' → ') });
  }
  importState = { gpx: [], photos: [] };
  const rep = `<div class="card"><b>저장 완료 · 트립 ${saved.length}개</b><div class="hint" style="margin-top:6px">${lines.join('<br>')}</div><hr>
    ${saved.map(s => `<b>${esc(s.name)}</b> · ${esc(s.types)}<br>${s.pts}점 · ${fmtKm(s.distanceM)} · ${Math.round(s.durationMin)}분 · 누적 상승 ${Math.round(s.gain)} m · 사진 ${s.matched}장${s.off ? ` (카메라 시간대 UTC${s.off.hours >= 0 ? "+" : ""}${s.off.hours} 자동 판단: ${{ gps: "사진 위치", time: "촬영 시각", default: "기본값" }[s.off.basis]} 기준)` : ""}`).join('<br>')}<br>
    사진 ${photoFiles.length}장 중 EXIF 읽기 실패 ${unreadable}장${gpxFailed ? `<br>읽지 못한 GPX ${gpxFailed}개` : ''}
    <div class="row" style="margin-top:10px">${saved.length === 1 ? '<button class="primary" id="goReplay">바로 재생</button>' : '<button class="primary" id="goTrips">트립 목록 보기</button>'}</div></div>`;
  renderImport(rep);
  if ($('#goReplay')) $('#goReplay').onclick = async () => { await Replay.open(saved[0].id); showTab('replay'); };
  if ($('#goTrips')) $('#goTrips').onclick = () => showTab('trips');
  toast('저장했습니다.');
}

/** 선택한 삼성헬스 파일들에서 위치 기록을 읽어 날짜순 목록으로 보여주고, 고른 것만 병합해 저장한다. */
async function listSamsung(files) {
  const box = $('#shList'), cand = files.filter(f => /location_data.*\.json$/i.test(f.name));
  if (!cand.length) { box.innerHTML = '<p class="hint">location_data.json 파일을 찾지 못했습니다. 위치 기록이 포함된 데이터 폴더인지 확인하세요.</p>'; return; }
  box.innerHTML = `<p class="hint">${cand.length}개 파일 읽는 중…</p>`;
  const found = []; let bad = 0;
  for (const f of cand) {
    try { const pts = Core.parseSamsungLocation(await f.text()); if (pts.length >= 2) found.push({ pts, km: Core.totalDistanceM(pts) / 1000 }); else bad++; } catch { bad++; }
  }
  found.sort((a, b) => b.pts[0].t - a.pts[0].t);
  const when = t => new Date(t).toLocaleString('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit' });
  box.innerHTML = `<p class="hint">위치 기록 ${found.length}건${bad ? ` · 읽지 못했거나 점이 부족한 파일 ${bad}개` : ''}</p>
    <div style="max-height:260px;overflow:auto">${found.map((x, i) => `<label style="display:flex;gap:8px;align-items:center;margin:4px 0;color:inherit"><input type="checkbox" data-sh="${i}">${when(x.pts[0].t)} · ${x.km.toFixed(2)} km · ${Math.round((x.pts[x.pts.length - 1].t - x.pts[0].t) / 60000)}분</label>`).join('')}</div>
    ${found.length ? '<button class="primary" id="shGo">선택한 기록 저장</button>' : ''}`;
  const go = $('#shGo');
  if (go) go.onclick = () => {
    const sel = [...box.querySelectorAll('[data-sh]:checked')].map(c => found[+c.dataset.sh].pts);
    if (!sel.length) { toast('가져올 기록을 선택하세요.'); return; }
    const first = Math.min(...sel.map(p => p[0].t));
    runImport($('#imName').value || '삼성헬스 ' + new Date(first).toLocaleDateString('ko-KR'), [], importState.photos.map(p => p.f), 9, sel);
  };
}

// ---------- 2.5D 렌더 (Kotlin draw25D 이식) ----------
/** 활동유형(트립마다 하나, 가져오기·기록에서 고른다). 지도 위 현재 위치는 유형과 상관없이 늘 점이다. 예전 값 'dot'(아이콘 없음)은 트레킹으로 본다 */
const MOVE_TYPES = [['trek', '트레킹'], ['walk', '걷기'], ['run', '달리기'], ['bike', '라이딩'], ['moto', '오토바이'], ['ski', '스키'], ['car', '자동차'], ['plane', '비행기']];
const normMove = k => MOVE_TYPES.some(m => m[0] === k) ? k : 'trek';
const moveName = k => MOVE_TYPES.find(m => m[0] === normMove(k))[1];
/** 구간 정보가 없는 트립이 쓰는 기본 활동유형 */
const globalMove = () => normMove(localStorage.getItem('moveType')); // 기본은 트레킹
/** 트립의 유형 글자: 구간마다 다르면 "자동차 · 트레킹"처럼 잇는다 */
const tripTypeLabel = t => (t.segs && t.segs.length ? [...new Set(t.segs.map(s => normMove(s.type)))] : [globalMove()]).map(moveName).join(' · ') + (Core.hasPlan(t.segs) ? ' · 계획 경로' : '');
/** 빨간 동그라미(노란 경로선과 구분되게)로 현재 위치(경로 위의 점)를 표시한다 */
function drawDot(ctx, x, y, S) {
  const R = S * 0.25; ctx.save(); ctx.translate(x, y); ctx.lineWidth = Math.max(2, R * 0.3); ctx.strokeStyle = '#fff'; ctx.fillStyle = '#ff3b30';
  ctx.shadowColor = 'rgba(0,0,0,.45)'; ctx.shadowBlur = R * 0.6; ctx.beginPath(); ctx.arc(0, 0, R, 0, Math.PI * 2); ctx.stroke(); ctx.fill(); ctx.restore();
}
/** 지도 위 현재 위치: 활동유형과 상관없이 빨간 점. (type·방향 인자는 부르는 쪽 호환용으로만 남긴다) */
function drawMover(ctx, type, x, y, S) { drawDot(ctx, x, y, S); }
/**
 * 화면이 가려졌는지(다른 앱·다른 탭으로 감, 화면 꺼짐). 가려지면 지도가 그려지지 않아 영상을 만들 수 없으므로
 * 영상 만들기를 멈췄다가 다시 보이면 멈춘 곳부터 이어서 만든다. 앱은 appVisible()로도 알려 준다.
 */
let APP_HIDDEN = false; const SHOWN_WAIT = [];
const isHidden = () => APP_HIDDEN || document.visibilityState === 'hidden';
const waitShown = () => isHidden() ? new Promise(res => SHOWN_WAIT.push(res)) : Promise.resolve();
const wakeShown = () => { if (!isHidden()) SHOWN_WAIT.splice(0).forEach(f => f()); };
window.appVisible = v => { APP_HIDDEN = !v; wakeShown(); if (Replay._recVis) Replay._recVis(); };
document.addEventListener('visibilitychange', wakeShown);
/** 지금 만드는 영상의 크기(px). 녹화를 시작할 때 Settings.video.orient로 정한다 */
let VW = 1280, VH = 720;
/** 영상 만드는 동안 재생 조작을 잠근다 */
const LOCK_UI = v => ['#play', '#seek', '#gearBtn', '#spdBtn'].forEach(s => { const e = $(s); if (e) e.disabled = v; });
const CAM_SVG = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 4h6l1.6 2H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h3.4zm3 4.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9zm0 2a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5z"/></svg>';
const FILM_SVG ='<svg viewBox="0 0 24 24"><path d="M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zm1 2v2h2V7zm12 0v2h2V7zM5 11v2h2v-2zm12 0v2h2v-2zM5 15v2h2v-2zm12 0v2h2v-2zM10 8.5v7l5-3.5z"/></svg>';
const PLAY_SVG ='<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>', PAUSE_SVG = '<svg viewBox="0 0 24 24"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>', FS_SVG = '<svg viewBox="0 0 24 24"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>',
  GEAR_SVG = '<svg viewBox="0 0 24 24"><path d="M19.1 12.9c0-.3.1-.6.1-.9s0-.6-.1-.9l2-1.6a.5.5 0 0 0 .1-.6l-1.9-3.3a.5.5 0 0 0-.6-.2l-2.4 1c-.5-.4-1-.7-1.6-.9l-.4-2.5a.5.5 0 0 0-.5-.4h-3.8a.5.5 0 0 0-.5.4l-.4 2.5c-.6.2-1.1.6-1.6.9l-2.4-1a.5.5 0 0 0-.6.2L2.7 8.8a.5.5 0 0 0 .1.6l2 1.6c0 .3-.1.6-.1.9s0 .6.1.9l-2 1.6a.5.5 0 0 0-.1.6l1.9 3.3c.1.2.4.3.6.2l2.4-1c.5.4 1 .7 1.6.9l.4 2.5c0 .2.2.4.5.4h3.8c.2 0 .4-.2.5-.4l.4-2.5c.6-.2 1.1-.6 1.6-.9l2.4 1c.2.1.5 0 .6-.2l1.9-3.3a.5.5 0 0 0-.1-.6l-2-1.6zM12 15.6a3.6 3.6 0 1 1 0-7.2 3.6 3.6 0 0 1 0 7.2z"/></svg>';
const DRONE_SVG ='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9.5" y="10" width="5" height="4" rx="1.2"/><path d="M9.5 11 5.8 7.8M14.5 11l3.7-3.2M9.5 13l-3.7 3.2M14.5 13l3.7 3.2"/><circle cx="4.5" cy="6.5" r="2.2"/><circle cx="19.5" cy="6.5" r="2.2"/><circle cx="4.5" cy="17.5" r="2.2"/><circle cx="19.5" cy="17.5" r="2.2"/></svg>';
function draw25D(ctx, w, h, trip, progress, icon) {
  const C = { shadow: 'rgba(0,0,0,.2)', post: 'rgba(136,136,136,.27)', done: '#ffd200', todo: '#868e96' }; // 지나온 길만 노란색
  const pts = trip.points; ctx.clearRect(0, 0, w, h);
  if (pts.length < 2) return;
  const k = Math.max(Math.min(w, h) / 720, 1), pad = 32 * k;
  const kx = Math.cos(pts.reduce((s, p) => s + p.lat, 0) / pts.length * Math.PI / 180);
  const xs = pts.map(p => p.lon * kx), ys = pts.map(p => p.lat), es = pts.map(p => p.ele ?? 0);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys), minE = Math.min(...es), maxE = Math.max(...es);
  const spanX = Math.max(maxX - minX, 1e-9), spanY = Math.max(maxY - minY, 1e-9), ww = w - pad * 2, hh = h - pad * 2;
  const scale = Math.min(ww / spanX, hh * 1.4 / spanY), lift = (h * 0.18) / Math.max(maxE - minE, 1);
  const ground = i => [pad + (xs[i] - minX) * scale + (ww - spanX * scale) / 2, h - pad - (ys[i] - minY) * scale * 0.7 - (hh - spanY * scale * 0.7) / 2];
  const raised = i => { const g = ground(i); return [g[0], g[1] - (es[i] - minE) * lift]; };
  const n = pts.length, cur = Math.floor(Math.min(1, Math.max(0, progress)) * (n - 1));
  const line = (a, b, c, wd) => { ctx.strokeStyle = c; ctx.lineWidth = wd; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); };
  for (let i = 0; i < n - 1; i++) line(ground(i), ground(i + 1), C.shadow, 4 * k);
  for (let i = 0; i < n - 1; i += Math.max(1, Math.floor(n / 40))) line(ground(i), raised(i), C.post, 1.5 * k);
  for (let i = 0; i < n - 1; i++) line(raised(i), raised(i + 1), i < cur ? C.done : C.todo, 5 * k);
  const dot = (p, r, fill) => { ctx.fillStyle = fill; ctx.beginPath(); ctx.arc(p[0], p[1], r, 0, 7); ctx.fill(); };
  // 사진 점: 타임라인·3D 핀과 같이 10분 안에 찍은 사진 무리마다 하나(무리의 첫 사진 위치)
  const phs = (trip.photos || []).slice().sort((a, b) => a.t - b.t);
  for (const g of Core.groupPhotosByTime(phs)) { const p = phs[g[0]]; let idx = pts.findIndex(q => q.t >= p.t); if (idx < 0) idx = n - 1; dot(raised(idx), 9 * k, idx <= cur ? '#1c7ed6' : 'rgba(28,126,214,.35)'); }
  const m = raised(cur);
  if (icon) { const g0 = ground(cur), g1 = ground(Math.min(n - 1, cur + Math.max(3, Math.round(n * 0.02)))), dx = g1[0] - g0[0], dy = g1[1] - g0[1]; if (Math.hypot(dx, dy) > 1) draw25D.rel = Math.atan2(dx, -dy) * 180 / Math.PI; drawMover(ctx, Replay.moveType, m[0], m[1], 33 * k, Replay.animPhase || 0, draw25D.rel); }
  const s0 = raised(0); ctx.strokeStyle = '#2b8a3e'; ctx.lineWidth = 3 * k; ctx.beginPath(); ctx.arc(s0[0], s0[1], 8 * k, 0, 7); ctx.stroke();
}

/** 캔버스 크기가 바뀔 때만 다시 잡는다. 매 프레임 width를 다시 넣으면 버퍼를 새로 만들어 재생이 느려진다. */
function fitCanvas(canvas, dpr = 1) {
  const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== w) canvas.width = w; if (canvas.height !== h) canvas.height = h; return [w, h];
}
/** 3D 지도 해상도 상한. 고해상도 화면에서 2배로 그리면 지형 3D가 크게 느려진다. */
const mapDpr = () => Math.min(devicePixelRatio || 1, 1.5);

function drawProfile(canvas, trip, progress, cols) {
  const ctx = canvas.getContext('2d'), [w, h] = fitCanvas(canvas, devicePixelRatio);
  ctx.clearRect(0, 0, w, h); const es = trip.points.map(p => p.ele ?? 0), min = Math.min(...es), max = Math.max(...es, min + 1);
  const X = i => i / (es.length - 1) * w, Y = e => h - 6 - (e - min) / (max - min) * (h - 14);
  // 시트(흰 바탕) 위 그래프: 남은 구간은 옅은 초록, 지나온 구간은 구간 속도 색(cols가 없으면 노란색)
  ctx.beginPath(); ctx.moveTo(0, h); es.forEach((e, i) => ctx.lineTo(X(i), Y(e))); ctx.lineTo(w, h); ctx.closePath(); ctx.fillStyle = 'rgba(255,255,255,.3)'; ctx.fill();
  const cur = Math.floor(progress * (es.length - 1));
  const fill = (a, b, c) => { if (b <= a) return; ctx.beginPath(); ctx.moveTo(X(a), h); for (let i = a; i <= b; i++) ctx.lineTo(X(i), Y(es[i])); ctx.lineTo(X(b), h); ctx.closePath(); ctx.fillStyle = c; ctx.fill(); };
  if (cols && cols.length) { ctx.globalAlpha = 0.95; for (const r of Core.colorRuns(cols)) { if (r.a >= cur) break; fill(r.a, Math.min(r.b, cur), r.c); } ctx.globalAlpha = 1; }
  else fill(0, cur, 'rgba(255,210,0,.92)');
  ctx.fillStyle = '#fff'; ctx.fillRect(Math.min(w - 2 * devicePixelRatio, X(cur)), 0, 2 * devicePixelRatio, h);
}

/** 작은 경로 지도(위에서 본 평면). 재생 화면 기록 패널과 트립 목록 썸네일에 쓴다. progress가 있으면 지나온 구간과 현재 위치를 표시 */
function drawMiniRoute(canvas, trip, progress) {
  const dpr = devicePixelRatio || 1, [w, h] = fitCanvas(canvas, dpr), g = canvas.getContext('2d');
  const pts = trip.points; g.clearRect(0, 0, w, h); if (pts.length < 2) return;
  const kx = Math.cos(pts[0].lat * Math.PI / 180), lon = pts.map(p => p.lon * kx), lat = pts.map(p => p.lat);
  const x0 = Math.min(...lon), x1 = Math.max(...lon), y0 = Math.min(...lat), y1 = Math.max(...lat), pad = 10 * dpr;
  const s = Math.min((w - pad * 2) / Math.max(x1 - x0, 1e-9), (h - pad * 2) / Math.max(y1 - y0, 1e-9));
  const P = i => [w / 2 + (lon[i] - (x0 + x1) / 2) * s, h / 2 - (lat[i] - (y0 + y1) / 2) * s];
  const path = (to, color, width) => { g.strokeStyle = color; g.lineWidth = width * dpr; g.lineJoin = g.lineCap = 'round'; g.beginPath(); for (let i = 0; i <= to; i++) { const p = P(i); i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]); } g.stroke(); };
  if (progress != null) path(pts.length - 1, 'rgba(0,0,0,.4)', 6); // 배경이 투명해 지도 위에서도 보이도록 테두리
  path(pts.length - 1, progress == null ? '#e6a800' : 'rgba(255,255,255,.55)', 3);
  if (progress != null) { const cur = Math.floor(Math.min(1, Math.max(0, progress)) * (pts.length - 1)); path(cur, '#ffd200', 3); const p = P(cur); g.fillStyle = '#fff'; g.beginPath(); g.arc(p[0], p[1], 5 * dpr, 0, 7); g.fill(); g.fillStyle = '#e8590c'; g.beginPath(); g.arc(p[0], p[1], 3.5 * dpr, 0, 7); g.fill(); }
}
const fmtDur = min => { const n = Math.round(min); return n >= 60 ? `${Math.floor(n / 60)}시간 ${n % 60}분` : `${n}분`; };
const fmtDay = t => { const d = new Date(t); return `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일`; };

// ---------- 재생 ----------
const Replay = {
  trip: null, progress: 0, playing: false, speed: rdGet().speed, runtimeError: 'NONE', forceOffline: false, keylessFailed: false,
  camMode: localStorage.getItem('camMode') || 'auto', camBearing: null, camCenter: null,
  audioEl: null, audioStatus: 'SILENT', audioName: null, raf: 0, last: 0, rec: null, map3d: null, marker: null, photoUrls: new Map(),

  async open(id) {
    this.stop(); this.trip = await DB.get('trips', id); this.progress = 0; this.runtimeError = 'NONE'; this.forceOffline = false; this.keylessFailed = false; this.byokBroken = false; this.rec = null;
    this.introK = 0; this.introT = 0; this.resetOutro(); this.preparePhotos();
    await this.setupAudio();
  },

  /** 쓸 음악 구간(초). 끝이 없거나 잘못되면 곡 끝까지 */
  musicRange() {
    const d = this.audioEl && isFinite(this.audioEl.duration) ? this.audioEl.duration : 0, r = this.audioRange || {};
    const start = Math.max(0, Math.min(+r.start || 0, Math.max(0, d - 1))), end = r.end > start + 1 && (!d || r.end <= d) ? +r.end : (d || start + 1e6);
    return { start, end, dur: d };
  },

  async setupAudio() {
    if (this.audioEl) { this.audioEl.pause(); URL.revokeObjectURL(this.audioEl.src); this.audioEl = null; }
    const a = await Settings.audio(); this.audioName = a ? a.name : null;
    if (!a) { this.audioStatus = Core.resolveAudio({ mode: 'SILENT', hasFile: false }, false); return; }
    const ok = await new Promise(res => {
      const el = new Audio(); el.preload = 'auto'; el.loop = true; el.src = URL.createObjectURL(a.blob);
      const done = v => { clearTimeout(tm); if (v) Replay.audioEl = el; res(v); };
      const tm = setTimeout(() => done(false), 4000);
      el.onloadedmetadata = () => done(true); el.onerror = () => done(false);
      // 고른 구간 밖으로 나가면 구간 처음으로 돌아간다
      el.ontimeupdate = () => { const r = this.musicRange(); if (el.currentTime >= r.end - 0.05 || el.currentTime < r.start - 0.5) el.currentTime = r.start; };
    });
    this.audioRange = { start: +a.start || 0, end: +a.end || 0 };
    this.audioStatus = Core.resolveAudio({ mode: 'LOCAL_FILE', hasFile: true }, ok); // 손상/열기 실패 → UNAVAILABLE + 무음
  },

  recording: false,
  stop() { this.playing = false; cancelAnimationFrame(this.raf); if (this.hold) this.endHold(); this.syncPlay(); if (this.audioEl) this.audioEl.pause(); if (this.rec && this.rec.recorder) { this.cancelRecord(); } },

  async render() {
    const root = $('#replay');
    if (!this.trip) { root.innerHTML = '<p class="hint">재생할 트립을 선택하세요.</p>'; return; }
    const cfg = await Settings.config();
    if (this.map3d) { try { this.map3d.remove(); } catch { } this.map3d = null; this.marker = null; }
    this.camBearing = null; this.camCenter = null;
    // Mapbox 지도 자체가 열리지 않으면(키 문제·오프라인이 아님) 이번 화면에서는 내 키를 쓰지 않고 무키 3D로 간다.
    const res = Core.resolveMap(this.byokBroken ? null : cfg, isOnline() && !this.forceOffline, this.runtimeError, { keyless: Settings.keyless, keylessFailed: this.keylessFailed });
    this.res = res;
    let reasonText = { NO_KEY: Settings.builtin().state === 'expired' ? '앱 기본 지도 키 기한 끝 · 설정에서 내 Mapbox 무료 토큰을 넣어 주세요' : '지도 키 없음 · 기본 모드', INVALID_KEY: '키가 유효하지 않음 · 기본 모드', QUOTA_EXCEEDED: '키 한도 초과 · 기본 모드', OFFLINE: '오프라인 · 기본 모드' }[res.reason];
    if (res.kind === 'KEYLESS_3D' && reasonText) reasonText = reasonText.replace('기본 모드', '무키 3D로 표시');
    const t = this.trip, gain = Math.round(t.gain ?? Core.ascentM(t.points));
    root.innerHTML = `
      <div class="viewer">
      <div id="stage"><div id="mapwrap"><canvas id="cv"></canvas><div id="map3d" style="display:none"></div>
        <div id="pins"></div><div id="mover">${this.moveHtml()}</div>
        <canvas id="mini"></canvas>
        <div id="statOverlay" aria-label="현재 이동 거리·시간·고도"><div class="st">${statIc('dist', '거리')}<b id="nKm"></b></div><div class="st">${statIc('time', '시간')}<b id="nMin"></b></div><div class="st">${statIc('alt', '고도')}<b id="nEle"></b></div></div>
        <canvas id="prof"></canvas>
        <div id="introCard"><h2>${esc(t.name)}</h2><div class="d">${fmtDay(t.points[0].t)} · ${this.moveLabel()}</div>
          <div class="sum"><div><span>거리</span>${fmtKm(t.distanceM)}</div><div><span>시간</span>${fmtDur(t.durationMin)}</div><div><span>누적 상승</span>${gain} m</div><div><span>사진</span>${t.photos.length}장</div></div></div>
        <div id="endCard"><h2>${esc(t.name)}</h2><div class="d">${fmtDay(t.points[0].t)} · ${this.moveLabel()}</div>
          <div class="sum"><div><span>거리</span>${fmtKm(t.distanceM)}</div><div><span>시간</span>${fmtDur(t.durationMin)}</div><div><span>누적 상승</span>${gain} m</div><div><span>사진</span>${t.photos.length}장</div></div></div>
        <div id="photoOverlay"><img><div></div></div>
        <div class="mapTop"><span class="grow"></span>
          <button id="fsBtn" class="ovBtn" type="button" title="전체화면 (Esc로 나가기)" aria-label="전체화면">${FS_SVG}</button><button id="gearBtn" class="ovBtn" type="button" title="재생 설정" aria-label="재생 설정">${GEAR_SVG}</button></div>
        <div id="setPanel">${this.panelHtml(res, reasonText)}</div>
      </div>
      <div class="sheet">
        <input type="range" id="seek" min="0" max="1000" value="${Math.round(this.progress * 1000)}" aria-label="재생 위치">
        <div class="pc"><button id="phBtn" type="button" title="사진추가" aria-label="사진추가">${RI.cam}</button><button id="vidBtn" type="button" title="동영상 만들기" aria-label="동영상 만들기">${RI.film}</button>
          <button id="play" type="button" title="재생 / 일시정지" aria-label="재생 / 일시정지">${this.playing ? PAUSE_SVG : PLAY_SVG}</button>
          <button id="spdBtn" type="button" title="재생 속도" aria-label="재생 속도">1배</button><button id="shareBtn" type="button" title="공유" aria-label="공유">${svgI('<path d="M12 15V4M8 7.5L12 4l4 3.5M6 11H5v9h14v-9h-1"/>')}</button></div>
        <div id="strip"></div></div></div>
      <div id="timeline"></div>
      <div id="phEdit" class="card phEdit"></div>
      <div class="vInfo"><div class="avatar"><img src="icon.svg" alt="" width="40" height="40"></div>
        <div class="grow meta">${fmtDay(t.points[0].t)} · ${tripTypeLabel(t)} · 사진 ${t.photos.length}장</div></div>
      <h2 class="vTitle">${esc(t.name)}</h2></div>
      <div class="card exports"><h3 style="margin:0 0 10px">공유 · 영상 만들기</h3><div class="row"><button id="shPkg">패키지(zip) 내보내기</button><button id="shGpx">GPX 내보내기</button><button id="shDir">폴더에 저장</button></div><hr><div id="recBox"></div></div>`;
    $('#play').onclick = () => this.toggle();
    $('#seek').oninput = e => { this.progress = e.target.value / 1000; this.introK = 1; this.resetOutro(); this.endHold(); this.syncShown(); this.paint(); this.updPickHere(); };
    $('#gearBtn').onclick = () => $('#setPanel').classList.toggle('open');
    if (!this._panelHook) { this._panelHook = true; // 설정 창 밖을 누르면(재생 버튼 포함) 닫는다
      document.addEventListener('pointerdown', e => { const p = $('#setPanel'); if (p && p.classList.contains('open') && !p.contains(e.target) && !e.target.closest('#gearBtn')) p.classList.remove('open'); }); }
    this.bindPanel();
    // 평소에는 적당한 크기로 보이고, 사용자가 누를 때만 전체화면으로 키운다. 전체화면 API가 없는 브라우저(아이폰 사파리 등)는 화면 가득 채우기로 대신한다.
    $('#fsBtn').onclick = () => {
      const wrap = $('#stage');
      if (document.fullscreenElement) document.exitFullscreen();
      else if (wrap.classList.contains('fsFake')) wrap.classList.remove('fsFake');
      else if (wrap.requestFullscreen) wrap.requestFullscreen().catch(() => wrap.classList.add('fsFake'));
      else wrap.classList.add('fsFake');
      setTimeout(() => { if (this.map3d) this.map3d.resize(); this.paint(); }, 120);
    };
    if (!this._fsHook) { this._fsHook = true; window.addEventListener('resize', () => { if (this.map3d) this.map3d.resize(); if (this.trip) this.paint(); }); document.addEventListener('fullscreenchange', () => setTimeout(() => { if (this.map3d) this.map3d.resize(); this.paint(); }, 120));
      document.addEventListener('keydown', e => { const w = $('#stage'); if (e.key === 'Escape' && w && w.classList.contains('fsFake')) $('#fsBtn').click(); }); }
    // 재생 화면 아래 '동영상 만들기' 칸으로 내려간다(앱에서는 재생 화면이 화면을 꽉 채워 이 버튼으로 찾아간다)
    const goto = sel => { const ex = $(sel); if (document.fullscreenElement || $('#stage').classList.contains('fsFake')) $('#fsBtn').click(); ex.scrollIntoView({ behavior: 'smooth', block: 'start' }); ex.classList.add('flash'); setTimeout(() => ex.classList.remove('flash'), 1200); };
    $('#vidBtn').onclick = $('#shareBtn').onclick = () => goto('.exports'); $('#phBtn').onclick = () => goto('#phEdit');
    $('#spdBtn').onclick = () => sheetPop('재생 속도', [0.25, 0.5, 0.75, 1, 2, 4, 8].map(v => [v + '배', () => { const o = $('#oSpeed'); o.value = v; o.dispatchEvent(new Event('change')); }, v === this.speed ? 'on' : '']));
    $('#shPkg').onclick = () => this.exportPackage(false); $('#shDir').onclick = () => this.exportPackage(true); $('#shGpx').onclick = () => this.download(new Blob([Core.writeGpx(this.trip.name, this.trip.points)], { type: 'application/gpx+xml' }), this.safe() + '.gpx');
    await this.setupMap(res); if (this.res !== res) return; // 지도 실패로 다시 그려진 경우
    this.buildPhotoUi(); this.buildPhotoEdit(); this.renderRecBox(res); if (this.map3d) this.map3d.resize(); this.paint();
  },

  /** 설정 아이콘을 누르면 열리는 재생 옵션 패널 */
  panelHtml(res, reasonText) {
    const o = Settings.video, is3d = res.kind !== 'FALLBACK_25D', keyless = res.kind === 'KEYLESS_3D';
    const sel = (id, label, items, cur) => `<label>${label}</label><select id="${id}">${items.map(([v, l]) => `<option value="${v}" ${String(cur) === String(v) ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
    const mapName = { BYOK_3D: '3D 지도 (내 키)', KEYLESS_3D: '3D 지도 (무키)', FALLBACK_25D: '기본 2.5D' }[res.kind];
    return `<b>재생 설정</b>
      ${sel('oSpeed', '재생 속도', [[0.25, '0.25배'], [0.5, '0.5배'], [0.75, '0.75배'], [1, '1배'], [2, '2배'], [4, '4배'], [8, '8배']], this.speed)}
      ${sel('oLen', '재생 시간 (1배 기준)', [['auto', '자동 (산행 시간에 맞춤)'], [10, '10초'], [20, '20초'], [30, '30초'], [60, '60초']], this.playLen)}
      ${this.trip.segs && this.trip.segs.length > 1
        ? this.trip.segs.map((s, i) => `<label>활동유형 · 구간 ${i + 1} (${new Date(s.t).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false })}~)</label><select class="oSeg" data-i="${i}">${MOVE_TYPES.map(([v, l]) => `<option value="${v}" ${s.type === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`).join('')
        : sel('oMove', '활동유형', [...MOVE_TYPES], this.moveType)}
      ${is3d ? `<div class="grp">${DRONE_SVG}드론</div>
        ${sel('camMode', '드론 위치', [['auto', '자동 연출 (다양한 각도)'], ['chase', '뒤에서 따라가기'], ['orbit', '선회 (돌면서)'], ['top', '위에서 내려보기'], ['free', '직접 조작']], this.camMode)}
        <label>드론 거리 (가까이 따라갈 때) <span class="hint">멀리 ↔ 가까이</span></label><input type="range" id="camZoom" min="${this.zoomRange().min}" max="${this.zoomRange().max}" step="0.1" value="${this.camZoom}">
        <label>물러났을 때 거리 <span class="hint">가까이 ↔ 전체 경로 <b id="wsVal">${Math.round(wideShare() * 100)}%</b></span></label><input type="range" id="wideShare" min="10" max="100" step="5" value="${Math.round(wideShare() * 100)}">
        <label>물러났을 때 각도 <span class="hint">세워서 ↔ 내려다보기 <b id="wpVal">${Math.round(widePitch())}°</b></span></label><input type="range" id="widePitch" min="0" max="75" step="1" value="${Math.round(widePitch())}">` : `<div class="grp">${DRONE_SVG}드론</div><p class="hint">드론 시점은 3D 지도에서만 쓸 수 있습니다. 앱 설정의 "키 없이 3D 지도 켜기"를 켜고 온라인에서 다시 열어 주세요.</p>`}
      ${keyless ? sel('mapLook', '지도 모양', [['sat', '위성 입체'], ['vector', '일반 지도']], Settings.mapLook) : ''}
      ${is3d && !(keyless && Settings.mapLook === 'sat') ? sel('mapLabels', '지도 글자', [['place', '지명만 (건물·가게·길 이름 숨김)'], ['all', '전부 보이기'], ['none', '끄기']], Settings.mapLabels) : ''}
      ${keyless && Settings.mapLook === 'sat' ? sel('season', '계절 분위기 (색감 효과)', Core.SEASONS.map(([v, l]) => [v, l]), Settings.season) : ''}
      <div class="grp">영상</div>
      ${sel('oOrient', '영상 방향', [['land', '가로 (16:9)'], ['port', '세로 (9:16)']], o.orient)}
      <div class="grp">사진</div>
      ${sel('oStyle', '보여주는 방법', PHOTO_STYLE_OPTS, o.photoStyle)}
      ${sel('oPhotoSec', '사진 보는 시간', PHOTO_SEC_OPTS, o.photoSec)}
      <div class="grp">음악</div>
      <div class="row" style="margin-top:6px"><label class="btn">고르기<input type="file" id="pMusic" accept="audio/*" hidden></label><span class="grow" id="pMusicName">음악 없음</span><button id="pMusicDel" hidden style="padding:4px 12px;font-size:12px">빼기</button></div><div id="pMusicRange"></div>
      <div class="grp">전체 설정과 맞추기${helpBtn('sync')}</div>
      <div class="row" style="margin-top:6px"><button id="toGlobal">전체설정에 적용하기</button><button id="fromGlobal">전체설정으로 적용하기</button></div>
      <p class="hint">${mapName}${reasonText ? ' · ' + reasonText : ''}<br>지도 출처: ${esc(mapCredit(res))}</p>`;
  },
  bindPanel() {
    const on = (id, fn) => { const e = $(id); if (e) e.onchange = fn; };
    on('#oSpeed', e => { this.speed = +e.target.value; this.paint(); });
    on('#oLen', e => localStorage.setItem('liveLen', e.target.value));
    on('#oMove', async e => { // 구간 정보가 있는 트립은 그 트립에, 없으면 기본값으로 저장
      const t = this.trip; if (t.segs && t.segs.length === 1) { t.segs[0].type = e.target.value; await this.saveSegs(); } else { localStorage.setItem('moveType', e.target.value); this.saveSegs(); }
      $('#mover').innerHTML = this.moveHtml(); this.paint(); });
    document.querySelectorAll('#setPanel .oSeg').forEach(s => s.onchange = async e => { this.trip.segs[+e.target.dataset.i].type = e.target.value; await this.saveSegs(); this.paint(); });
    on('#oOrient', e => { Settings.video = Core.videoOptions({ ...Settings.video, orient: e.target.value }); syncVideoUi(); });
    on('#oStyle', e => { Settings.video = Core.videoOptions({ ...Settings.video, photoStyle: e.target.value }); syncVideoUi(); });
    on('#oPhotoSec', e => { Settings.video = Core.videoOptions({ ...Settings.video, photoSec: e.target.value }); syncVideoUi(); });
    on('#camMode', e => { this.camMode = e.target.value; localStorage.setItem('camMode', this.camMode); this.camBearing = null; this.camCenter = null; this._sight = null; this.paint(); });
    const ws = $('#wideShare'); if (ws) ws.oninput = e => { localStorage.setItem('wideShare', e.target.value / 100); $('#wsVal').textContent = e.target.value + '%'; this.paint(); };
    const wp = $('#widePitch'); if (wp) wp.oninput = e => { localStorage.setItem('widePitch', e.target.value); $('#wpVal').textContent = e.target.value + '°'; this.paint(); };
    const z = $('#camZoom'); if (z) z.oninput = e => { localStorage.setItem(this.zoomRange().key, e.target.value); this.paint(); };
    on('#season', e => { Settings.season = e.target.value; applySeason(this.map3d); });
    on('#mapLabels', e => { Settings.mapLabels = e.target.value; applyLabels(this.map3d); });
    on('#mapLook', e => { Settings.mapLook = e.target.value; this.render(); });
    const shown = async () => { const a = await Settings.audio(), nm = $('#pMusicName'); if (!nm) return; nm.textContent = a ? a.name : '음악 없음'; $('#pMusicDel').hidden = !a; fillMusicRange($('#pMusicRange')); };
    $('#pMusic').onchange = async e => { if (!e.target.files[0]) return; await Settings.saveAudio(e.target.files[0]); await this.setupAudio(); syncVideoUi(); };
    $('#pMusicDel').onclick = async () => { await Settings.clearAudio(); await this.setupAudio(); syncVideoUi(); };
    shown();
    $('#toGlobal').onclick = () => { rdSet(rdFromReplay()); toast('지금 재생 설정을 전체 설정에 저장했습니다.'); };
    $('#fromGlobal').onclick = async () => { await rdToReplay(rdGet()); toast('전체 설정을 적용했습니다.'); this.render(); };
  },

  /** 현재 지도 모양에 맞는 드론 거리(zoom) 범위. 위성영상(약 10m 해상도)은 가까이 가면 흐려져 멀리서 본다. */
  zoomRange() {
    const sat = this.res && this.res.kind === 'KEYLESS_3D' && Settings.mapLook === 'sat';
    return sat ? { key: 'camZoomSat4', min: 11, max: 15.2, def: 14.1, pitch: 62 } : { key: 'camZoomMap4', min: 12.2, max: 17.5, def: 15.3, pitch: 68 };
  },
  get camZoom() { const r = this.zoomRange(), v = parseFloat(localStorage.getItem(r.key)) || r.def; return Math.min(r.max, Math.max(r.min, v)); },

  safe() { return this.trip.name.replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_|_$/g, '') || 'trip'; },

  async setupMap(res) {
    const cv = $('#cv'), box = $('#map3d');
    this.map3d = null;
    if (res.kind === 'FALLBACK_25D') { cv.style.display = 'block'; box.style.display = 'none'; return; }
    cv.style.display = 'none'; box.style.display = 'block';
    if (res.kind === 'KEYLESS_3D') return this.setupKeyless();
    // 키가 거부되면(401/403/429) 키 상태를 바꾸고, 그 밖의 실패(라이브러리·화면 오류, 시간 초과)는 이번 화면에서만 내 키를 끈다.
    // 어느 쪽이든 무키 3D로 넘어가므로 3D 재생·녹화는 계속 쓸 수 있다. 원인 확인을 위해 오류 내용을 짧게 보여 준다.
    let done = false;
    const fail = (reason, detail) => {
      if (done || (this.res && this.res.kind !== 'BYOK_3D')) return; done = true;
      if (reason === 'INVALID_KEY' || reason === 'QUOTA_EXCEEDED') { this.runtimeError = reason; Settings.setStatus(reason === 'INVALID_KEY' ? 'INVALID' : 'QUOTA_EXCEEDED'); }
      else this.byokBroken = true;
      toast(`Mapbox 지도를 열지 못해 무키 3D 지도로 바꿉니다.${detail ? ' (' + String(detail).slice(0, 80) + ')' : ''}`, 8000); this.render();
    };
    try {
      const key = await Settings.plainKey(); if (!key) return fail('INVALID_KEY');
      await loadMapbox(); mapboxgl.accessToken = key; const c = this.trip.points.map(p => [p.lon, p.lat]);
      const lons = c.map(p => p[0]), lats = c.map(p => p[1]);
      const map = new mapboxgl.Map({ container: 'map3d', style: 'mapbox://styles/mapbox/satellite-streets-v12', center: c[0], zoom: 14, pitch: 60, maxPitch: 85,
        pixelRatio: mapDpr(), preserveDrawingBuffer: true }); // 녹화 때 지도 화면을 읽기 위해
      let loaded = false; const tm = setTimeout(() => { if (!loaded) fail('ERROR', '시간 초과'); }, 20000);
      map.on('error', e => {
        const s = e && e.error && e.error.status;
        if (s === 401 || s === 403) fail('INVALID_KEY'); else if (s === 429) fail('QUOTA_EXCEEDED');
        else if (!loaded) { clearTimeout(tm); fail('ERROR', (e && e.error && e.error.message) || s); } // 처음 열 때의 오류만 폴백 사유
      });
      map.on('load', () => {
        loaded = true; clearTimeout(tm);
        if (!map.getSource('dem')) map.addSource('dem', { type: 'raster-dem', url: 'mapbox://mapbox.mapbox-terrain-dem-v1', tileSize: 512 });
        map.setTerrain({ source: 'dem', exaggeration: 1.3 });
        applyLabels(map);
        map.addSource('r', { type: 'geojson', data: { type: 'Feature', geometry: { type: 'LineString', coordinates: c } } });
        map.addSource('rall', { type: 'geojson', data: { type: 'Feature', geometry: { type: 'LineString', coordinates: c } } }); // 아직 안 간 길: 회색 선(노란 선은 지나온 길만)
        map.addLayer({ id: 'rall', type: 'line', source: 'rall', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#aab0b6', 'line-width': 3.5 } });
        map.addLayer({ id: 'r-casing', type: 'line', source: 'r', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': 'rgba(0,0,0,.45)', 'line-width': 5 } });
        map.addLayer({ id: 'r', type: 'line', source: 'r', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffd200', 'line-width': 3 } });
        this.marker && this.marker.install();
        map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: 60, pitch: 60, bearing: 20, duration: 0 });
      });
      this.marker = curMarker(map, c[0]); this.map3d = map;
    } catch (e) { fail('ERROR', e && e.message); }
  },

  /** 키 없는 3D: MapLibre GL JS + (위성 입체: EOX Sentinel-2 cloudless | 일반: OpenFreeMap) + 공개 고도 타일(terrarium). 실패하면 기본 2.5D로 전환. */
  async setupKeyless() {
    const failK = () => { if (!this.res || this.res.kind !== 'KEYLESS_3D') return; this.keylessFailed = true; toast('무키 3D 지도를 불러오지 못해 기본 2.5D로 전환합니다.'); this.render(); };
    try {
      await loadLib('maplibregl', 'https://unpkg.com/maplibre-gl@5.24.0/dist/maplibre-gl.js', 'https://unpkg.com/maplibre-gl@5.24.0/dist/maplibre-gl.css');
      const c = this.trip.points.map(p => [p.lon, p.lat]);
      const lons = c.map(p => p[0]), lats = c.map(p => p[1]);
      const sat = Settings.mapLook === 'sat';
      registerSeasonProtocols();
      const map = new maplibregl.Map({ container: 'map3d', style: sat ? satelliteStyle() : 'https://tiles.openfreemap.org/styles/liberty', center: c[0], zoom: 14, pitch: 60, maxPitch: 85, attributionControl: { compact: true }, pixelRatio: mapDpr(),
        canvasContextAttributes: { preserveDrawingBuffer: true } }); // 녹화 때 지도 화면을 읽기 위해
      // 출처 표기는 처음부터 접어 둔다(ⓘ를 누르면 펼쳐짐). MapLibre는 새 데이터가 들어올 때마다 다시 펼치므로,
      // 사용자가 직접 ⓘ를 누르기 전까지는 계속 접는다. 영상에는 mapCredit()로 따로 새겨진다.
      const attrib = map.getContainer().querySelector('.maplibregl-ctrl-attrib');
      if (attrib) {
        let opened = false; const btn = attrib.querySelector('.maplibregl-ctrl-attrib-button'); if (btn) btn.addEventListener('click', () => { opened = true; });
        const fold = () => { if (!opened) attrib.classList.remove('maplibregl-compact-show'); };
        fold(); map.on('sourcedata', fold); map.on('styledata', fold); map.on('idle', fold);
      }
      // 위성 영상은 원본이 어두워, 영상 녹화(drawFrame3d)와 같은 밝기·채도 보정을 화면에도 준다.
      // CSS 필터라 캔버스 픽셀은 그대로여서 녹화 때 보정이 두 번 들어가지 않는다.
      if (sat) map.getCanvas().style.filter = VIDEO_TONE;
      let loaded = false; const tm = setTimeout(() => { if (!loaded) failK(); }, 20000);
      map.on('error', () => { if (!loaded) { clearTimeout(tm); failK(); } }); // 스타일/초기 로딩 실패만 폴백 사유로 본다
      map.on('load', () => {
        loaded = true; clearTimeout(tm);
        if (!map.getSource('dem')) map.addSource('dem', demSource());
        map.setTerrain({ source: 'dem', exaggeration: sat ? 1.5 : 1.3 });
        applyLabels(map);
        map.addSource('r', { type: 'geojson', data: { type: 'Feature', geometry: { type: 'LineString', coordinates: c } } });
        map.addSource('rall', { type: 'geojson', data: { type: 'Feature', geometry: { type: 'LineString', coordinates: c } } }); // 아직 안 간 길: 회색 선(노란 선은 지나온 길만)
        map.addLayer({ id: 'rall', type: 'line', source: 'rall', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#aab0b6', 'line-width': 3.5 } });
        map.addLayer({ id: 'r-casing', type: 'line', source: 'r', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': 'rgba(0,0,0,.45)', 'line-width': 5 } });
        map.addLayer({ id: 'r', type: 'line', source: 'r', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffd200', 'line-width': 3 } });
        this.marker && this.marker.install();
        if (sat) applySeason(map);
        map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: 60, pitch: 60, bearing: 20, duration: 0 });
      });
      this.marker = curMarker(map, c[0]); this.map3d = map;
    } catch { failK(); }
  },

  /**
   * 드론뷰 카메라. 지도 중심을 현재 위치에 두고 기울인 채 방향을 정하면, 카메라는 자연히 그 뒤·위에서 바라본다.
   *  chase: 경로 진행 방향(앞뒤 3% 구간으로 계산, 급회전은 각도 보간으로 완화) · orbit: 진행률에 맞춰 두 바퀴 선회
   *  top: 수직 조감 · free: 사용자가 직접 조작(카메라를 건드리지 않음). snap=true면 부드러운 추적 없이 즉시 이동(탐색/일시정지).
   */
  updateCamera(cur, snap) {
    const m = this.map3d, intro = this.introK < 1; if (!m || (this.camMode === 'free' && !intro)) return;
    const mode = this.camMode === 'free' ? 'auto' : this.camMode; snap = snap || intro || this.outroK > 0; // 시작 연출 중에는 부드러운 추적 없이 연출 값을 그대로 쓴다
    const pts = this.trip.points, n = pts.length, i = Math.floor(this.progress * (n - 1)), k = Math.max(4, Math.round(n * 0.03));
    let bearing, pitch = this.zoomRange().pitch, zoom = this.camZoom;
    if (mode === 'orbit') { bearing = (this.progress * 720) % 360; pitch = Math.min(pitch, 60); }
    else if (mode === 'top') { bearing = 0; pitch = 0; zoom = Math.min(zoom, 16); }
    else if (mode === 'auto') { const shot = Core.droneShot(this.progress), target = Core.baseBearing(pts) + shot.yaw + 45 * (this.progress - 0.5); bearing = (this.camBearing == null || snap) ? target : Core.lerpAngle(this.camBearing, target, this.ease(0.06)); pitch = shot.pitch; zoom += shot.dz; }
    else { // 진행 방향: 점 번호가 아니라 거리 기준 앞뒤 지점으로 계산해(영상의 flyView와 같은 방식) 방향이 덜컥이지 않게 한다
      const cum = this.cum(), a = Core.pathAt(pts, cum, this.progress - 0.03), b = Core.pathAt(pts, cum, this.progress + 0.03);
      const target = (a.lat === b.lat && a.lon === b.lon) ? Core.routeHeading(pts, i, k) : Core.bearingDeg(a, b);
      bearing = (this.camBearing == null || snap) ? target : Core.lerpAngle(this.camBearing, target, this.ease(0.06));
    }
    this.camBearing = bearing;
    const f = (this.camCenter == null || snap) ? 1 : this.ease(0.18); // 위치도 부드럽게 따라가기
    const c0 = this.camCenter || [cur.lon, cur.lat];
    this.camCenter = [c0[0] + (cur.lon - c0[0]) * f, c0[1] + (cur.lat - c0[1]) * f];
    let view = { center: this.camCenter, bearing, pitch, zoom };
    if (mode === 'auto' && !intro && !(this.outroK > 0)) view = this.widen(view, this.progress); // 가끔 멀리서 전체 경로를 보여 준다
    if (intro) { // 전체 경로를 위에서 본 시점 → 시작점 시점으로 부드럽게 이동(드론이 날아가 시작)
      try {
        const o = { ...this.overviewView(), pitch: 20 }, kk = this.introK, mix = (a, b) => a + (b - a) * kk;
        view = { center: [mix(o.center[0], view.center[0]), mix(o.center[1], view.center[1])], zoom: mix(o.zoom, zoom), pitch: mix(o.pitch, pitch), bearing: Core.lerpAngle(o.bearing, bearing, kk) };
        this.camBearing = view.bearing;
      } catch { }
    } else if (this.outroK > 0) { // 끝: 마지막 지점 시점 → 전체 경로가 보이는 시점으로 물러난다
      try {
        const o = this.overviewView(), kk = this.outroK, mix = (a, b) => a + (b - a) * kk;
        view = { center: [mix(view.center[0], o.center[0]), mix(view.center[1], o.center[1])], zoom: mix(zoom, o.zoom), pitch: mix(pitch, o.pitch), bearing: Core.lerpAngle(bearing, o.bearing, kk) };
        this.camBearing = view.bearing;
      } catch { }
    }
    if (mode !== 'top' && !intro && !(this.outroK > 0)) view = this.unblockView(view, this.progress, snap ? 180 : 2); // 산에 가리면 방향을 돌려 경로가 보이게
    this.camView = view;
    this.applyCam(snap);
    // 고도 타일은 늦게 뜨므로, 타일이 더 들어오면 같은 시점을 한 번 더 적용해 중심 높이를 맞춘다.
    if (!m._trekIdle) { m._trekIdle = true; m.on('idle', () => { if (this.map3d === m && this.camMode !== 'free' && !this.playing && !this.recording) this.applyCam(true); }); }
  },

  /**
   * 드론 시선 확인: 카메라 → 지금 위치·앞쪽 경로 사이를 지형이 가리면, 보이는 방향(안 되면 기울기도 세워)으로 돌린다.
   * 지형 높이는 queryTerrainElevation 으로 재고(타일이 없으면 가린 것으로 보지 않음), 판정은 10프레임마다, 돌아가는 속도는 step(도/호출)로 제한해 덜컥이지 않게 한다.
   */
  unblockView(view, p, step) {
    const m = this.map3d; if (!m || !m.getTerrain || !m.getTerrain() || !m.queryTerrainElevation) return view;
    let st = this._sight; if (!st || st.trip !== this.trip) st = this._sight = { trip: this.trip, off: 0, pit: 0, wantOff: 0, wantPit: 0, tick: 0 };
    if (st.tick-- <= 0 || step >= 180) {
      st.tick = 10;
      try {
        const pts = this.trip.points, cum = this.cum(), tg = [[0, 2], [0.025, 1], [0.05, 1]].map(([d, w]) => ({ q: Core.pathAt(pts, cum, Math.min(1, p + d)), w }));
        const full = tg.reduce((a, b) => a + b.w, 0), score = (off, dp) => this.sightScore({ ...view, bearing: view.bearing + off, pitch: Math.max(0, view.pitch + dp) }, tg);
        const cur = score(st.wantOff, st.wantPit);
        if (cur != null && cur < full) { // 지금 방향이 가려졌다 → 비용이 가장 낮은 방향을 고른다
          let best = null;
          const tryIt = (off, dp) => { const sc = score(off, dp); if (sc == null) return; const cost = (full - sc) * 100 + Math.abs(off) * 0.5 + Math.abs(dp) * 0.8 + Math.abs(off - st.wantOff) * 0.2; if (!best || cost < best.cost) best = { off, dp, cost, sc }; };
          for (const off of [0, 20, -20, 40, -40, 65, -65, 95, -95, 135, -135, 180]) tryIt(off, 0);
          if (!best || best.sc < full) for (const dp of [-12, -24]) for (const off of [0, 40, -40, 90, -90]) tryIt(off, dp); // 방향만으로 안 되면 더 위에서 본다
          if (best) { st.wantOff = best.off; st.wantPit = best.dp; }
        } else if (cur != null && (st.wantOff || st.wantPit) && score(0, 0) === full) { st.wantOff = 0; st.wantPit = 0; } // 원래 시점이 다시 보이면 돌아온다
      } catch { }
    }
    const dAng = (a, b) => ((a - b + 540) % 360) - 180, mv = (a, b, mx) => a + Math.max(-mx, Math.min(mx, dAng(b, a)));
    st.off = mv(st.off, st.wantOff, step); st.pit = st.pit + Math.max(-step * 0.5, Math.min(step * 0.5, st.wantPit - st.pit));
    return (Math.abs(st.off) < 0.01 && Math.abs(st.pit) < 0.01) ? view : { ...view, bearing: view.bearing + st.off, pitch: Math.max(0, view.pitch + st.pit) };
  },
  /** view 에서 본 카메라가 targets([{q: {lon, lat}, w}])를 지형에 가려지지 않고 보는 정도(가중 합). 지형 정보가 없으면 null */
  sightScore(view, targets) {
    const m = this.map3d, t = m.transform, rad = Math.PI / 180, lat0 = view.center[1];
    const cdist = (t && (t.cameraToCenterDistance || t._cameraToCenterDistance)) || 1.5 * ((m.getCanvas() && m.getCanvas().clientHeight) || 600);
    const mpp = 78271.517 * Math.cos(lat0 * rad) / Math.pow(2, view.zoom), D = cdist * mpp;
    const kLat = 111320, kLon = 111320 * Math.cos(lat0 * rad), hz = D * Math.sin(view.pitch * rad), b = (view.bearing + 180) * rad;
    const cLon = view.center[0] + Math.sin(b) * hz / kLon, cLat = view.center[1] + Math.cos(b) * hz / kLat;
    const g = (lon, lat) => { const e = m.queryTerrainElevation([lon, lat]); return typeof e === 'number' ? e : null; };
    const gc = g(view.center[0], view.center[1]); if (gc == null) return null;
    const hc = gc + D * Math.cos(view.pitch * rad); let sum = 0;
    for (const { q, w } of targets) {
      const hT = (g(q.lon, q.lat) ?? gc) + 6; let ok = true;
      for (let s = 0.1; s < 0.9 && ok; s += 0.1) { // 양 끝(카메라 바로 아래·경로 바로 앞 비탈)은 빼고 사이를 본다
        const gv = g(cLon + (q.lon - cLon) * s, cLat + (q.lat - cLat) * s);
        if (gv != null && gv - 4 > hc + (hT - hc) * s) ok = false;
      }
      if (ok) sum += w;
    }
    return sum;
  },

  /** 60fps 기준 보간 비율 f를 이번 프레임 간격에 맞게 바꾼다. 화면 주사율·PC 성능이 달라도 같은 속도로 따라간다. */
  ease(f) { const dt = this.frameDt || 1000 / 60; return 1 - Math.pow(1 - f, dt / (1000 / 60)); },

  /**
   * jumpTo는 중심 고도를 스스로 갱신하지 않으므로 지형 높이를 함께 넘긴다(안 하면 현재 위치가 화면 중앙에서 밀려남).
   * 재생 중에는 고도 타일이 늦게 들어올 때마다 값이 튀므로, 영상(drawFrame3d)처럼 조금씩 따라가게 한다. snap이면 바로 맞춘다.
   */
  applyCam(snap) {
    const m = this.map3d, v = this.camView; if (!m || !v) return;
    const raw = m.getTerrain && m.getTerrain() && m.queryTerrainElevation(v.center);
    let el = raw;
    if (typeof raw === 'number' && !snap && typeof this.liveEl === 'number') el = this.liveEl + (raw - this.liveEl) * this.ease(0.08);
    if (this._lastEl === el && this._lastView === v) return; // idle 반복 방지
    this._lastEl = el; this._lastView = v; this.liveEl = typeof el === 'number' ? el : null;
    m.jumpTo(typeof el === 'number' ? { ...v, elevation: el } : v);
  },

  /** 재생 진행용 누적 거리(이어 붙인 구간 사이는 짧게). 실제 거리는 realCum() */
  cum() { if (this._cumOf !== this.trip || this._cumSegs !== this.trip.segs) { this._cumOf = this.trip; this._cumSegs = this.trip.segs; this._cum = Core.playCumM(this.trip.points, this.trip.segs); this._realCum = Core.movingCumM(this.trip.points, this.trip.segs); } return this._cum; },
  realCum() { this.cum(); return this._realCum; },
  /** 점 i → i+1 구간의 속도 색(Core.speedColors). 트립·구간 활동유형이 바뀔 때만 다시 잰다 */
  speedCols() {
    const t = this.trip; if (!t) return []; const key = JSON.stringify((t.segs || []).map(s => s.type)) + '|' + globalMove();
    if (this._colOf !== t || this._colKey !== key) { this._colOf = t; this._colKey = key; this._cols = Core.speedColors(t.points, t.segs, globalMove()); this._seekRuns = null; this._seekAt = null; }
    return this._cols;
  },
  /** 진행 표시줄: 지나온 만큼만 구간 속도 색(재생 위치 = 재생용 누적 거리 비율), 남은 곳은 칠하지 않음 */
  paintSeek(seek, p) {
    const cols = this.speedCols(); if (!cols.length) { seek.style.removeProperty('--seekbg'); return; }
    if (!this._seekRuns) { const cum = this.cum(), tot = cum[cum.length - 1] || 1; this._seekRuns = Core.colorRuns(cols).map(r => ({ f0: cum[r.a] / tot, f1: cum[r.b] / tot, c: r.c })); }
    const at = Math.round(p * 1000); if (this._seekEl !== seek) { this._seekEl = seek; this._seekAt = null; } if (this._seekAt === at) return; this._seekAt = at;
    const q = at / 10, st = []; for (const r of this._seekRuns) { const a = r.f0 * 100, b = Math.min(q, r.f1 * 100); if (a >= q) break; if (b > a) st.push(`${r.c} ${a.toFixed(2)}% ${b.toFixed(2)}%`); }
    st.push(`transparent ${q.toFixed(2)}%`);
    seek.style.setProperty('--seekbg', `linear-gradient(to right, ${st.join(', ')})`);
  },
  /** 시각 t까지의 이동 시간(분). 이어 붙인 구간 사이의 빈 시간은 뺀다 */
  movedMin(t) { return Core.movingMs(this.trip.points, this.trip.segs, t) / 60000; },

  paint() {
    if (!this.trip) return; const t = this.trip, p = this.progress, n = t.points.length, cur = t.points[Math.floor(p * (n - 1))];
    const cv = $('#cv'); if (cv && cv.style.display !== 'none') { const [w, h] = fitCanvas(cv); draw25D(cv.getContext('2d'), w, h, t, p, true); }
    const mini = $('#mini'); if (mini) drawMiniRoute(mini, t, p);
    const mv = $('#mover');
    if (this.map3d && this.marker) {
      const m = this.map3d, at = Core.pathAt(t.points, this.cum(), p); this.marker.setLngLat([at.lon, at.lat]); if (!this.recording) this.syncPassed(at, p); this.updateCamera(at, !this.playing && !this.recording);
      this._overAt = at; this._overHead = this.heading(p, true); this.placeOverlay();
      // Mapbox는 화면을 그리는 순간 지형 높이에 맞춰 카메라를 다시 조정한다. 그 전에 계산한 화면 좌표는 어긋나므로
      // (등산객이 길 밖에 보이던 원인) 지도가 실제로 그려진 직후에 한 번 더 맞춘다.
      if (m._overHook !== this) { m._overHook = this; m.on('render', () => { if (this.map3d === m) this.placeOverlay(); }); }
    } else if (mv) mv.style.display = 'none';
    const cols = this.speedCols(), prof = $('#prof'); if (prof) drawProfile(prof, t, p, cols);
    const rc = this.realCum(), pi = Math.floor(p * (n - 1)), put = (id, h) => { const e = $(id); if (e && e.innerHTML !== h) e.innerHTML = h; };
    put('#nKm', `${(rc[pi] / 1000).toFixed(2)}<small> / ${fmtKm(t.distanceM)}</small>`); put('#nMin', `${Math.round(this.movedMin(cur.t))}<small> / ${fmtDur(t.durationMin)}</small>`); put('#nEle', cur.ele == null ? '–' : `${Math.round(cur.ele)}<small> m</small>`); put('#spdBtn', this.speed + '배');
    const seek = $('#seek'); if (seek && document.activeElement !== seek) seek.value = Math.round(p * 1000);
    if (seek) this.paintSeek(seek, p);
    document.querySelectorAll('#strip button').forEach(el => el.classList.toggle('done', !!this.shown[+el.dataset.k]));
    document.querySelectorAll('#timeline .shots button').forEach(el => el.classList.toggle('done', !!this.shown[+el.dataset.k]));
    document.querySelectorAll('#timeline .grp').forEach(el => { const g = this.tlGroups && this.tlGroups[+el.dataset.g]; el.classList.toggle('done', !!(g && this.shown[g[0]])); });
    const ic = $('#introCard'); if (ic) ic.style.opacity = this.introK >= 1 ? 0 : (this.introT < 3500 ? 1 : Math.max(0, 1 - (this.introT - 3500) / 1000));
    const ec = $('#endCard'); if (ec) ec.style.opacity = this.outroT > 5000 ? Math.min(1, (this.outroT - 5000) / 600) : 0; // 전체 경로를 먼저 보여 준 뒤 끝 카드
  },

  /** 이동 아이콘과 사진 이정표를 지도 위 화면 좌표로 옮긴다. 지도가 그려질 때마다(render) 다시 부른다 */
  placeOverlay() {
    const m = this.map3d, at = this._overAt, mv = $('#mover'); if (!m || !at) return;
    try {
      if (mv) { const q = m.project([at.lon, at.lat]); mv.style.display = 'block'; mv.style.transform = `translate(${q.x}px,${q.y}px) translate(-50%,-92%)`; const mc = $('#moverCv'); if (mc) { const g = mc.getContext('2d'); g.clearRect(0, 0, 200, 128); drawMover(g, this.moveType, 100, 118, 60, this.animPhase, this.relTo(m.getBearing(), this._overHead ?? 0), m.getPitch() < 25); } }
      document.querySelectorAll('#pins .pin').forEach(el => { const k = +el.dataset.k, e = this.pf[k], q = m.project([e.lon, e.lat]); el.style.transform = `translate(${q.x}px,${q.y}px)`; el.classList.toggle('done', !!this.shown[k]); });
    } catch { }
  },
  moveLabel() { return tripTypeLabel(this.trip); },
  outroK: 0, outroT: 0,
  /** 끝 연출: 마지막 지점에서 전체 경로가 보이는 시점으로 물러나며 요약 카드를 보여 준다. 약 3초 */
  stepOutro() { const k0 = Math.min(1, this.outroT / 2500); this.outroK = k0 * k0 * (3 - 2 * k0); }, // 2.5초 물러나 전체 경로 → 2.5초 그대로 → 끝 카드
  resetOutro() { this.outroK = 0; this.outroT = 0; },

  // ----- 재생 옵션(설정 아이콘) -----
  moveHtml() { return '<canvas id="moverCv" width="200" height="128"></canvas>'; },
  animPhase: 0,
  /** 이동 방향(방위각). 앞뒤 2% 지점으로 구하고 살짝 부드럽게 따라간다 */
  heading(p, smooth) {
    const pts = this.trip.points, cum = this.cum(), a = Core.pathAt(pts, cum, p - 0.02), b = Core.pathAt(pts, cum, p + 0.02);
    const h = (a.lat === b.lat && a.lon === b.lon) ? (this._head ?? 0) : Core.bearingDeg(a, b);
    if (!smooth) return h; this._head = this._head == null ? h : Core.lerpAngle(this._head, h, this.ease(0.25)); return this._head;
  },
  relTo(bearing, head) { return ((head - bearing + 540) % 360) - 180; },
  /** 지금 위치의 활동유형. 구간이 있는 트립은 지금 지나는 구간의 것, 없으면 재생 설정의 값 */
  get moveType() {
    const t = this.trip, segs = t && t.segs; if (!segs || !segs.length) return globalMove();
    const s = segs.length === 1 ? segs[0] : segs[Core.segIndex(segs, Core.pathAt(t.points, this.cum(), this.progress).t)];
    return MOVE_TYPES.some(m => m[0] === s.type) ? s.type : 'trek';
  },
  /** 구간 활동유형을 바꾸고 저장한다(앱에서는 네이티브 저장소에도) */
  async saveSegs() {
    const t = this.trip; this._cumSegs = null; await DB.put('trips', t);
    try { if (window.AndroidBridge && AndroidBridge.saveSegs) AndroidBridge.saveSegs(JSON.stringify(t.segs || [])); } catch { }
    const ic = $('#introCard .d'), ec = $('#endCard .d'), lb = `${fmtDay(t.points[0].t)} · ${tripTypeLabel(t)}`; if (ic) ic.textContent = lb; if (ec) ec.textContent = lb;
  },
  get playLen() { const v = localStorage.getItem('liveLen'); return v && v !== 'auto' ? +v : 'auto'; },
  syncPlay() { const b = $('#play'); if (b) b.innerHTML = this.playing ? PAUSE_SVG : PLAY_SVG; },

  // ----- 사진: 경로 위 위치(진행률), 이정표, 재생 중 멈춤 -----
  preparePhotos() {
    const pts = this.trip.points, cum = this.cum(), total = cum[pts.length - 1] || 1;
    this.pf = this.trip.photos.map((ph, i) => { let k = 0; while (k < pts.length - 1 && pts[k].t < ph.t) k++; return { ph, i, ix: k, f: cum[k] / total, lat: pts[k].lat, lon: pts[k].lon }; }).sort((a, b) => a.f - b.f);
    this.hold = null; this.syncShown();
  },
  /** 지금 진행률보다 앞에 있는 사진은 이미 본 것으로 본다(탐색해도 다시 멈추지 않게) */
  syncShown() { this.shown = this.pf.map(e => e.f < this.progress - 1e-9); },
  photoUrl(ph) { if (!this.photoUrls.has(ph)) this.photoUrls.set(ph, URL.createObjectURL(ph.blob)); return this.photoUrls.get(ph); },
  buildPhotoUi() {
    const pins = $('#pins'), tl = $('#timeline'); if (!pins || !tl) return; const t0 = this.trip.points[0].t;
    const hm = ms => new Date(ms).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
    // 가까운 시간(10분 안)에 찍은 사진을 한 무리(곳)로 묶는다. 지도 핀과 아래 타임라인이 같은 무리를 쓴다(핀 수 = 타임라인 곳 수)
    const groups = Core.groupPhotosByTime(this.pf.map(e => ({ t: e.ph.t })));
    this.tlGroups = groups;
    // 지도 핀: 무리마다 하나, 무리의 첫 사진 위치에 첫 사진. 여러 장이면 장수 표시. 누르면 그 무리의 첫 사진부터 재생
    if (this.map3d) groups.forEach(g => {
      const k = g[0], e = this.pf[k];
      const d = document.createElement('div'); d.className = 'pin'; d.dataset.k = k; d.title = g.length > 1 ? `사진 ${g.length}장` : `사진 ${e.i + 1}`;
      const im = document.createElement('img'); im.src = this.photoUrl(e.ph); d.appendChild(im);
      if (g.length > 1) { const c = document.createElement('em'); c.textContent = g.length; d.appendChild(c); }
      d.onclick = ev => { ev.stopPropagation(); this.jumpToPhoto(k); }; pins.appendChild(d);
    });
    // 재생 화면 아래의 사진 타임라인: 무리마다 거리·시각을 세로줄 위에 표시. 무리 안 사진은 옆으로 넘겨 보고, 누르면 그 지점부터 재생한다.
    tl.innerHTML = ''; const strip = $('#strip'); strip.innerHTML = ''; if (!this.pf.length) return;
    this.pf.forEach((e, k) => { const b = document.createElement('button'); b.type = 'button'; b.dataset.k = k; b.title = '이 사진 위치에서 재생'; b.setAttribute('aria-label', `사진 ${k + 1} 위치에서 재생`); b.innerHTML = `<img src="${this.photoUrl(e.ph)}" alt="" loading="lazy">`; b.onclick = () => this.jumpToPhoto(k); strip.appendChild(b); });
    const rc = this.realCum(), km = e => ((rc[Math.min(rc.length - 1, e.ix)] || 0) / 1000).toFixed(1) + ' km'; // 출발부터 실제 걸은 거리
    const head = document.createElement('div'); head.className = 'tlHead';
    head.innerHTML = `<b>사진</b>${groups.length}곳 · ${this.pf.length}장`; tl.appendChild(head);
    groups.forEach((g, gi) => {
      const a = this.pf[g[0]], z = this.pf[g[g.length - 1]];
      const box = document.createElement('div'); box.className = 'grp'; box.dataset.g = gi;
      const range = g.length > 1 && hm(a.ph.t) !== hm(z.ph.t) ? `${hm(a.ph.t)}~${hm(z.ph.t)}` : hm(a.ph.t);
      box.innerHTML = `<div class="mark"><i>${CAM_SVG}</i><b>${km(a)}</b>${hm(a.ph.t)}</div>
        <div class="row2"><div class="gInfo">${range} · 출발 ${Math.max(0, Math.round(this.movedMin(a.ph.t)))}분 · 사진 ${g.length}장</div><div class="shots"></div></div>`;
      const shots = box.querySelector('.shots');
      g.forEach((k, n) => {
        const b = document.createElement('button'); b.dataset.k = k; b.title = '이 사진 위치에서 재생'; if (g.length === 1) b.className = 'only';
        b.innerHTML = `<img src="${this.photoUrl(this.pf[k].ph)}" alt="" loading="lazy">${g.length > 1 ? `<small>${n + 1}/${g.length}</small>` : ''}`;
        b.onclick = ev => { ev.stopPropagation(); this.jumpToPhoto(k); }; shots.appendChild(b);
      });
      tl.appendChild(box);
    });
  },

  // ----- 사진 편집: 빼기 · 위치 옮기기 · 이 위치에 넣기 · 기간 사진 모두 가져오기 -----
  // 위치는 재생 막대를 움직이거나 지도에서 트랙을 눌러 고른다(가장 가까운 트랙 지점에 놓임).
  pick: null, // { mode: 'move', k } | { mode: 'add' }
  /** 지금 재생 위치의 트랙 지점 { t, lat, lon } */
  posHere() { const pts = this.trip.points, cur = Core.pathAt(pts, this.cum(), this.progress), q = pts[Math.min(pts.length - 1, cur.i ?? 0)]; return { t: q.t, lat: q.lat, lon: q.lon }; },
  hereText() { const q = this.posHere(); return `${new Date(q.t).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false })} · 출발 ${Math.max(0, Math.round(this.movedMin(q.t)))}분`; },
  buildPhotoEdit() {
    const box = $('#phEdit'); if (!box) return; const pts = this.trip.points, embed = !!window.AndroidBridge;
    const hm = ms => new Date(ms).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
    const pk = this.pick;
    box.innerHTML = `<div class="phHead"><h3>사진 ${this.pf.length}장</h3>
        <div class="row"><button id="phAdd" title="고른 사진을 지금 위치에 넣기">여기 넣기</button><button id="phScan" title="${embed ? '트랙 기간에 찍은 사진을 모두 찾아 넣기' : '폴더에서 트랙 기간에 찍은 사진을 찾아 넣기'}">자동 사진 추가</button><button id="phEditBtn">${this.phOpen ? '편집 닫기' : '편집'}</button></div></div>
      ${pk ? `<div class="phPick"><b>${pk.mode === 'move' ? `사진 ${pk.k + 1} 옮기기` : '사진 넣을 위치 고르기'}</b> — 재생 막대를 움직이거나 지도에서 트랙을 누르세요.<br>고른 위치: <span id="phHere">${this.hereText()}</span>
        <div class="row" style="margin-top:8px"><button class="primary" id="phOk">${pk.mode === 'move' ? '여기로 옮기기' : '여기에 넣을 사진 고르기'}</button><button id="phCancel">취소</button></div></div>` : ''}
      ${this.phOpen ? `<div class="phList">${this.pf.map((x, k) => `<div class="phItem${pk && pk.mode === 'move' && pk.k === k ? ' on' : ''}"><img src="${this.photoUrl(x.ph)}" alt=""><span><b>${hm(x.ph.t)}</b>출발 ${Math.max(0, Math.round(this.movedMin(x.ph.t)))}분</span>
          <button data-phmove="${k}">옮기기</button><button data-phdel="${k}">빼기</button></div>`).join('') || '<p class="hint">사진이 없습니다.</p>'}</div>` : ''}
      <p class="hint">${Core.hasPlan(this.trip.segs) ? `계획 경로에는 고른 사진 중 GPS 위치가 경로에서 ${Core.PHOTO_GPS_NEAR_M} m 안인 것만 놓입니다.` : `사진 속 GPS 위치가 트랙에서 ${Core.PHOTO_GPS_NEAR_M} m 안이면 그 자리에, 아니면 찍은 시각으로 놓입니다.`}${embed ? '' : ' 브라우저는 저장소 전체를 볼 수 없어 사진 폴더를 골라야 합니다.'}</p>`;
    $('#phEditBtn').onclick = () => { this.phOpen = !this.phOpen; this.buildPhotoEdit(); };
    $('#phAdd').onclick = () => { this.pick = { mode: 'add' }; this.buildPhotoEdit(); };
    $('#phScan').onclick = () => this.scanPeriodPhotos();
    box.querySelectorAll('[data-phdel]').forEach(b => b.onclick = () => this.removePhoto(+b.dataset.phdel));
    box.querySelectorAll('[data-phmove]').forEach(b => b.onclick = () => { const k = +b.dataset.phmove; this.pick = { mode: 'move', k }; this.endHold(); this.progress = this.pf[k].f; this.syncShown(); this.paint(); this.buildPhotoEdit(); });
    if ($('#phCancel')) $('#phCancel').onclick = () => { this.pick = null; this.buildPhotoEdit(); };
    if ($('#phOk')) $('#phOk').onclick = () => { const q = this.posHere(), p = this.pick; this.pick = null; if (p.mode === 'move') this.movePhoto(p.k, q); else this.addPhotoAt(q); };
    // 고르는 중에는 지도에서 트랙을 눌러 위치를 정할 수 있다
    const m = this.map3d; if (m && !m._phClick) { m._phClick = true; m.on('click', ev => {
      if (!this.pick) return; const i = Core.nearestIndex(pts, ev.lngLat.lat, ev.lngLat.lng), cum = this.cum();
      this.introK = 1; this.resetOutro(); this.endHold(); this.progress = cum[i] / (cum[pts.length - 1] || 1); this.syncShown(); this.paint(); this.updPickHere(); }); }
  },
  updPickHere() { const el = $('#phHere'); if (el) el.textContent = this.hereText(); },
  /** 웹 단독: 바뀐 사진 목록을 저장하고 재생 위치는 그대로 둔 채 화면을 다시 그린다 */
  async savePhotos(photos, msg) {
    const p = this.progress; this.trip.photos = photos.sort((a, b) => a.t - b.t); await DB.put('trips', this.trip);
    this.photoUrls = new Map(); this.preparePhotos(); this.progress = p; this.syncShown(); await this.render(); if (msg) toast(msg);
  },
  async removePhoto(k) {
    const e = this.pf[k]; if (!e || !await IosUI.confirm('이 사진을 트립에서 뺄까요? (사진 파일은 지우지 않습니다)', { ok: '빼기', danger: true })) return;
    if (window.AndroidBridge) return appPhotoCall('photoRemove', e.ph.appIdx ?? e.i);
    this.savePhotos(this.trip.photos.filter(x => x !== e.ph), '사진을 뺐습니다.');
  },
  movePhoto(k, q) {
    const e = this.pf[k]; if (!e) return;
    if (window.AndroidBridge) return appPhotoCall('photoMove', e.ph.appIdx ?? e.i, q.t, q.lat, q.lon);
    this.savePhotos(this.trip.photos.map(x => x === e.ph ? { ...x, t: q.t, lat: q.lat, lon: q.lon } : x), '사진 위치를 옮겼습니다.');
  },
  addPhotoAt(q) {
    if (window.AndroidBridge) return appPhotoCall('photoAddAt', q.t, q.lat, q.lon);
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/*'; inp.multiple = true;
    inp.onchange = () => { const fs = [...inp.files]; if (!fs.length) return; const have = new Set(this.trip.photos.map(x => x.name + '|' + x.t));
      const add = fs.map(f => ({ t: q.t, name: f.name, lat: q.lat, lon: q.lon, blob: f })).filter(x => !have.has(x.name + '|' + x.t));
      this.savePhotos([...this.trip.photos, ...add], `사진 ${add.length}장을 이 위치에 넣었습니다.`); };
    inp.click();
  },
  /** 트랙 시작~끝(앞뒤 10분) 사이에 찍은 사진을 모두 가져온다. 앱은 폰 사진에서 찾고, 웹은 고른 폴더에서 찾는다 */
  scanPeriodPhotos() {
    if (window.AndroidBridge) return appPhotoCall('photoScan');
    const inp = document.createElement('input'); inp.type = 'file'; inp.multiple = true;
    if ('webkitdirectory' in inp) inp.webkitdirectory = true; // 폴더 통째로(하위 폴더 포함)
    inp.onchange = () => this.importPeriodFiles([...inp.files]);
    inp.click();
  },
  async importPeriodFiles(files) {
    const fs = files.filter(f => /\.jpe?g$/i.test(f.name)); if (!fs.length) return toast('JPEG 사진이 없습니다.');
    toast(`사진 ${fs.length}장 확인 중…`, 60000);
    const t = this.trip, exif = []; let none = 0;
    for (const f of fs) { const m = await readPhotoMeta(f); if (m) exif.push(m); else none++; }
    const offset = -new Date(t.points[0].t).getTimezoneOffset() / 60, plan = Core.hasPlan(t.segs), m = Core.placePhotos(exif, t.points, t.segs, offset);
    const have = new Set(t.photos.map(x => x.name + '|' + x.t)), fresh = m.matched.filter(x => !have.has(x.name + '|' + x.t)), dup = m.matched.length - fresh.length;
    await this.savePhotos([...t.photos, ...fresh], `${plan ? '경로에 맞는' : '이 기간'} 사진 ${fresh.length}장을 넣었습니다. (전체 ${fs.length}장 중 ${plan ? '경로에서 멀거나 위치 없음' : '기간 밖'} ${m.unmatched}장${dup ? `, 이미 있음 ${dup}장` : ''}${none ? `, 시각·위치 없음 ${none}장` : ''}${m.byGps ? ` · GPS로 놓은 사진 ${m.byGps}장` : ''})`);
  },
  jumpToPhoto(k) {
    if (this.recording) return; this.introK = 1; this.resetOutro(); this.endHold(); this.progress = Math.max(0, this.pf[k].f - 0.0004); this.syncShown(); this.paint();
    if (!this.playing) this.toggle();
  },
  startHold(k) {
    const e = this.pf[k], o = Settings.video, ov = $('#photoOverlay'), wrap = $('#mapwrap'); this.shown[k] = true;
    this.hold = { k, el: 0, dur: o.photoSec * 1000 }; if (!ov) return;
    let dx = 0, dy = 0; if (this.map3d) { try { const q = this.map3d.project([e.lon, e.lat]); dx = q.x - wrap.clientWidth / 2; dy = q.y - 52 - wrap.clientHeight * 0.46; } catch { } }
    const pst = Core.pickPhotoStyle(o.photoStyle, Math.random() * 1e6 | 0);
    ov.querySelector('img').src = this.photoUrl(e.ph); ov.querySelector('div').textContent = `사진 ${e.i + 1} / ${this.pf.length}`;
    playPhotoIn(ov, pst, dx, dy);
  },
  endHold() { this.hold = null; const ov = $('#photoOverlay'); if (ov) photoOut(ov); },

  /** 시작 연출: 전체 경로를 위에서 보여 준 뒤(제목·요약 카드) 시작점으로 날아간다. 약 4.5초 */
  stepIntro() { const k0 = Math.min(1, Math.max(0, (this.introT - 1500) / 3000)); this.introK = this.introT >= 4500 ? 1 : k0 * k0 * (3 - 2 * k0); },

  toggle() {
    this.playing = !this.playing; this.syncPlay();
    if (this.playing) { if (this.progress >= 1) { this.progress = 0; this.introK = 0; this.introT = 0; this.resetOutro(); this.endHold(); this.syncShown(); } this.last = performance.now(); if (this.audioEl && this.audioStatus === 'LOCAL_READY') { const r = this.musicRange(); if (this.audioEl.currentTime < r.start || this.audioEl.currentTime >= r.end) this.audioEl.currentTime = r.start; this.audioEl.play().catch(() => { }); } this.loop(); }
    else if (this.audioEl) this.audioEl.pause();
  },
  loop() {
    this.raf = requestAnimationFrame(now => {
      if (!this.playing) return;
      const dt = Math.min(100, Math.max(0, now - this.last)); this.frameDt = dt; this.last = now; // 창이 가려졌다 돌아와도 한 번에 건너뛰지 않게 상한
      if (this.introK < 1) { this.introT += dt; this.stepIntro(); this.paint(); this.loop(); return; }
      if (this.hold) { this.hold.el += dt; if (this.hold.el >= this.hold.dur) this.endHold(); else { this.paint(); this.loop(); return; } }
      else {
        // 1배: 산행 1시간을 30초에 재생(산행 시간에 비례). 시간 정보가 없거나 아주 짧으면 최소 6초(산행 시간에 비례). 시간 정보가 없거나 아주 짧으면 최소 3초. 설정에서 고정 시간도 고를 수 있다
        const playSec = this.playLen === 'auto' ? Math.max(6, (this.trip.durationMin || 0) * 30 / 60) : this.playLen;
        let step = dt / 1000 * this.speed / playSec;
        // 지도 타일이 아직 덜 그려졌으면 잠깐 천천히 가서, 흐리거나 빈 지도를 스쳐 지나가지 않게 한다(영상은 프레임마다 기다림).
        const m = this.map3d; if (m && m.areTilesLoaded && !m.areTilesLoaded()) step *= 0.35;
        const prev = this.progress; this.progress = Math.min(1, prev + step); this.animPhase += dt / 1000;
        const k = this.pf.findIndex((e, i) => !this.shown[i] && e.f <= this.progress + 1e-9); // 사진 위치에 닿으면 멈추고 사진을 보여 준다
        if (k >= 0) { this.progress = Math.max(prev, this.pf[k].f); this.startHold(k); this.paint(); this.loop(); return; }
      }
      if (this.progress >= 1 && !this.hold && this.outroT < 5700) { this.outroT += dt; this.stepOutro(); this.paint(); this.loop(); return; } // 끝 연출
      this.paint();
      if (this.progress >= 1 && !this.hold) { this.playing = false; this.syncPlay(); if (this.audioEl) this.audioEl.pause(); } else this.loop();
    });
  },

  /**
   * 만든 동영상을 SNS로 공유한다. 폰 브라우저(안드로이드 크롬·아이폰 사파리)와 윈도우 크롬·엣지는 공유 창이 열려 카카오톡·인스타그램 등을 고를 수 있다.
   * 공유 창은 사용자가 누른 직후에만 열 수 있어 녹화가 끝난 뒤 버튼으로 연다. 안 되는 브라우저는 저장하고 안내한다.
   */
  async shareVideo() {
    const r = this.rec; if (!r || !r.blob) return;
    const name = this.safe() + '.' + r.ext;
    if (window.AndroidBridge) return saveToAndroid(r.blob, name); // 앱에서는 갤러리에 저장한 뒤 공유 창이 열린다
    const file = new File([r.blob], name, { type: r.blob.type });
    if (navigator.canShare && navigator.share && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: this.trip.name, text: `${this.trip.name} · ${fmtKm(this.trip.distanceM)} · MyFootPrint` }); }
      catch (e) { if (e.name !== 'AbortError') toast('공유하지 못했습니다. 동영상을 저장해 SNS 앱에서 올려 주세요.'); }
      return;
    }
    this.download(r.blob, name); toast('이 브라우저는 바로 공유할 수 없어 동영상을 저장했습니다. SNS 앱에서 저장한 동영상을 올려 주세요.');
  },
  download(blob, name) { if (window.AndroidBridge) return saveToAndroid(blob, name); const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); },

  async exportPackage(toFolder) {
    const enc = new TextEncoder(), files = [{ name: 'trip.gpx', data: enc.encode(Core.writeGpx(this.trip.name, this.trip.points)) },
      { name: 'photos.csv', data: enc.encode(this.trip.photos.map(p => `${p.t},${p.lat},${p.lon},${p.name}`).join('\n')) }];
    for (const p of this.trip.photos) files.push({ name: 'photos/' + p.name, data: new Uint8Array(await p.blob.arrayBuffer()) });
    const zip = Core.zipStore(files), name = this.safe() + '.trekpkg.zip';
    if (!toFolder) { this.download(zip, name); toast('패키지를 다운로드했습니다.'); return; }
    if (!window.showDirectoryPicker) { toast('이 브라우저는 폴더 저장을 지원하지 않습니다. (Edge/Chrome 필요)'); return; }
    try { const dir = await showDirectoryPicker({ mode: 'readwrite' }); const fh = await dir.getFileHandle(name, { create: true }); const w = await fh.createWritable(); await w.write(zip); await w.close(); toast('폴더에 저장했습니다.'); }
    catch (e) { if (e.name !== 'AbortError') toast('폴더에 쓸 수 없습니다. 다시 선택하세요.'); }
  },

  // ----- 영상 녹화(실시간 캡처). 3D는 개방 데이터를 쓰는 무키 3D만, 출처를 영상에 새겨서 저장한다. -----
  renderRecBox(res) {
    // 앱에 '영상 만드는 중'을 알려, 앱이 뒤로 가면 "돌아오면 이어서 만듭니다" 알림을 띄우게 한다
    try { if (window.AndroidBridge && AndroidBridge.rendering) AndroidBridge.rendering(!!(this.rec && this.rec.state === 'rendering')); } catch { }
    const box = $('#recBox'); if (!box) return; const r = this.rec, can3d = Core.canRecord3D(res.kind) && !!this.map3d;
    if (r && r.state === 'rendering') box.innerHTML = `<progress value="${r.progress}" max="1"></progress><div class="row"><span class="hint grow">영상 만드는 중… ${Math.round(r.progress * 100)}% · 끝날 때까지 이 창을 앞에 두세요</span><button class="sm" id="recCancel">취소</button></div>`;
    else if (r && r.state === 'done') box.innerHTML = `<p>영상을 만들었습니다. (${(r.blob.size / 1048576).toFixed(1)} MB, ${r.ext.toUpperCase()})</p>${r.audioNote ? `<p class="hint">${r.audioNote}</p>` : ''}<div class="row recBtns"><button class="primary sm" id="recSave">동영상 저장</button><button class="primary sm" id="recShare">SNS로 공유</button><button class="sm" id="recClose">닫기</button></div>${r.ext === 'webm' ? '<p class="hint">이 브라우저는 WEBM 형식으로만 만들 수 있어, 일부 SNS(인스타그램 등)는 올리지 못할 수 있습니다. 크롬·엣지 최신 버전은 MP4로 만듭니다.</p>' : ''}`;
    else if (r && r.state === 'failed') box.innerHTML = `<p>${esc(r.msg)}</p><button id="recClose">닫기</button>`;
    else box.innerHTML = `<div class="row recBtns">${can3d ? '<button class="primary sm" id="rec3d">3D 동영상</button>' : ''}<button class="sm" id="recStart">2.5D 동영상</button><button class="sm" id="recShorts" title="세로 9:16 · 15초로 맞춰 바로 만듭니다">쇼츠 만들기</button></div>
      ${videoOptionsHtml()}
      ${can3d ? '<p class="hint">개인·가족 공유용(비상업)입니다. 지도 출처는 영상에 표시되지 않고 재생 설정(⚙) 패널에서 볼 수 있습니다.</p>' : ''}`;
    const on = (id, fn) => { const e = $(id); if (e) e.onclick = fn; };
    bindVideoOptions(this);
    on('#recShorts', () => { Settings.video = Core.videoOptions({ ...Settings.video, orient: 'port', length: 15 }); syncVideoUi(); toast('쇼츠: 세로(9:16) · 15초로 만듭니다.'); this.startRecord(can3d); });
    on('#recStart', () => this.startRecord(false)); on('#rec3d', () => this.startRecord(true)); on('#recCancel', () => this.cancelRecord()); on('#recClose', () => { this.rec = null; this.renderRecBox(this.res); });
    on('#recSave', () => this.download(this.rec.blob, this.safe() + '.' + this.rec.ext)); on('#recShare', () => this.shareVideo());
  },

  async startRecord(use3d) {
    const fail = msg => { this.rec = { state: 'failed', msg }; this.renderRecBox(this.res); };
    if (!window.MediaRecorder) return fail('이 브라우저는 영상 녹화를 지원하지 않습니다.');
    if (use3d && !(Core.canRecord3D(this.res.kind) && this.map3d)) return fail('3D 지도를 사용할 수 없습니다.');
    const opt = Core.recordingOptions({ fps: 30, durationSec: Core.optionDurationSec(this.trip.photos.length, Core.totalDistanceM(this.trip.points), Settings.video) }), cvs = document.createElement('canvas'); ({ w: VW, h: VH } = Core.videoSize(Settings.video)); cvs.width = VW; cvs.height = VH;
    const ctx = cvs.getContext('2d');
    this.stop(); this.introK = 1; this.resetOutro(); this.endHold(); const sp = $('#setPanel'); if (sp) sp.classList.remove('open');
    const r = this.rec = { state: 'rendering', progress: 0, recorder: null, cancelled: false }; this.renderRecBox(this.res);
    const lock = LOCK_UI;
    lock(true);
    const images = new Map();
    for (const p of this.trip.photos) { try { images.set(p, await createImageBitmap(p.blob, { imageOrientation: 'from-image' })); } catch { } }
    if (use3d) {
      this.sizeFor3dVideo(true);
      this.recording = false; this.progress = 0; this.paint(); // 시작 위치로 이동하고 타일이 뜰 때까지 대기(최대 10초)
      await new Promise(res => { const tm = setTimeout(res, 10000); this.map3d.once('idle', () => { clearTimeout(tm); res(); }); this.map3d.triggerRepaint(); });
      this.recording = true;
    }
    if (this.rec !== r) { this.recording = false; lock(false); this.sizeFor3dVideo(false); return; } // 준비 중 취소
    if (use3d && window.VideoEncoder) {
      // 한 장씩 그려 저장한다(음악 포함). 기기가 느려도 끊기지 않는다.
      try {
        if (await this.encodeFrames(ctx, cvs, opt, images, r)) return;
      } catch (e) { console.warn('frame encode failed', e); }
      if (this.rec !== r) return;
      this.recording = true;
    }
    const stream = cvs.captureStream(opt.fps); let audioNote = '', hasAudio = false;
    if (this.audioEl && this.audioStatus === 'LOCAL_READY' && this.audioEl.captureStream) { try { this.audioEl.currentTime = this.musicRange().start; await this.audioEl.play(); this.audioEl.captureStream().getAudioTracks().forEach(t => { stream.addTrack(t); hasAudio = true; }); audioNote = '음악의 저작권 책임은 사용자에게 있습니다.'; } catch { audioNote = '음악을 넣지 못해 무음으로 저장했습니다.'; } }
    else if (this.audioStatus === 'UNAVAILABLE') audioNote = '음악 파일을 열 수 없어 무음으로 저장했습니다.';
    const mime = Core.pickVideoMime(hasAudio, m => MediaRecorder.isTypeSupported(m));
    if (!mime) { this.recording = false; lock(false); this.sizeFor3dVideo(false); return fail('이 브라우저에서는 영상 인코딩을 지원하지 않습니다.'); }
    const chunks = [], recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8000000 }); r.recorder = recorder;
    recorder.ondataavailable = e => e.data.size && chunks.push(e.data);
    // 만드는 동안 화면이 저절로 꺼지지 않게 한다(꺼지면 녹화가 멈춘다)
    const keepOn = async () => { try { if (navigator.wakeLock && !isHidden() && !(this._recLock && !this._recLock.released)) this._recLock = await navigator.wakeLock.request('screen'); } catch { } };
    keepOn();
    recorder.onstop = () => {
      try { if (this._recLock) this._recLock.release(); } catch { } this._recLock = null;
      this.recording = false; lock(false); this.sizeFor3dVideo(false); if (use3d) this.restoreRoute(); if (this.audioEl) this.audioEl.pause(); images.forEach(i => i.close());
      const ext = mime.startsWith('video/mp4') ? 'mp4' : 'webm';
      this.rec = r.cancelled ? null : { state: 'done', ext, blob: new Blob(chunks, { type: mime.split(';')[0] }), audioNote }; if ($('#recBox')) this.renderRecBox(this.res);
    };
    const total = opt.durationSec * 1000, tail = 1500; let t0 = null, pausedAt = null;
    // 가려지면 녹화를 멈추고, 다시 보이면 멈춘 시간만큼 미뤄서 이어서 녹화한다
    const onVis = () => {
      if (r.cancelled || this.rec !== r || recorder.state === 'inactive') return document.removeEventListener('visibilitychange', onVis);
      if (isHidden() && pausedAt == null) { pausedAt = performance.now(); try { recorder.pause(); } catch { } if (this.audioEl) this.audioEl.pause(); }
      else if (!isHidden() && pausedAt != null) { if (t0 != null) t0 += performance.now() - pausedAt; pausedAt = null; keepOn(); try { recorder.resume(); } catch { } if (hasAudio && this.audioEl) this.audioEl.play().catch(() => { }); toast('영상 만들기를 이어서 합니다.'); requestAnimationFrame(step); }
    };
    document.addEventListener('visibilitychange', onVis); this._recVis = onVis;
    const pts = this.trip.points, photos = this.trip.photos.filter(p => images.get(p) && p.t >= pts[0].t - 600000 && p.t <= pts[pts.length - 1].t + 600000);
    const cum = this.cum(), fracs = photos.map(p => { let k = 0; while (k < pts.length - 1 && pts[k].t < p.t) k++; return cum[k] / (cum[pts.length - 1] || 1); });
    this.videoFracs = fracs; this.videoFracsIndex = this.photoIndexes(photos);
    const step = now => {
      if (r.cancelled || this.rec !== r) return;
      if (pausedAt != null || isHidden()) { if (pausedAt == null) onVis(); return; } // 멈춘 동안은 그리지 않는다(돌아오면 onVis가 다시 시작)
      if (t0 == null) t0 = now;
      const f = Math.min(1, Math.max(0, (now - t0) / total));
      if (use3d) { this.drawFrame3d(ctx, Core.videoFrame(f * opt.durationSec, opt.durationSec, fracs, Settings.video.photoSec), images, photos); }
      else { ctx.fillStyle = '#f1f3f5'; ctx.fillRect(0, 0, VW, VH); draw25D(ctx, VW, VH, this.trip, f); }
      r.progress = f; const pg = $('#recBox progress'); if (pg) pg.value = f; const tx = $('#recBox .hint'); if (tx) tx.textContent = `영상 만드는 중… ${Math.round(f * 100)}% · 끝날 때까지 이 창을 앞에 두세요`;
      if (now - t0 >= total + tail) recorder.stop(); else requestAnimationFrame(step);
    };
    recorder.start(250); requestAnimationFrame(step);
  },

  photoIndexes(photos) { const pts = this.trip.points; return photos.map(p => { let k = 0; while (k < pts.length - 1 && pts[k].t < p.t) k++; return k; }); },

  /** 3D 영상을 한 프레임씩 그려 MP4(H.264)로 만든다. 지원하지 않으면 false(실시간 녹화로 대신함) */
  async encodeFrames(ctx, cvs, opt, images, r) {
    const config = await pickEncoderConfig(opt.fps);
    if (!config) return false;
    await loadLib('Mp4Muxer', 'mp4-muxer.js');
    // 음악은 먼저 영상 길이에 맞춰 만들어 둔다. 실패하면 무음으로 계속한다.
    let music = null, audioNote = '';
    const song = await Settings.audio();
    if (song) {
      try { music = await renderMusic(song.blob, opt.durationSec, +song.start || 0, +song.end || 0); } catch (e) { console.warn('music failed', e); }
      audioNote = music ? '음악의 저작권 책임은 사용자에게 있습니다.' : '음악을 넣지 못해 무음으로 저장했습니다.';
    }
    const muxer = new Mp4Muxer.Muxer({ target: new Mp4Muxer.ArrayBufferTarget(), video: { codec: 'avc', width: VW, height: VH }, ...(music ? { audio: { codec: music.muxCodec, sampleRate: music.buffer.sampleRate, numberOfChannels: 2 } } : {}), fastStart: 'in-memory' });
    let error = null;
    const encoder = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: e => { error = e; } });
    encoder.configure(config);
    const m = this.map3d, pts = this.trip.points, cum = this.cum();
    const photos = this.trip.photos.filter(p => images.get(p) && p.t >= pts[0].t - 600000 && p.t <= pts[pts.length - 1].t + 600000);
    const fracs = photos.map(p => { let k = 0; while (k < pts.length - 1 && pts[k].t < p.t) k++; return cum[k] / (cum[pts.length - 1] || 1); });
    this.videoFracs = fracs; this.videoFracsIndex = this.photoIndexes(photos); this.flyEl = null;
    if (m.getLayer('r-casing')) { m.setPaintProperty('r', 'line-width', 4); m.setPaintProperty('r-casing', 'line-width', 6.5); }
    this.showMarkerLayers(false);
    if (m.getTerrain()) m.setTerrain({ source: 'dem', exaggeration: 1.15 }); // 가까운 바위가 솟아 뭉개지지 않게
    if (m.getLayer('sat')) m.setPaintProperty('sat', 'raster-fade-duration', 0);
    const settle = () => new Promise(res => { const done = () => { clearTimeout(tm); m.off('idle', done); res(); }, tm = setTimeout(done, 4000); m.once('idle', done); m.triggerRepaint(); });
    const finish = () => { this.recording = false; lock(false); this.sizeFor3dVideo(false); this.restoreRoute(); images.forEach(i => i.close()); };
    const lock = LOCK_UI;
    const total = Math.round(opt.durationSec * opt.fps);
    try {
      // 가려지면 멈추고, 다시 보이면 지도를 다시 그린 뒤 이어서 만든다
      const pauseIfHidden = async () => {
        if (!isHidden()) return false;
        const tx = $('#recBox .hint'); if (tx) tx.textContent = `잠시 멈춤 (${Math.round(r.progress * 100)}%) · 앱으로 돌아오면 이어서 만듭니다`;
        await waitShown(); if (r.cancelled || this.rec !== r) return true;
        toast('영상 만들기를 이어서 합니다.'); m.resize(); await settle(); return true;
      };
      for (let k = 0; k < total; k++) {
        if (r.cancelled || this.rec !== r) { encoder.close(); finish(); return true; }
        if (error) throw error;
        await pauseIfHidden();
        if (r.cancelled || this.rec !== r) { encoder.close(); finish(); return true; }
        const sec = k / opt.fps, fr = { ...Core.videoFrame(sec, opt.durationSec, fracs, Settings.video.photoSec), sec };
        this.drawFrame3d(ctx, fr, images, photos); // 카메라를 옮기고
        if (fr.phase !== 'photo') { await settle(); this.drawFrame3d(ctx, fr, images, photos); } // 지도가 다 그려진 뒤 다시 합성
        if (isHidden()) { k--; continue; } // 그리는 사이에 가려졌으면 이 장은 버리고 돌아온 뒤 다시 그린다
        const frame = new VideoFrame(cvs, { timestamp: Math.round(sec * 1e6), duration: Math.round(1e6 / opt.fps) });
        encoder.encode(frame, { keyFrame: k % (opt.fps * 2) === 0 }); frame.close();
        while (encoder.encodeQueueSize > 4) await new Promise(res => setTimeout(res, 5));
        r.progress = (k + 1) / total; const pg = $('#recBox progress'); if (pg) pg.value = r.progress; const tx = $('#recBox .hint'); if (tx) tx.textContent = `영상 만드는 중… ${Math.round(r.progress * 100)}% · 끝날 때까지 이 창을 앞에 두세요`;
      }
      await encoder.flush(); if (music) await encodeMusic(music, muxer); muxer.finalize(); encoder.close();
    } catch (e) { this.restoreRoute(); throw e; }
    finish();
    this.rec = { state: 'done', ext: 'mp4', blob: new Blob([muxer.target.buffer], { type: 'video/mp4' }), audioNote };
    if ($('#recBox')) this.renderRecBox(this.res);
    return true;
  },

  /** 녹화 동안 지도를 영상 비율(가로 16:9 / 세로 9:16)로 바꾸고 캔버스를 영상 크기로 렌더링해, 잘라내거나 확대하지 않게 한다. 끝나면 되돌린다. */
  sizeFor3dVideo(on) {
    const m = this.map3d, wrap = $('#mapwrap'), stage = $('#stage'); if (!m || !wrap || !m.setPixelRatio) return;
    const shownW = wrap.clientWidth; stage.classList.toggle('rec', on);
    const cw = VW > VH ? 900 : 506, ch = VW > VH ? 506 : 900;
    if (on) {
      if (document.fullscreenElement) document.exitFullscreen(); stage.classList.remove('fsFake'); // 녹화는 정해진 크기로 한다
      const sc = Math.min(1, shownW / cw, Math.max(0.3, (innerHeight - 140) / ch));
      wrap.style.width = cw + 'px'; wrap.style.height = ch + 'px'; // 좁은 화면에서는 축소해서 보여 준다
      if (sc < 1) { wrap.style.transformOrigin = '0 0'; wrap.style.transform = `scale(${sc})`; wrap.style.marginBottom = `${-ch * (1 - sc)}px`; wrap.style.marginRight = `${-cw * (1 - sc)}px`; }
    } else for (const k of ['width', 'height', 'transform', 'transformOrigin', 'marginBottom', 'marginRight']) wrap.style[k] = '';
    m.setPixelRatio(on ? VW / cw : mapDpr()); m.resize();
  },

  /** 녹화 중에는 지나온 구간만 그린다. upto=null이면 전체 경로 */
  setRoute(upto, tip) {
    const src = this.map3d && this.map3d.getSource('r'); if (!src) return;
    if (upto == null) this._ri = -1; // 전체 경로로 되돌리면 다음 그릴 때 지나온 길만 다시 그린다
    try { if (this.map3d.getLayer('rall')) this.map3d.setLayoutProperty('rall', 'visibility', this.recording ? 'none' : 'visible'); } catch { }
    const c = this.trip.points.map(p => [p.lon, p.lat]);
    src.setData({ type: 'Feature', geometry: { type: 'LineString', coordinates: upto == null ? c : [...c.slice(0, upto + 1), tip] } });
  },
  /** 재생 중 노란 선은 지나온 길만(안 간 길은 옅은 흰 선) */
  syncPassed(at, p) {
    if (!this.map3d || !this.map3d.getSource('r')) return;
    // 마커 위치(거리 기준)와 같은 기준으로 지나온 점까지만 그린다(점 번호 비율로 하면 점이 촘촘한 구간에서 노란 선이 마커 앞서 나간다)
    const now = performance.now(); if (this.playing && at.i === this._ri && now - (this._riT || 0) < 80) return;
    this._ri = at.i; this._riT = now; this.setRoute(at.i, [at.lon, at.lat]);
  },
  restoreRoute() { if (this.map3d && this.map3d.getTerrain()) this.map3d.setTerrain({ source: 'dem', exaggeration: this.res && this.res.kind === 'KEYLESS_3D' && Settings.mapLook === 'sat' ? 1.5 : 1.3 }); if (this.map3d && this.map3d.getLayer('r-casing')) { this.map3d.setPaintProperty('r', 'line-width', 3); this.map3d.setPaintProperty('r-casing', 'line-width', 5); } this.setRoute(null); this.showMarkerLayers(true); this._lastView = null; this.camBearing = this.camCenter = null; this.paint(); },

  showMarkerLayers(on) { const m = this.map3d; for (const id of ['cur-halo', 'cur-dot']) if (m && m.getLayer(id)) m.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none'); },

  /** 영상용 드론 카메라: 앞뒤 구간을 평균해 흔들림 없이 따라가면서, Core.droneShot의 연출대로 각도·높이를 바꾼다. sec는 영상 시각 */
  flyView(p, sec) {
    const pts = this.trip.points, cum = this.cum(), around = [-0.03, -0.015, 0, 0.015, 0.03].map(d => Core.pathAt(pts, cum, p + d));
    const avg = k => around.reduce((s, q) => s + q[k], 0) / around.length;
    
    const fit = Math.log2(($('#mapwrap').clientWidth || 900) / (VW > VH ? 900 : 506)); // 창 크기와 상관없이 같은 범위가 보이게
    const shot = Core.droneShot(p);
    const far = Math.max(0, Math.log2(pts.reduce((s, q) => Math.max(s, Core.totalDistanceM([pts[0], q])), 0) / 1500)); // 큰 산·긴 코스는 더 높이서
    return this.unblockView(this.widen({ center: [avg('lon'), avg('lat')], zoom: this.camZoom + 0.15 + fit + Core.VIDEO_HEIGHTS[Settings.video.height] + shot.dz - Math.min(1.2, far * 0.5), pitch: shot.pitch - Math.min(8, far * 4), bearing: Core.baseBearing(pts) + shot.yaw + 45 * (p - 0.5) }, p), p, 3);
  },

  /** 전체 경로가 보이는 시점을 창 크기별로 한 번만 계산해 둔다(프레임마다 계산하지 않게) */
  overviewCached() {
    const w = $('#mapwrap'), key = this.trip.id + '|' + (w ? w.clientWidth + 'x' + w.clientHeight : '');
    if (!this._ov || this._ov.key !== key) this._ov = { key, v: this.overviewView() };
    return this._ov.v;
  },
  /** 자동 연출에서 Core.wideMix만큼 가까이 보기 → 전체 경로 보기로 섞는다. 멀어질 때는 최소 0.8단계는 물러난다 */
  widen(view, p) {
    const w0 = Core.wideMix(p), w = w0 * wideShare(); if (w0 <= 0 || !this.map3d) return view;
    try {
      const o = this.overviewCached(), mix = (a, b) => a + (b - a) * w, z = Math.min(o.zoom, view.zoom - 0.8); // 전체 경로 시점까지 가는 길의 WIDE_SHARE만큼만 물러난다
      return { ...view, center: [mix(view.center[0], o.center[0]), mix(view.center[1], o.center[1])], zoom: mix(view.zoom, z), pitch: view.pitch + (widePitch() - view.pitch) * w0 };
    } catch { return view; }
  },

  /** 전체 경로가 보이는 시점 */
  overviewView() {
    const c = this.trip.points.map(p => [p.lon, p.lat]), lon = c.map(x => x[0]), lat = c.map(x => x[1]);
    const cam = this.map3d.cameraForBounds([[Math.min(...lon), Math.min(...lat)], [Math.max(...lon), Math.max(...lat)]], { padding: 90 });
    return { center: [(Math.min(...lon) + Math.max(...lon)) / 2, (Math.min(...lat) + Math.max(...lat)) / 2], zoom: Math.min(this.zoomRange().max, cam ? cam.zoom : 13) - 0.4, pitch: 45, bearing: 0 };
  },

  /** 3D 영상 한 장: 시작 카드 / 이동(위쪽 고도 그래프·기록·사진 핀) / 사진 / 전체 경로 */
  drawFrame3d(ctx, fr, images, photos) {
    const t = this.trip, pts = t.points, m = this.map3d, cum = this.cum(), cur = Core.pathAt(pts, cum, fr.p), i = cur.i, sec = fr.sec || 0;
    const overview = fr.phase === 'intro' || fr.phase === 'outro';
    this.progress = fr.p; this.setRoute(overview ? null : i, [cur.lon, cur.lat]);
    let view = this.flyView(fr.p, sec);
    if (overview) { // 전체 보기(천천히 회전)와 따라가기 시점 사이를 부드럽게 잇는다
      const o = this.overviewView(), k0 = fr.phase === 'intro' ? Math.max(0, (fr.u - 0.4) / 0.6) : Math.max(0, 1 - fr.u / 0.3), k = k0 * k0 * (3 - 2 * k0);
      const turn = fr.phase === 'intro' ? -24 * (1 - fr.u) : 24 * fr.u, mix = (x, y) => x + (y - x) * k;
      view = { center: [mix(o.center[0], view.center[0]), mix(o.center[1], view.center[1])], zoom: mix(o.zoom, view.zoom), pitch: mix(o.pitch, view.pitch), bearing: Core.lerpAngle(o.bearing + turn, view.bearing, k) };
    }
    this.camView = view; this.camBearing = view.bearing; this.camCenter = view.center;
    // 지형 높이는 조금씩 따라가게 해 화면이 위아래로 튀지 않게 한다
    const el = m.queryTerrainElevation(view.center);
    if (typeof el === 'number') this.flyEl = this.flyEl == null ? el : this.flyEl + (el - this.flyEl) * 0.08;
    m.jumpTo(this.flyEl == null ? view : { ...view, elevation: this.flyEl });
    m.triggerRepaint();

    const W = VW, H = VH, port = H > W, src = m.getCanvas(), s = Math.max(W / src.width, H / src.height), sw = W / s, sh = H / s, ox = (src.width - sw) / 2, oy = (src.height - sh) / 2;
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); ctx.filter = this.res.kind === 'KEYLESS_3D' ? VIDEO_TONE : 'none'; ctx.drawImage(src, ox, oy, sw, sh, 0, 0, W, H); ctx.filter = 'none';
    const text = (str, x, y, size, bold, color) => { ctx.fillStyle = color || '#fff'; ctx.font = `${bold ? 'bold ' : ''}${size}px "Malgun Gothic",sans-serif`; ctx.shadowColor = 'rgba(0,0,0,.7)'; ctx.shadowBlur = color ? 0 : 6; ctx.fillText(str, x, y); ctx.shadowBlur = 0; };
    const dist = k => (this.realCum()[k] / 1000).toFixed(2) + ' km';
    const clock = ms => { const n = Math.round(ms / 60000); return n >= 60 ? `${Math.floor(n / 60)}시간 ${n % 60}분` : `${n}분`; };

    // 시작·끝 카드: 배경 없이 노란 글자로 왼쪽 아래에(이름 / 날짜·유형 / 거리·시간·누적 상승·사진)
    const card = () => {
      const Y = '#ffd200', d = new Date(pts[0].t);
      text(t.name.slice(0, port ? 16 : 30), 44, H - 132, port ? 42 : 48, true, Y);
      text(`${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}. · ${tripTypeLabel(t)}`, 44, H - 92, port ? 22 : 24, false, Y);
      text(`${dist(pts.length - 1)}  ·  ${clock(t.durationMin * 60000)}  ·  누적 상승 ${Math.round(t.gain ?? Core.ascentM(pts))} m  ·  사진 ${t.photos.length}장`, 44, H - 50, port ? 24 : 28, true, Y);
    };
    if (fr.phase === 'intro') {
      // 작은 경로 지도
      const lon = pts.map(p => p.lon), lat = pts.map(p => p.lat), kx = Math.cos(lat[0] * Math.PI / 180);
      const w0 = Math.min(...lon), s0 = Math.min(...lat), span = Math.max((Math.max(...lon) - w0) * kx, Math.max(...lat) - s0) || 1;
      const PX = p => 44 + 78 + ((p.lon - w0) * kx - (Math.max(...lon) - w0) * kx / 2) / span * 124, PY = p => 36 + 78 - (p.lat - s0 - (Math.max(...lat) - s0) / 2) / span * 124;
      ctx.fillStyle = 'rgba(255,255,255,.88)'; ctx.beginPath(); ctx.roundRect(44, 36, 156, 156, 14); ctx.fill();
      ctx.strokeStyle = '#e6a800'; ctx.lineWidth = 4; ctx.lineJoin = 'round'; ctx.beginPath(); pts.forEach((p, k) => k ? ctx.lineTo(PX(p), PY(p)) : ctx.moveTo(PX(p), PY(p))); ctx.stroke();
      card(); // 끝 카드와 같은 내용을 왼쪽 아래에 노란 글자로
    } else {
      // 위쪽 고도 그래프: 재생 화면과 같이 남은 곳은 반투명 흰색, 지나온 곳은 구간 속도 색(Core.speedColors)
      const es = pts.map(p => p.ele ?? 0), min = Math.min(...es), max = Math.max(...es, min + 1), X = k => 36 + cum[k] / (cum[cum.length - 1] || 1) * 420, Y = e => 88 - (e - min) / (max - min) * 56;
      const area = (a, b, color) => { if (b <= a) return; ctx.fillStyle = color; ctx.beginPath(); ctx.moveTo(X(a), 90); for (let k = a; k <= b; k++) ctx.lineTo(X(k), Y(es[k])); ctx.lineTo(X(b), 90); ctx.fill(); };
      area(0, es.length - 1, 'rgba(255,255,255,.35)');
      const cols = this.speedCols();
      if (cols.length) { ctx.globalAlpha = 0.95; for (const r of Core.colorRuns(cols)) { if (r.a >= i) break; area(r.a, Math.min(r.b, i), r.c); } ctx.globalAlpha = 1; }
      else area(0, i, 'rgba(255,255,255,.95)');
      ctx.fillStyle = '#ffd200'; ctx.fillRect(36 + fr.p * 420 - 2, 30, 4, 60);
      text('거리', 36, 116, 18); const rc = this.realCum(); text((rc[Math.min(rc.length - 1, i)] / 1000).toFixed(2) + ' km', 36, 150, 30, true); text('시간', 200, 116, 18); text(clock(this.movedMin(cur.t) * 60000), 200, 150, 30, true); text('고도', 364, 116, 18); text(Math.round(cur.ele ?? 0) + ' m', 364, 150, 30, true);
      // 사진 핀 (지나간 곳은 노란색)
      const ratio = src.width / m.getCanvas().clientWidth;
      (photos || []).forEach((p, n) => {
        const at = pts[Math.round(this.videoFracs[n] * (pts.length - 1))], q = m.project([at.lon, at.lat]);
        const x = (q.x * ratio - ox) * s, y = (q.y * ratio - oy) * s; if (x < 0 || x > W || y < 0 || y > H - 30) return;
        const color = this.videoFracs[n] <= fr.p ? '#ffd200' : '#e9ecef';
        ctx.fillStyle = color; ctx.fillRect(x - 2, y - 34, 4, 34); ctx.beginPath(); ctx.arc(x, y - 52, 22, 0, 7); ctx.fill();
        ctx.save(); ctx.beginPath(); ctx.arc(x, y - 52, 18, 0, 7); ctx.clip(); const img = images.get(p), k = Math.max(36 / img.width, 36 / img.height); ctx.drawImage(img, x - img.width * k / 2, y - 52 - img.height * k / 2, img.width * k, img.height * k); ctx.restore();
      });
      if (!overview) { const q = m.project([cur.lon, cur.lat]), x = (q.x * ratio - ox) * s, y = (q.y * ratio - oy) * s; if (fr.phase === 'travel') this._vph = sec; drawMover(ctx, this.moveType, x, y, 52, this._vph || 0, this.relTo(view.bearing, this.heading(fr.p, false)), view.pitch < 25); }
    }
    if (fr.phase === 'photo') { // 찍은 위치의 핀에서 떠올라 화면 가득 커지고, 다시 그 자리로 돌아간다
      const img = images.get(photos[fr.photo]), fit = Math.min((W - 48) / img.width, (H - 72) / img.height), PW = img.width * fit, PH = img.height * fit;
      const at = pts[Math.round(this.videoFracsIndex[fr.photo])], q = m.project([at.lon, at.lat]), ratio = src.width / m.getCanvas().clientWidth;
      let px = (q.x * ratio - ox) * s, py = (q.y * ratio - oy) * s - 52; if (px < 0 || px > W || py < 0 || py > H - 30) { px = W / 2; py = H - 80; }
      const grow = Math.min(1, fr.u / 0.35), back = Math.min(1, (1 - fr.u) / 0.2), v = Math.min(grow, back);
      const k = v >= 1 ? 1 : (grow < back ? 1 + 2.2 * (v - 1) ** 3 + 1.2 * (v - 1) ** 2 : v * v * (3 - 2 * v)); // 커질 때는 살짝 튀어오른다
      const mix = (a, b) => a + (b - a) * k, style = Core.pickPhotoStyle(Settings.video.photoStyle, fr.photo), ease = v * v * (3 - 2 * v);
      let w = Math.max(36, mix(36, PW)), h = Math.max(36, mix(36, PH)), cx = mix(px, W / 2), cy = mix(py, H / 2 - 12) - Math.sin(Math.PI * Math.min(1, v)) * 40, r = Math.max(8, 18 * (1 - k));
      let rot = 0, alpha = 1;
      if (style !== 'pop') {
        w = PW; h = PH; cy = H / 2 - 12; r = 8; cx = W / 2;
        if (style === 'slide') cx = W / 2 + (1 - ease) * (W + 60);
        else if (style === 'fade') alpha = ease;
        else if (style === 'zoom') { const z = 0.5 + 0.5 * ease; w = PW * z; h = PH * z; alpha = ease; }
        else if (style === 'drop') cy = H / 2 - 12 - (1 - ease) * (H + 40);
        else if (style === 'rise') cy = H / 2 - 12 + (1 - ease) * (H + 40);
        else if (style === 'spin') { const z = 0.2 + 0.8 * ease; w = PW * z; h = PH * z; rot = -(1 - ease) * Math.PI * 1.5; alpha = Math.min(1, ease * 1.6); }
        else if (style === 'flip') w = Math.max(2, PW * ease);
      }
      ctx.fillStyle = `rgba(0,0,0,${0.72 * Math.min(1, v)})`; ctx.fillRect(0, 0, W, H);
      ctx.globalAlpha = alpha; ctx.save(); if (rot) { ctx.translate(cx, cy); ctx.rotate(rot); ctx.translate(-cx, -cy); }
      ctx.save(); ctx.shadowColor = 'rgba(0,0,0,.6)'; ctx.shadowBlur = 30; ctx.shadowOffsetY = 10; ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.roundRect(cx - w / 2 - 6, cy - h / 2 - 6, w + 12, h + 12, r + 6); ctx.fill(); ctx.restore();
      ctx.save(); ctx.beginPath(); ctx.roundRect(cx - w / 2, cy - h / 2, w, h, r); ctx.clip(); const c = Math.max(w / img.width, h / img.height); ctx.drawImage(img, cx - img.width * c / 2, cy - img.height * c / 2, img.width * c, img.height * c); ctx.restore();
      ctx.restore(); ctx.globalAlpha = 1;
    }
    if (fr.phase !== 'photo') { ctx.textAlign = 'right'; text('MyFootPrint', W - 28, 57, 23, true); ctx.textAlign = 'left'; } // 노란 사각 배경 없이 글자만
    if (fr.phase === 'outro' && fr.u > 0.66) { // 전체 경로를 2.5초쯤 보여 준 뒤 끝 카드
      card();
    }
    // 지도 출처 띠는 사용자 요청으로 영상에서 뺐다(출처는 재생 설정 패널에 표시)
  },
  cancelRecord() { const r = this.rec; if (r) r.cancelled = true; if (r && r.recorder) { try { r.recorder.stop(); } catch { } } this.rec = null; this.recording = false; if ($('#recBox')) this.renderRecBox(this.res); },
};

// ---------- 설정 화면 선택칸 ----------
/**
 * 모든 화면의 select를 아이폰 모양으로 바꾼다. 항목이 2~3개면 붙은 선택 버튼, 그보다 많으면 값 + ⌄ 단추(누르면 아래에서 올라오는 고르기 창).
 * 원래 select는 숨겨 두고 값과 change 이벤트를 그대로 쓰므로, 저장하는 코드는 바꾸지 않는다.
 * "지명만 (건물·가게·길 이름 숨김)"처럼 괄호가 붙은 이름은 선택 버튼에서 괄호 부분을 작은 글자로 아래에 둔다.
 */
function enhanceSelect(s) {
  if (s.dataset.pick || (s.options.length < 2 && s.id !== 'tripY')) return; // 년도 선택은 항목이 1개여도 같은 모양으로
  s.dataset.pick = '1';
  const opts = [...s.options].map(o => ({ v: o.value, t: o.textContent }));
  const split = t => { const m = /^(.*?)\s*\((.+)\)$/.exec(t); return m ? [m[1], m[2]] : [t, '']; };
  let ui, sync;
  const pick = v => { if (s.value !== v) { s.value = v; s.dispatchEvent(new Event('change', { bubbles: true })); } sync(); };
  if (opts.length <= 3 && !s.closest('.sRow') && s.id !== 'tripY') {
    ui = document.createElement('div'); ui.className = 'segPick'; ui.setAttribute('role', 'radiogroup');
    opts.forEach(o => { const [a, b] = split(o.t), bt = document.createElement('button'); bt.type = 'button'; bt.dataset.v = o.v; bt.setAttribute('role', 'radio'); bt.title = o.t;
      bt.innerHTML = `<span>${esc(a)}</span>${b ? `<small>${esc(b)}</small>` : ''}`; bt.onclick = () => pick(o.v); ui.appendChild(bt); });
    sync = () => ui.querySelectorAll('[data-v]').forEach(b => { const on = b.dataset.v === s.value; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
  } else {
    ui = document.createElement('div'); ui.className = 'ddPick';
    const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'ddBtn'; btn.setAttribute('aria-haspopup', 'dialog');
    const title = () => s.getAttribute('aria-label') || s.title || (s.previousElementSibling && s.previousElementSibling.tagName === 'LABEL' ? s.previousElementSibling.textContent.trim() : '') || '선택';
    const icoOf = v => opts.every(o => PHOTO_ICO[o.v]) ? PHOTO_ICO[v] : ''; // 사진 나타나기 선택칸은 효과 아이콘을 글자 옆에 보여 준다
    btn.onclick = () => sheetPop(title(), opts.map(o => [o.t, () => { pick(o.v); btn.focus(); }, o.v === s.value ? 'on' : '', icoOf(o.v)]));
    ui.append(btn);
    sync = () => { const o = opts.find(x => x.v === s.value) || opts[0]; btn.innerHTML = `<span>${icoOf(o.v) ? `<b class="optIc">${icoOf(o.v)}</b>` : ''}${esc(s.closest('.sRow') ? split(o.t)[0] : o.t)}</span><i aria-hidden="true"></i>`; if (s.getAttribute('aria-label')) btn.setAttribute('aria-label', s.getAttribute('aria-label') + ' ' + o.t); };
  }
  s.hidden = true; s.after(ui); s.addEventListener('change', sync); s._pickSync = sync; sync();
}
// 화면을 다시 그려 새 select가 생기면 바로 바꾼다
new MutationObserver(ms => { for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1) (n.tagName === 'SELECT' ? [n] : n.querySelectorAll('select')).forEach(enhanceSelect); })
  .observe(document.documentElement, { childList: true, subtree: true });
document.querySelectorAll('select').forEach(enhanceSelect);

// ---------- 영상 옵션 화면 ----------
function videoOptionsHtml() {
  const o = Settings.video, sel = (key, label, items) => `<label style="margin:0">${label}<br><select data-vopt="${key}">${items.map(([v, t]) => `<option value="${v}"${String(o[key]) === String(v) ? ' selected' : ''}>${t}</option>`).join('')}</select></label>`;
  return `<div class="row" style="margin-top:10px;gap:14px">
    ${sel('orient', '영상 방향', [['land', '가로 (16:9)'], ['port', '세로 (9:16)']])}
    ${sel('speed', '이동 속도', [['slow', '느리게'], ['normal', '보통'], ['fast', '빠르게']])}
    ${sel('photoSec', '사진 보는 시간', PHOTO_SEC_OPTS)}
    ${sel('photoStyle', '사진 나타나기', PHOTO_STYLE_OPTS)}
    ${sel('height', '드론 높이', [['low', '낮게'], ['normal', '보통'], ['high', '높게']])}
    ${sel('length', '영상 길이', [['auto', '자동 (속도에 맞춤)'], [15, '15초 (쇼츠)'], [30, '30초'], [60, '60초']])}
  </div>
  <div class="row" style="margin-top:10px"><label class="btn">음악 고르기<input type="file" id="vMusic" accept="audio/*" hidden></label><span class="hint grow" id="vMusicName">음악 없음</span><button id="vMusicDel" hidden>음악 빼기</button></div><div id="vMusicRange"></div>
  <p class="hint">음악은 3D 영상에 들어갑니다. 2.5D 녹화에는 사진·드론 옵션이 적용되지 않습니다.</p>`;
}
/** 재생 화면의 설정(⚙)과 아래 "공유 · 영상 만들기"의 같은 항목(영상 방향·사진 나타나기·사진 보는 시간·음악)이 한쪽을 바꾸면 다른 쪽도 같은 값으로 보이게 한다 */
function syncVideoUi() {
  const o = Settings.video, set = (el, v) => { if (el) { el.value = String(v); if (el._pickSync) el._pickSync(); } }; // 선택 버튼·풀다운 표시도 같이
  set($('#oOrient'), o.orient); set($('#oStyle'), o.photoStyle); set($('#oPhotoSec'), o.photoSec);
  document.querySelectorAll('[data-vopt]').forEach(s => set(s, o[s.dataset.vopt]));
  Settings.audio().then(a => {
    for (const [n, d] of [['#pMusicName', '#pMusicDel'], ['#vMusicName', '#vMusicDel']]) { const nm = $(n), dl = $(d); if (nm) nm.textContent = a ? a.name : '음악 없음'; if (dl) dl.hidden = !a; }
    fillMusicRange($('#pMusicRange')); fillMusicRange($('#vMusicRange'));
  });
}
function bindVideoOptions(replay) {
  document.querySelectorAll('[data-vopt]').forEach(s => s.onchange = () => { Settings.video = Core.videoOptions({ ...Settings.video, [s.dataset.vopt]: s.value }); syncVideoUi(); });
  const show = async () => { const a = await Settings.audio(), name = $('#vMusicName'); if (!name) return; name.textContent = a ? a.name : '음악 없음'; $('#vMusicDel').hidden = !a; fillMusicRange($('#vMusicRange')); };
  const pick = $('#vMusic'), del = $('#vMusicDel'); if (!pick) return;
  pick.onchange = async () => { if (!pick.files[0]) return; await Settings.saveAudio(pick.files[0]); await replay.setupAudio(); syncVideoUi(); };
  del.onclick = async () => { await Settings.clearAudio(); await replay.setupAudio(); syncVideoUi(); };
  show();
}

/**
 * 음악 구간 고르기: 시작·끝 막대 두 개와 [구간 들어보기]. 곡을 고른 뒤에만 보인다.
 * 고른 구간은 음악 파일과 함께 저장되어 재생·영상에 같이 쓰인다.
 */
function fillMusicRange(box) {
  if (!box) return; const R = Replay, el = R.audioEl;
  if (!el || R.audioStatus !== 'LOCAL_READY' || !isFinite(el.duration) || el.duration < 2) { box.innerHTML = ''; return; }
  const d = Math.floor(el.duration), r = R.musicRange(), mm = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  box.innerHTML = `<label style="margin-top:8px">음악 구간 <span class="hint" data-mr="txt"></span></label>
    <div class="row" style="gap:6px;align-items:center"><span class="hint" style="width:28px">시작</span><input type="range" data-mr="s" min="0" max="${d - 1}" step="1" value="${Math.floor(r.start)}" class="grow"></div>
    <div class="row" style="gap:6px;align-items:center"><span class="hint" style="width:28px">끝</span><input type="range" data-mr="e" min="1" max="${d}" step="1" value="${Math.min(d, Math.ceil(r.end))}" class="grow"></div>
    <div class="row" style="gap:8px;margin-top:4px"><button data-mr="play" style="padding:4px 12px;font-size:12px">▶ 구간 들어보기</button><button data-mr="all" style="padding:4px 12px;font-size:12px">곡 전체</button></div>`;
  const s = box.querySelector('[data-mr="s"]'), e = box.querySelector('[data-mr="e"]'), txt = box.querySelector('[data-mr="txt"]'), pb = box.querySelector('[data-mr="play"]');
  const label = () => { txt.textContent = `${mm(+s.value)} ~ ${mm(+e.value)} (${+e.value - +s.value}초)`; };
  let saveT = null; const save = () => { R.audioRange = { start: +s.value, end: +e.value >= d ? 0 : +e.value }; clearTimeout(saveT); saveT = setTimeout(() => Settings.setAudioRange(R.audioRange.start, R.audioRange.end), 300); };
  s.oninput = () => { if (+s.value > +e.value - 1) e.value = +s.value + 1; label(); save(); };
  e.oninput = () => { if (+e.value < +s.value + 1) s.value = +e.value - 1; label(); save(); };
  let stopT = null; const stopPrev = () => { clearTimeout(stopT); if (!R.playing) el.pause(); pb.textContent = '▶ 구간 들어보기'; };
  pb.onclick = () => {
    if (!el.paused && pb.textContent.startsWith('■')) return stopPrev();
    el.currentTime = +s.value; el.play().catch(() => { }); pb.textContent = '■ 멈춤';
    clearTimeout(stopT); stopT = setTimeout(stopPrev, Math.min(15, +e.value - +s.value) * 1000); // 앞부분 최대 15초만 들려준다
  };
  box.querySelector('[data-mr="all"]').onclick = () => { s.value = 0; e.value = d; label(); save(); };
  label();
}

/** 음악의 고른 구간(start~end초, end 0이면 곡 끝)을 영상 길이만큼 반복해 만들고 처음 0.5초는 키우고 끝 2초는 줄인다. 인코더(AAC, 없으면 Opus)도 함께 고른다. */
async function renderMusic(blob, seconds, start = 0, end = 0) {
  if (!window.AudioEncoder) return null;
  let config = null, muxCodec = null;
  for (const [codec, name] of [['mp4a.40.2', 'aac'], ['opus', 'opus']]) {
    const c = { codec, sampleRate: 48000, numberOfChannels: 2, bitrate: 128000 };
    if ((await AudioEncoder.isConfigSupported(c)).supported) { config = c; muxCodec = name; break; }
  }
  if (!config) return null;
  const ac = new OfflineAudioContext(2, Math.ceil(48000 * seconds), 48000);
  const source = ac.createBufferSource(), gain = ac.createGain();
  source.buffer = await ac.decodeAudioData(await blob.arrayBuffer()); source.loop = true;
  const d = source.buffer.duration, s = Math.max(0, Math.min(start, d - 1)), e = end > s + 1 && end <= d ? end : d;
  source.loopStart = s; source.loopEnd = e;
  if (s > 0) { gain.gain.setValueAtTime(0, 0); gain.gain.linearRampToValueAtTime(1, 0.5); } // 곡 중간부터 시작하면 갑자기 튀지 않게
  gain.gain.setValueAtTime(1, Math.max(0.5, seconds - 2)); gain.gain.linearRampToValueAtTime(0, seconds);
  source.connect(gain); gain.connect(ac.destination); source.start(0, s);
  return { config, muxCodec, buffer: await ac.startRendering() };
}
async function encodeMusic({ config, buffer }, muxer) {
  let error = null;
  const encoder = new AudioEncoder({ output: (chunk, meta) => muxer.addAudioChunk(chunk, meta), error: e => { error = e; } });
  encoder.configure(config);
  const left = buffer.getChannelData(0), right = buffer.getChannelData(1), step = 4800;
  for (let at = 0; at < buffer.length; at += step) {
    const n = Math.min(step, buffer.length - at), data = new Float32Array(n * 2);
    data.set(left.subarray(at, at + n), 0); data.set(right.subarray(at, at + n), n);
    const frame = new AudioData({ format: 'f32-planar', sampleRate: buffer.sampleRate, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round(at / buffer.sampleRate * 1e6), data });
    encoder.encode(frame); frame.close();
  }
  await encoder.flush(); encoder.close();
  if (error) throw error;
}

/** 영상·화면에 새기는 지도 출처(라이선스 조건) */
function mapCredit() {
  // 내 키(Mapbox): Mapbox가 지도에 띄우는 출처 문구를 그대로 쓴다(없으면 기본 문구).
  if (Replay.res && Replay.res.kind === 'BYOK_3D') {
    const el = Replay.map3d && Replay.map3d.getContainer().querySelector('.mapboxgl-ctrl-attrib-inner');
    const s = el && el.textContent.replace(/Improve this map/gi, '').replace(/\s+/g, ' ').trim();
    return s || '© Mapbox © OpenStreetMap';
  }
  return Settings.mapLook === 'sat'
    ? (Settings.season ? '색감 보정 · ' : '') + 'Sentinel-2 cloudless 2024 (cloudless.eox.at) by EOX IT Services GmbH, contains modified Copernicus Sentinel data 2024, CC BY-NC-SA 4.0 · Terrain: Mapzen/AWS Terrain Tiles'
    : '© OpenStreetMap contributors · OpenMapTiles · OpenFreeMap · Terrain: Mapzen/AWS Terrain Tiles';
}
/** 3D 영상과 위성 3D 화면에 같이 쓰는 밝기·채도 보정 */
const VIDEO_TONE = 'brightness(1.22) saturate(1.12)';
const SAT_PATH = 'tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/';
const satTiles = () => [(Settings.season ? `season-${Settings.season}://` : 'https://') + SAT_PATH + '{z}/{y}/{x}.jpg'];

/** 계절이 선택되면 위성 타일을 받아 숲 픽셀을 다시 칠해 지도에 넘긴다(브라우저 안에서 처리). */
function registerSeasonProtocols() {
  if (registerSeasonProtocols.done) return; registerSeasonProtocols.done = true;
  for (const [key] of Core.SEASONS) {
    if (!key) continue;
    maplibregl.addProtocol('season-' + key, async (params, abort) => {
      const url = params.url.replace(/^season-[a-z]+:\/\//, 'https://');
      const res = await fetch(url, { signal: abort.signal }); if (!res.ok) throw new Error('tile ' + res.status);
      const bmp = await createImageBitmap(await res.blob());
      const cv = new OffscreenCanvas(bmp.width, bmp.height), g = cv.getContext('2d', { willReadFrequently: true });
      g.drawImage(bmp, 0, 0); bmp.close();
      const img = g.getImageData(0, 0, cv.width, cv.height), d = img.data;
      const seed = url.split('/').slice(-3).join('').split('').reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) | 0, 7);
      const noise = (x, y) => { let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + seed) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
      for (let y = 0, i = 0; y < cv.height; y++) for (let x = 0; x < cv.width; x++, i += 4) {
        const c = Core.recolorPixel(key, d[i], d[i + 1], d[i + 2], noise(x >> 2, y >> 2) * 0.8 + noise(x, y) * 0.2);
        d[i] = c[0]; d[i + 1] = c[1]; d[i + 2] = c[2];
      }
      g.putImageData(img, 0, 0);
      return { data: await createImageBitmap(cv) };
    });
  }
}

/** 선택한 계절을 지도에 적용한다(지도를 다시 만들지 않는다). 선택이 없으면 원본 위성영상 */
function applySeason(map) {
  if (!map || !map.getSource('sat')) return;
  const s = Core.seasonLook(Settings.season), set = (l, k, v) => map.setPaintProperty(l, k, v);
  map.getSource('sat').setTiles(satTiles());
  set('bg', 'background-color', s.bg);
  set('hillshade', 'hillshade-shadow-color', s.shadow); set('hillshade', 'hillshade-highlight-color', s.highlight);
  map.setSky({ 'sky-color': s.sky, 'horizon-color': s.horizon, 'fog-color': s.fog, 'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.7, 'fog-ground-blend': 0.85 });
  map.triggerRepaint();
}const demSource = () => ({ type: 'raster-dem', tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'], encoding: 'terrarium', tileSize: 256, maxzoom: 15, attribution: '지형: Mapzen/AWS Terrain Tiles' });
/** 구글어스 느낌의 입체 위성 지도: 위성영상 + 음영기복 + 하늘 */
/**
 * 지도 글자 보이기: 지도 스타일의 글자 층(symbol)을 이름으로 나눠 켜고 끈다.
 * 지명 = 동네·도시·나라·산·물 이름. 그 밖(건물·가게(POI)·길·번지·교통 등)은 '지명만'에서 숨긴다.
 * Mapbox satellite-streets와 OpenFreeMap liberty 층 이름 기준. 우리 층(경로·현재 위치)은 글자 층이 아니라 영향 없다.
 */
const PLACE_LAYER = /(settlement|place|^label_|country|state|continent|natural|water|mountain|peak)/i;
const NOT_PLACE_LAYER = /((^|[_-])poi([_-]|$)|building|house|road|highway|transit|airport|path|shield|block|golf|ferry|oneway|aerialway)/i;
function applyLabels(map) {
  if (!map || !map.getStyle) return; const mode = Settings.mapLabels, st = map.getStyle(); if (!st || !st.layers) return;
  for (const l of st.layers) {
    if (l.type !== 'symbol') continue;
    const show = mode === 'all' || (mode === 'place' && PLACE_LAYER.test(l.id) && !NOT_PLACE_LAYER.test(l.id));
    try { map.setLayoutProperty(l.id, 'visibility', show ? 'visible' : 'none'); } catch { }
  }
}

function satelliteStyle() {
  return {
    version: 8,
    transition: { duration: 0, delay: 0 }, // 계절 색감을 고르면 바로 반영되게
    sources: {
      sat: { type: 'raster', tiles: satTiles(), tileSize: 256, maxzoom: 14,
        attribution: '<a href="https://cloudless.eox.at" target="_blank">Sentinel-2 cloudless 2024</a> by EOX (Contains modified Copernicus Sentinel data 2024, CC BY-NC-SA 4.0)' },
      dem: demSource(), hill: demSource(),
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': '#2f3b2f' } },
      { id: 'sat', type: 'raster', source: 'sat', paint: { 'raster-saturation': 0.15, 'raster-contrast': 0.12 } },
      { id: 'hillshade', type: 'hillshade', source: 'hill', paint: { 'hillshade-exaggeration': 0.45, 'hillshade-shadow-color': '#10200f' } },
    ],
    sky: { 'sky-color': '#7ab8f5', 'horizon-color': '#dcefff', 'fog-color': '#cfe3f2', 'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.7, 'fog-ground-blend': 0.85 },
  };
}

/**
 * 현재 위치 표시. HTML 마커는 지형·기울기가 큰 드론뷰에서 위치가 어긋나고 지형에 가려지므로(투명 처리),
 * 지형 위에 그려지는 지도 레이어(원)로 대체한다. 'load' 이후(경로 레이어 다음)에 설치되어 경로 위에 그려진다.
 */
function curMarker(map, first) {
  let pos = first, installed = false;
  const data = () => ({ type: 'Feature', geometry: { type: 'Point', coordinates: pos } });
  const api = {
    install() {
      if (installed || map.getSource('cur')) return; installed = true;
      map.addSource('cur', { type: 'geojson', data: data() });
      map.addLayer({ id: 'cur-halo', type: 'circle', source: 'cur', paint: { 'circle-radius': 13, 'circle-color': '#ffffff', 'circle-opacity': 0, 'circle-pitch-alignment': 'viewport' } });
      map.addLayer({ id: 'cur-dot', type: 'circle', source: 'cur', paint: { 'circle-radius': 9, 'circle-color': '#e8590c', 'circle-opacity': 0, 'circle-pitch-alignment': 'viewport' } });
    },
    setLngLat(p) { pos = p; const s = installed && map.getSource('cur'); if (s) s.setData(data()); return api; },
  };
  map.on('load', () => api.install());
  return api;
}

const libPromises = {};
function loadLib(globalName, js, css) {
  if (window[globalName]) return Promise.resolve();
  return libPromises[globalName] ||= new Promise((res, rej) => {
    if (css) { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = css; document.head.appendChild(l); }
    const s = document.createElement('script'); s.src = js; s.onload = res; s.onerror = () => { delete libPromises[globalName]; rej(new Error('load')); }; document.head.appendChild(s);
  });
}
let mapboxPromise;
function loadMapbox() {
  if (window.mapboxgl) return Promise.resolve();
  return mapboxPromise ||= new Promise((res, rej) => {
    const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = 'https://api.mapbox.com/mapbox-gl-js/v3.4.0/mapbox-gl.css'; document.head.appendChild(css);
    const s = document.createElement('script'); s.src = 'https://api.mapbox.com/mapbox-gl-js/v3.4.0/mapbox-gl.js'; s.onload = res; s.onerror = () => { mapboxPromise = null; rej(new Error('load')); }; document.head.appendChild(s);
  });
}

// ---------- 설정 ----------
/** 전체 설정 화면의 '재생 기본 설정' 카드(재생 화면 설정과 같은 항목) */
function rdCardHtml() {
  const d = rdGet();
  const sel = (id, icon, label, items, cur, help) => `<div class="sRow">${ic(icon)}<span>${label}</span>${help ? helpBtn(help) : ''}<select data-rd="${id}" aria-label="${label}">${items.map(([v, l]) => `<option value="${v}" ${String(cur) === String(v) ? 'selected' : ''}>${l}</option>`).join('')}</select>${CHEV}</div>`;
  const rng = (id, label, ends, min, max, step, cur, unit) => `<label class="sRow rg"><span class="t"><span>${label}</span><b data-rdv="${id}">${unit === '%' ? Math.round(cur * 100) + '%' : unit === '°' ? Math.round(cur) + '°' : cur}</b></span><input type="range" data-rd="${id}" min="${min}" max="${max}" step="${step}" value="${unit === '%' ? Math.round(cur * 100) : cur}" data-unit="${unit || ''}"><span class="t"><small>${ends[0]}</small><small>${ends[1]}</small></span></label>`;
  return `<div class="gh">재생 기본 설정${helpBtn('rd')}</div><div class="gr">
    ${sel('speed', 'play', '재생 속도', [[0.25, '0.25배'], [0.5, '0.5배'], [0.75, '0.75배'], [1, '1배'], [2, '2배'], [4, '4배'], [8, '8배']], d.speed)}
    ${sel('len', 'time', '재생 시간', [['auto', '자동 (산행 시간에 맞춤)'], [10, '10초'], [20, '20초'], [30, '30초'], [60, '60초']], d.len, 'len')}</div>
    <div class="gh">드론 · 지도</div><div class="gr">
    ${sel('camMode', 'drone', '드론 위치', [['auto', '자동 연출 (다양한 각도)'], ['chase', '뒤에서 따라가기'], ['orbit', '선회 (돌면서)'], ['top', '위에서 내려보기'], ['free', '직접 조작']], d.camMode, 'camMode')}
    ${rng('zoomSat', '드론 거리(위성 지도)', ['멀리', '가까이'], 11.8, 15.2, 0.1, d.zoomSat)}
    ${rng('zoomMap', '드론 거리(일반 지도)', ['멀리', '가까이'], 13, 17.5, 0.1, d.zoomMap)}
    ${rng('wideShare', '물러났을 때 거리', ['가까이', '전체 경로'], 10, 100, 5, d.wideShare, '%')}
    ${rng('widePitch', '물러났을 때 각도', ['세워서', '내려다보기'], 0, 75, 1, d.widePitch, '°')}
    ${sel('look', 'map', '지도 모양', [['sat', '위성 입체'], ['vector', '일반 지도']], d.look)}
    ${sel('labels', 'text', '지도 글자', [['place', '지명만 (건물·가게·길 이름 숨김)'], ['all', '전부 보이기'], ['none', '끄기']], d.labels, 'labels')}
    ${sel('season', 'sun', '계절 분위기', Core.SEASONS.map(([v, l]) => [v, l]), d.season, 'season')}</div>
    <div class="gh">영상 · 사진</div><div class="gr">
    ${sel('orient', 'film', '영상 방향', [['land', '가로 (16:9)'], ['port', '세로 (9:16)']], d.orient)}
    ${sel('photoStyle', 'cam', '사진 나타나기', PHOTO_STYLE_OPTS, d.photoStyle)}
    ${sel('photoSec', 'time', '사진 보는 시간', PHOTO_SEC_OPTS, d.photoSec)}</div>`;
}
function bindRdCard(root) {
  root.querySelectorAll('[data-rd]').forEach(el => el.onchange = el.oninput = () => {
    const k = el.dataset.rd; let v = el.value;
    if (el.type === 'range') { const n = +v; v = el.dataset.unit === '%' ? n / 100 : n; const b = root.querySelector(`[data-rdv="${k}"]`); if (b) b.textContent = el.dataset.unit === '%' ? n + '%' : el.dataset.unit === '°' ? n + '°' : n; }
    else if (['speed', 'photoSec'].includes(k)) v = +v; else if (k === 'len' && v !== 'auto') v = +v;
    rdSet({ [k]: v });
  });
}
// ---------- 트립 백업: 앱과 같은 형식(zip 안 backup.json + photos/) ----------
const Backup = {
  async mine() { await License.ready; const me = License.user(); return (await DB.all('trips')).filter(t => !me || t.owner === me); },
  async save() {
    const trips = (await this.mine()).sort((a, b) => a.createdAt - b.createdAt), files = [];
    const out = trips.map(t => ({ ...t, photos: [] }));
    for (let ti = 0; ti < trips.length; ti++) {
      for (const [pi, p] of (trips[ti].photos || []).entries()) {
        if (!p.blob) continue; const file = `photos/${ti + 1}-${pi + 1}.jpg`;
        files.push({ name: file, data: new Uint8Array(await p.blob.arrayBuffer()) }); out[ti].photos.push({ t: p.t, lat: p.lat, lon: p.lon, file });
      }
    }
    files.push({ name: 'backup.json', data: new TextEncoder().encode(Core.backupEncode(out, Date.now())) });
    const d = new Date(), name = `MyFootPrint-backup-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.zip`;
    const a = document.createElement('a'); a.href = URL.createObjectURL(Core.zipStore(files)); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast(`트립 ${out.length}개, 사진 ${files.length - 1}장을 백업 파일로 저장했습니다.`, 6000);
  },
  async load(file) {
    if (file.size > 2 * 1024 * 1024 * 1024) throw new Error('백업 파일이 너무 큽니다.');
    const entries = await Core.zipRead(await file.arrayBuffer()), json = entries.find(e => e.name === 'backup.json');
    if (!json) throw new Error('백업 파일이 아닙니다.');
    const photos = new Map(entries.filter(e => Core.backupSafeName(e.name)).map(e => [e.name, e.data]));
    const trips = Core.backupDecode(new TextDecoder().decode(json.data)), me = License.user();
    const have = new Set((await this.mine()).map(t => t.name + '|' + (t.points[0] && t.points[0].t)));
    let added = 0, skipped = 0, nPh = 0;
    for (const t of trips) {
      const k = t.name + '|' + t.points[0].t; if (have.has(k)) { skipped++; continue; }
      const ph = t.photos.filter(p => photos.has(p.file)).map((p, i) => ({ name: '사진 ' + (i + 1) + '.jpg', t: p.t, lat: p.lat, lon: p.lon, blob: new Blob([photos.get(p.file)], { type: 'image/jpeg' }) })).sort((a, b) => a.t - b.t);
      const segs = t.segs || undefined;
      await DB.put('trips', { owner: me, name: t.name, createdAt: t.createdAt, points: t.points, photos: ph, segs, distanceM: Core.movingDistM(t.points, segs), gain: Core.elevationGain(t.points), durationMin: Core.movingMin(t.points, segs) });
      have.add(k); added++; nPh += ph.length;
    }
    return { trips: added, photos: nPh, skipped };
  },
};

// ---------- 폴더 자동 백업(앱의 폰 저장소 자동 백업과 같은 구조, autobackup.js) ----------
/**
 * state: off(이 브라우저는 못 씀) | none(폴더를 아직 안 고름) | ask(고른 폴더가 있으나 "계속 사용"을 눌러야 함) | on(바뀔 때마다 자동 저장) | wait
 * 브라우저는 사용자가 고른 폴더에만 쓸 수 있고, 브라우저를 다시 열면 그 폴더를 계속 써도 되는지 한 번 묻는다.
 * 그래서 같은 아이디로 로그인하면 지난번 폴더와 그 아이디의 백업 트립 수를 보여 주고 계속 사용할지 묻는다.
 */
const AutoSave = {
  state: 'wait', root: null, _t: null, busy: false, isDefault: false, needResume: false,
  /** 자동 백업(묻지 않고 기본 켜짐): 브라우저 안 저장소(OPFS)를 쓴다. 안전한 주소(https)가 아니거나 브라우저가 지원하지 않으면 못 쓴다 */
  get supported() { return !window.AndroidBridge && !!(navigator.storage && navigator.storage.getDirectory) && window.isSecureContext; },
  /** 보이는 폴더(문서 등)에 저장하려면 사용자가 폴더를 한 번 골라야 한다(브라우저 보안). 지원하는 브라우저에서만 */
  get canPick() { return typeof window.showDirectoryPicker === 'function' && window.isSecureContext; },
  /** 기본 저장소: 브라우저 안의 MyFootPrint 폴더(구조는 앱과 같음) */
  async defaultRoot() { return FolderSync.resolveRoot(await (await navigator.storage.getDirectory()).getDirectoryHandle('mfp-backup', { create: true })); },
  infoKey: e => 'bk_info:' + e,
  info(e) { try { return JSON.parse(localStorage.getItem(this.infoKey(e)) || 'null'); } catch { return null; } },
  async perm(h, ask) {
    if (!h || typeof h.queryPermission !== 'function') return !!h;
    const o = { mode: 'readwrite' };
    try { if ((await h.queryPermission(o)) === 'granted') return true; return ask ? (await h.requestPermission(o)) === 'granted' : false; } catch { return false; }
  },
  async init() {
    const me = License.user(); if (!me) return;
    if (!this.supported) { this.state = 'off'; return; }
    // 고른 폴더가 있고 쓸 수 있으면 그 폴더, 아니면 묻지 않고 기본 저장소(브라우저 안)에 자동 백업한다
    const picked = this.canPick ? (await DB.get('kv', 'backupDir')) || null : null;
    if (picked && await this.perm(picked, false)) { this.root = picked; this.isDefault = false; }
    else { this.needResume = !!picked; this.root = await this.defaultRoot(); this.isDefault = true; }
    await this.start(false);
  },
  /** 폴더를 쓸 수 있게 된 뒤: 이 기기에 없는 트립을 되살리고 자동 저장을 이어 간다 */
  async start(loud) {
    this.state = 'on'; this.closeAsk();
    await this.restoreNow(!loud);
    this.kick(0); this.paint();
  },
  async restoreNow(quietIfNone) {
    const me = License.user(), mine = await Backup.mine();
    const have = new Set(mine.filter(t => t.points && t.points.length).map(t => BkLayout.tripFolder(t.createdAt, t.points[0].t)));
    let r; try { r = await FolderSync.restore(this.root, me, have, License.kv(me)); } catch (e) { return this.fail(e); }
    for (const t of r.trips) {
      const segs = t.segs || undefined;
      await DB.put('trips', { owner: me, name: t.name, createdAt: t.createdAt, points: t.points, photos: t.photos, segs, distanceM: Core.movingDistM(t.points, segs), gain: Core.elevationGain(t.points), durationMin: Core.movingMin(t.points, segs) });
    }
    let keySaved = false;
    const keyOk = !Settings.keyDeleted(me) && !(await DB.get('kv', await Settings.keyName())); // 내 키가 없을 때만(앱 기본 키는 내 키가 아님)
    if (r.key && keyOk) { await Settings.saveKey(r.key, r.keyStatus || 'UNVERIFIED'); keySaved = true; }
    let msg = '';
    if (r.trips.length || keySaved || !quietIfNone) {
      msg = r.trips.length ? `백업에서 트립 ${r.trips.length}개, 사진 ${r.photos}장을 되살렸습니다.` : '되살릴 새 트립이 없습니다.';
      if (keySaved) msg += ' 지도 키도 되살렸습니다.';
      if (r.missing) msg += ` (읽지 못한 사진 ${r.missing}장)`;
    }
    if (r.keyFailed && keyOk) msg += ' 비밀번호가 예전과 달라 지도 키는 되살리지 못했습니다.';
    if (msg) toast(msg.trim(), 7000);
    if (r.trips.length) refreshShown();
  },
  /** 폴더 고르기: 지난번 폴더 위치에서 창을 연다 */
  async pick() {
    let h;
    try { h = await window.showDirectoryPicker({ id: 'myfootprint', mode: 'readwrite', startIn: this.root || 'documents' }); }
    catch (e) { if (e && e.name === 'AbortError') return; try { h = await window.showDirectoryPicker({ id: 'myfootprint', mode: 'readwrite' }); } catch (e2) { if (!e2 || e2.name !== 'AbortError') toast('폴더를 열지 못했습니다.'); return; } }
    if (!(await this.perm(h, true))) { toast('폴더에 저장하도록 허락해야 자동 백업을 쓸 수 있습니다.'); return; }
    try { this.root = await FolderSync.resolveRoot(h); } catch { toast('그 폴더에는 저장할 수 없습니다. 다른 폴더를 골라 주세요.'); return; }
    await DB.put('kv', this.root, 'backupDir'); FolderSync.reset(); this.isDefault = false; this.needResume = false;
    await this.start(true);
  },
  /** "계속 사용": 브라우저에 폴더 사용을 다시 허락받는다(누른 순간에만 물을 수 있다) */
  async resume() {
    const picked = (await DB.get('kv', 'backupDir')) || null;
    if (picked && await this.perm(picked, true)) { this.root = picked; this.isDefault = false; this.needResume = false; FolderSync.reset(); await this.start(false); }
    else toast('폴더 사용을 허락하지 않았습니다. 기본 저장소에 계속 자동 백업합니다.', 6000);
  },
  kick(ms = 3000) { if (this.state !== 'on') return; clearTimeout(this._t); this._t = setTimeout(() => this.syncNow(), ms); },
  async syncNow() {
    const me = License.user(); if (!me || this.state !== 'on' || !this.root) return;
    if (this.busy) return this.kick(); this.busy = true;
    try {
      const kv = License.kv(me), cfg = await Settings.config(), plain = kv && cfg.hasKey && !cfg.builtin ? await Settings.plainKey() : null; // 앱 기본 키는 백업하지 않음(기한 뒤에 되살아나지 않게)
      const r = await FolderSync.sync(this.root, me, await Backup.mine(), kv ? { kv, plain, status: cfg.status } : null);
      localStorage.setItem(this.infoKey(me), JSON.stringify({ folder: this.root.name, trips: r.trips, at: Date.now() }));
    } catch (e) { this.fail(e); } finally { this.busy = false; }
  },
  fail(e) {
    console.warn('auto backup failed', e && e.name);
    if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError' || e.name === 'NotFoundError') && !this.isDefault) { // 고른 폴더를 못 쓰게 되면 묻지 않고 기본 저장소로 돌아간다
      this.needResume = true; this.defaultRoot().then(r => { this.root = r; this.isDefault = true; this.kick(0); this.paint(); }).catch(() => { }); return;
    }
    if (this.isDefault) toast('자동 백업에 실패했습니다. 브라우저 저장 공간을 확인해 주세요.', 6000);
  },
  statusText() {
    const where = this.isDefault ? '브라우저 저장소(MyFootPrint)' : `"${esc(this.root ? this.root.name : '')}" 폴더`;
    return { on: `자동 백업: 켜짐 · ${where}${this.needResume ? ' · 고른 폴더는 "계속 사용"을 누르면 다시 씁니다' : ''}`,
      off: '자동 백업: 이 브라우저에서는 쓸 수 없습니다(https 주소의 최신 브라우저에서 됩니다)', wait: '자동 백업: 확인 중' }[this.state] || '자동 백업: 확인 중';
  },
  paint() { const s = $('#bkState'); if (s) renderSettings(); },
  // ---------- 묻는 창 ----------
  closeAsk() { const d = $('#bkDlg'); if (d) d.remove(); },
  dialog(title, html, buttons) {
    this.closeAsk();
    const d = document.createElement('div'); d.id = 'bkDlg'; d.className = 'dlgBack';
    d.innerHTML = `<div class="dlg" role="dialog" aria-modal="true" aria-labelledby="bkDlgT"><h3 id="bkDlgT">${title}</h3>${html}<div class="row dlgBtns">${buttons.map((b, i) => `<button data-i="${i}" class="${b.primary ? 'primary' : ''}">${b.label}</button>`).join('')}</div></div>`;
    document.body.appendChild(d);
    d.querySelectorAll('[data-i]').forEach(el => el.onclick = () => buttons[+el.dataset.i].on());
    return d;
  },
  ask() { }, // 묻는 창은 쓰지 않는다(자동 백업은 묻지 않고 기본 켜짐)
  async showOthers() {
    if (this.state !== 'on') return;
    let list; try { list = await FolderSync.otherAccounts(this.root, License.user()); } catch (e) { return this.fail(e); }
    const html = list.length ? list.map((a, i) => `<div class="row" style="justify-content:space-between;margin:6px 0"><span>${esc(a.masked)} · 트립 ${a.trips}개</span><button data-del-acct="${i}">지우기</button></div>`).join('') : '<p>이 폴더에 다른 아이디의 백업이 없습니다.</p>';
    const d = this.dialog('다른 아이디 백업', html, [{ label: '닫기', on: () => this.closeAsk() }]);
    d.querySelectorAll('[data-del-acct]').forEach(b => b.onclick = async () => {
      const a = list[+b.dataset.delAcct];
      if (!await IosUI.confirm(`${a.masked}의 백업(트립 ${a.trips}개, 사진, 지도 키)을 이 폴더에서 지웁니다. 되돌릴 수 없습니다. 그 아이디가 이 기기에 저장한 트립은 그대로 남습니다.`, { ok: '지우기', danger: true })) return;
      try { await FolderSync.deleteAccount(this.root, a.acct); toast('그 아이디의 백업을 지웠습니다.'); } catch { toast('백업을 지우지 못했습니다.'); }
      this.showOthers();
    });
  },
  /** 탈퇴할 때: 고른 폴더의 이 아이디 백업도 지운다(폴더를 쓸 수 있을 때) */
  async withdraw(email) {
    localStorage.removeItem(this.infoKey(email)); localStorage.removeItem('bk_skip:' + email); clearTimeout(this._t); this.state = 'wait';
    if (this.root && await this.perm(this.root, true)) { await FolderSync.deleteAccount(this.root, await BkLayout.acctFolder(email)); await FolderSync.deleteAccount(this.root, await BkLayout.legacyAcctFolder(email)); }
  },
};
/** 되살린 트립이 지금 화면에 보이게 */
function refreshShown() { const s = document.querySelector('main section.show'); if (s && s.id === 'trips') renderTrips(); }

async function renderSettings() {
  const cfg = await Settings.config(), au = await Settings.audio();
  const bi = Settings.builtin(), keyState = cfg.builtin ? `게스트 키 (${(/(\d+)\D+(\d+)\D+(\d+)/.exec(bi.untilText || '') || []).slice(1).map(Number).join('.') || bi.untilText})` : cfg.hasKey ? { VALID: '내 키 사용중', INVALID: '유효하지 않음', QUOTA_EXCEEDED: '한도 초과' }[cfg.status] || '확인 전' : '없음';
  $('#settings').innerHTML = `
    <div id="licCard"></div>
    <div id="rdCard">${rdCardHtml()}</div>
    <div class="gh">3D 지도</div><div class="gr">
      ${swRow(ic('map'), '키 없이 3D 지도', 'tKeyless', Settings.keyless, 'keyless')}
      <div class="sRow">${ic('key')}<span class="tx">Mapbox 키</span>${helpBtn('key')}<span class="vl" id="keyState">${keyState}</span></div>
      <div class="sRow"><input type="password" id="tok" autocomplete="off" placeholder="공개 토큰 pk.eyJ1Ijoi…" aria-label="Mapbox 공개 토큰"><button class="primary sm" id="tokSave" type="button">저장</button></div>
      ${cfg.hasKey && !cfg.builtin ? '<button class="sRow red" id="tokDel" type="button">키 삭제</button>' : ''}</div>
    ${cfg.builtin ? `<p class="gf" id="biNote">앱 기본 지도 키 사용 중 (${bi.untilText}까지). 내 키를 넣으면 내 키를 씁니다.</p>` : !cfg.hasKey && bi.state === 'expired' ? `<p class="gf" id="biNote" style="color:var(--red)">${bi.endText}부터는 앱 기본 지도 키를 쓸 수 없습니다. mapbox.com에서 받은 무료 공개 토큰을 넣어 주세요.</p>` : '<p class="gf">지도 요금과 한도는 키 소유자 본인에게 부과됩니다.</p>'}
    <div class="gh">배경 음악${helpBtn('audio')}</div><div class="gr">
      <input type="file" id="audioPick" accept="audio/*" hidden>${actRow(ic('note'), '음악 고르기', 'audioBtn', { val: au ? '' : '무음' })}
      ${au ? `<div class="sRow"><span class="tx"><small>${esc(au.name)}</small></span><button class="sm" id="audioDel" type="button">무음으로</button></div>` : ''}</div>
    <p class="gf">선택한 음악의 저작권 책임은 사용자에게 있습니다.</p>
    ${window.AndroidBridge ? '' : `<div class="gh">트립 백업</div><div class="gr">
      <input type="file" id="bkFile" accept=".zip,application/zip" hidden>
      <div class="sRow">${ic('save', 1)}<button class="sRow" style="flex:1;padding:0;min-height:40px" id="bkSave" type="button"><span class="tx">백업 파일 만들기</span></button>${helpBtn('backup')}</div>
      ${actRow(ic('load', 1), '백업 불러오기', 'bkLoad')}
      <div class="sRow">${ic('dir', 1)}<span class="tx">자동 백업<small id="bkState">${AutoSave.statusText().replace(/^자동 백업:\s*/, '')}</small></span>${helpBtn('autosave')}</div>
      ${AutoSave.state === 'off' ? '' : `${AutoSave.canPick ? '<button class="sRow act" id="bkPick" type="button">폴더 고르기 (선택)</button>' : ''}${AutoSave.needResume ? '<button class="sRow act" id="bkResume" type="button">계속 사용</button>' : ''}<button class="sRow act" id="bkOthers" type="button" ${AutoSave.state === 'on' ? '' : 'disabled'}>다른 아이디 백업 지우기</button>`}</div>`}
    <div class="gh">정보</div><div class="gr">
      <div class="sRow">${ic('info', 1)}<span class="tx">버전</span><span class="vl">${APP_VERSION}</span></div>
      <div class="sRow">${ic('lock', 1)}<span class="tx">개인정보</span>${helpBtn('privacy')}<span class="vl">이 기기에만 저장</span></div>
      <a class="sRow" href="privacy.html" target="_blank" rel="noopener"><span class="tx">개인정보처리방침</span>${CHEV}</a>
      ${swRow('', '오프라인으로 간주(시험용)', 'tOff', Settings.testOffline, 'offline')}</div>
    <div id="licActions" style="margin-top:18px"></div>
    <p class="gf" style="text-align:center">Made by OnuieBaram<br>이 프로그램은 허락 없이 배포할 수 없습니다.</p>`;
  bindRdCard($('#rdCard'));
  if (!window.AndroidBridge) {
    License.mountCard($('#licCard'));
    License.mountActions($('#licActions'), {
      count: async () => (await Backup.mine()).length,
      // 탈퇴: 이 기기(브라우저)에서 이 아이디의 트립(사진 포함)과 지도 키를 지운다. 등록 정보는 License가 지운다
      backupNote: AutoSave.root ? '고른 폴더의 자동 백업' : '',
      withdraw: async email => { await AutoSave.withdraw(email); for (const t of await Backup.mine()) await DB.del('trips', t.id); await Settings.clearKeyFor(email); },
    });
    if ($('#bkPick')) $('#bkPick').onclick = () => AutoSave.pick();
    if ($('#bkResume')) $('#bkResume').onclick = () => AutoSave.resume();
    if ($('#bkOthers')) $('#bkOthers').onclick = () => AutoSave.showOthers();
    $('#bkSave').onclick = () => Backup.save().catch(e => toast('백업에 실패했습니다: ' + e.message));
    $('#bkLoad').onclick = () => $('#bkFile').click();
    $('#bkFile').onchange = async e => { const f = e.target.files[0]; e.target.value = ''; if (!f) return;
      try { const r = await Backup.load(f); toast(`트립 ${r.trips}개, 사진 ${r.photos}장을 되살렸습니다.` + (r.skipped ? ` (이미 있는 트립 ${r.skipped}개는 건너뜀)` : ''), 6000); } catch (err) { toast(err.message || '백업 파일을 읽지 못했습니다.'); } };
  }
  $('#tokSave').onclick = async () => {
    const key = $('#tok').value.trim(); $('#tok').value = '';
    if (!Core.isAcceptableMapboxToken(key)) { toast('공개 토큰(pk.…) 형식이 아닙니다. 저장하지 않았습니다.'); return; }
    let status = 'UNVERIFIED', msg = '';
    if (!isOnline()) msg = '오프라인이라 검증하지 못했습니다. 온라인에서 다시 확인됩니다.';
    else { try { const r = await fetch('https://api.mapbox.com/tokens/v2?access_token=' + encodeURIComponent(key)); status = Core.mapHttpCode(r.status);
      msg = { VALID: '키가 확인되었습니다.', INVALID: '유효하지 않은 키입니다. 기본 2.5D로 재생됩니다.', QUOTA_EXCEEDED: '한도를 초과한 키입니다. 기본 2.5D로 재생됩니다.', UNVERIFIED: '검증하지 못했습니다.' }[status]; } catch { msg = '네트워크 오류로 검증하지 못했습니다.'; } }
    await Settings.saveKey(key, status); toast(msg); renderSettings();
  };
  if ($('#tokDel')) $('#tokDel').onclick = async () => { await Settings.clearKey(); renderSettings(); };
  $('#audioBtn').onclick = () => $('#audioPick').click(); $('#audioPick').onchange = async e => { if (e.target.files[0]) { await Settings.saveAudio(e.target.files[0]); renderSettings(); toast('음악을 선택했습니다.'); } };
  if ($('#audioDel')) $('#audioDel').onclick = async () => { await Settings.clearAudio(); renderSettings(); };
  $('#tOff').onchange = e => { Settings.testOffline = e.target.checked; updateNet(); };
  $('#tKeyless').onchange = e => { Settings.keyless = e.target.checked; Replay.keylessFailed = false; };
}

/** 45~60초 영상을 메신저로 보내기 좋은 크기의 H.264 설정. 지원한다고 답하고도 생성에 실패하는 기기가 있어 한 프레임을 직접 인코딩해 본다. */
async function pickEncoderConfig(fps) {
  for (const codec of ['avc1.64001f', 'avc1.4d001f', 'avc1.42001f']) {
    const config = { codec, width: VW, height: VH, bitrate: 4500000, framerate: fps };
    try {
      if (!(await VideoEncoder.isConfigSupported(config)).supported) continue;
      let chunks = 0;
      const probe = new VideoEncoder({ output: () => chunks++, error: () => {} });
      probe.configure(config);
      const frame = new VideoFrame(new OffscreenCanvasWith2d(VW, VH), { timestamp: 0 });
      probe.encode(frame, { keyFrame: true }); frame.close();
      await probe.flush(); probe.close();
      if (chunks) return config;
    } catch (e) { console.warn('encoder unavailable', codec, e); }
  }
  return null;
}
function OffscreenCanvasWith2d(w, h) { const c = new OffscreenCanvas(w, h); c.getContext('2d').fillRect(0, 0, w, h); return c; }

/** 안드로이드 앱: 영상을 조각으로 나눠 네이티브에 넘겨 갤러리(Movies/MyFootPrint)에 저장하고 공유 창을 연다 */
async function saveToAndroid(blob, name) {
  const mime = blob.type || 'video/mp4', size = 768 * 1024;
  if (!AndroidBridge.begin(name, mime)) return toast('저장하지 못했습니다.');
  for (let at = 0; at < blob.size; at += size) {
    const url = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => rej(fr.error); fr.readAsDataURL(blob.slice(at, at + size)); });
    if (!AndroidBridge.chunk(url.slice(url.indexOf(',') + 1))) return toast('저장하지 못했습니다.');
  }
  toast(AndroidBridge.end(mime) ? '갤러리의 Movies/MyFootPrint 폴더에 저장했습니다.' : '저장하지 못했습니다.');
}

/** 앱에 내장됐을 때 사진 편집은 앱 DB에 저장한다. 앱이 끝나면 window.appPhotosDone(메시지)를 불러 주고, 트립을 다시 읽는다 */
function appPhotoCall(fn, ...args) {
  try { if (!AndroidBridge[fn]) return toast('이 앱 버전에서는 지원하지 않습니다.'); toast('사진을 정리하는 중…', 60000); AndroidBridge[fn](...args); } catch (e) { toast('사진을 바꾸지 못했습니다. (' + e.message + ')'); }
}
window.appPhotosDone = async msg => { const p = Replay.progress; await bootEmbedded(); Replay.progress = p; Replay.syncShown(); Replay.paint(); if (msg) toast(msg, 6000); };

/** 안드로이드 앱에 내장됐을 때: 네이티브가 넘긴 트립 하나만 열어 3D 재생·영상 생성 화면으로 쓴다 */
async function bootEmbedded(base = '/trip/') {
  document.body.classList.add('embed'); Settings.keyless = true; updateNet();
  // 재생 기본 설정은 앱 설정 화면의 값을 쓴다(앱에 저장된 값이 있을 때)
  try { const j = AndroidBridge.replayDefaults && AndroidBridge.replayDefaults(); if (j) { localStorage.setItem('replayDefaults', JSON.stringify({ ...RD_FALLBACK, ...JSON.parse(j) })); rdApplyVideo(); } } catch { }
  // 앱 설정에 Mapbox 키가 있으면 받아서 내 키 3D로 재생·녹화한다(메모리에만 둔다).
  try { const k = AndroidBridge.mapKey && AndroidBridge.mapKey(); if (k && Core.isAcceptableMapboxToken(k)) Settings.memKey = k; } catch { }
  try {
    const data = await (await fetch(base + 'trip.json')).json();
    const points = data.points.map(([lat, lon, ele, t]) => ({ lat, lon, ele, t })), photos = [];
    const segs = Array.isArray(data.segs) && data.segs.length ? data.segs.filter(s => s && typeof s.t === 'number').map(Core.cleanSeg) : undefined;
    for (let i = 0; i < data.photos.length; i++) {
      const res = await fetch(base + 'photo/' + i).catch(() => null);
      if (res && res.ok) photos.push({ ...data.photos[i], appIdx: data.photos[i].i ?? i, name: '사진 ' + (i + 1), blob: await res.blob() });
    }
    await DB.put('trips', { id: 1, name: data.name, createdAt: Date.now(), points, photos, segs, distanceM: Core.movingDistM(points, segs), gain: Core.elevationGain(points), durationMin: Core.movingMin(points, segs) });
    await Replay.open(1); showTab('replay');
  } catch (e) { toast('트립을 열지 못했습니다. (' + e.message + ')', 10000); }
}

if (window.AndroidBridge) bootEmbedded(); else { updateNet(); showTab('trips'); License.ready.then(() => AutoSave.init()).catch(e => console.warn('auto backup init', e)); }
