'use strict';
/**
 * 사용 등록·로그인. 서버·메일·인증번호 없이 이 기기(브라우저) 안에서만 확인한다(앱 License.kt와 같은 규칙).
 * - 등록: 이메일·비밀번호에서 "키값"(PBKDF2)을 만들어 이 기기에 저장한다. 비밀번호 자체는 어디에도 보내거나 저장하지 않는다.
 * - 로그인: 입력한 비밀번호의 키값이 저장된 키값과 같아야 한다. 이메일마다 따로 등록되며 트립은 이메일별로 나뉜다.
 * - 사용 기간: 제한 없음. (기한이 있는 것은 Mapbox 3D 지도의 게스트 키뿐이다)
 * - 한계: 앱 코드를 직접 고쳐 확인을 없애는 것까지는 막지 못한다.
 */
const LicenseConfig = {
  minPw: 8,
  maxPw: 20,
};

const License = (() => {
  const KEY = 'mfp_license', ACCTS = 'mfp_accounts', SEEN = 'mfp_seen', SES_EM = 'mfp_sem';
  const enc = new TextEncoder();
  const b64u = { enc: u8 => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') };
  const today = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const dayNum = s => Math.floor(Date.parse(s + 'T00:00:00Z') / 86400000);
  const normEmail = e => String(e || '').trim().toLowerCase();
  /** 이메일 형식 검사(앱 License.kt와 같은 규칙) */
  const validEmail = e => { const s = String(e || '').trim(); if (s.length > 254 || !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/.test(s) || s.includes('..')) return false; const [l, d] = s.split('@'); return l.length <= 64 && !/^\.|\.$/.test(l) && !d.split('.').some(x => /^-|-$/.test(x)); };
  /** 입력 중 보여 줄 안내. 비어 있거나 맞으면 '' */
  const emailHint = e => { const s = String(e || '').trim(); if (!s || validEmail(s)) return ''; if (/\s/.test(s)) return '이메일에는 띄어쓰기를 넣을 수 없습니다.'; if (!s.includes('@')) return '@를 넣어 주세요. 예: name@gmail.com'; if (s.split('@').length > 2) return '@는 하나만 넣어 주세요.'; const d = s.split('@')[1]; if (!d) return '@ 뒤에 도메인을 넣어 주세요. 예: gmail.com'; if (!d.includes('.')) return '도메인 끝에 .com, .net 같은 주소를 넣어 주세요.'; return '이메일 형식이 맞지 않습니다. 예: name@gmail.com'; };
  let current = '', resolveReady; const ready = new Promise(r => { resolveReady = r; });

  /** 키값: 이메일을 솔트로 비밀번호를 늘려 만든다(예전 방식과 같은 계산) */
  async function kvOf(email, password) {
    const km = await crypto.subtle.importKey('raw', enc.encode(String(password).normalize('NFC')), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: enc.encode('MyFootPrint-login-v1:' + normEmail(email)), iterations: 300000, hash: 'SHA-256' }, km, 256);
    return b64u.enc(new Uint8Array(bits));
  }
  /** 사용 기간은 제한이 없다(늘 충분히 남음) */
  const daysLeft = () => Infinity;
  /** 오늘 날짜. 기기 날짜를 과거로 돌려 사용 기간을 늘리는 것을 막으려고 마지막으로 본 날짜보다 앞서지 않게 한다 */
  function effectiveToday() {
    const t = today(); let seen = ''; try { seen = localStorage.getItem(SEEN) || ''; } catch { }
    const eff = /^\d{4}-\d{2}-\d{2}$/.test(seen) && seen > t ? seen : t;
    try { if (eff > seen) localStorage.setItem(SEEN, eff); } catch { }
    return eff;
  }
  const jget = (k, d) => { try { return JSON.parse(localStorage.getItem(k) || 'null') || d; } catch { return d; } };
  const load = () => jget(KEY, null);
  const save = r => localStorage.setItem(KEY, JSON.stringify(r));
  const accounts = () => jget(ACCTS, {});
  const PROF = 'mfp_profiles';
  /** 가입 정보: 이름과 가입일시(UTC ISO-8601). 나중에 서버에서 가입 정보를 관리할 때 로그인과 함께 주고받는다. 예전 가입자는 joinedAt 이 ''. */
  const profile = e => { const k = normEmail(e); if (!hasAccount(k)) return null; const p = jget(PROF, {})[k] || {}; return { email: k, name: p.name || '', joinedAt: p.joinedAt || '' }; };
  const hasAccount = e => Object.prototype.hasOwnProperty.call(accounts(), normEmail(e));
  function setLogin(email, keep) { save({ email: normEmail(email), keep: !!keep }); sessionStorage.setItem(SES_EM, normEmail(email)); }
  /** 새로 등록(같은 이메일이 있으면 비밀번호를 바꾼다. 이때 처음 가입일시는 그대로 둔다) */
  function register(email, kv, keep, name) {
    const k = normEmail(email), old = profile(k), a = accounts(), ps = jget(PROF, {});
    ps[k] = { name: String(name || '').trim() || (old && old.name) || '', joinedAt: (old && old.joinedAt) || new Date().toISOString() };
    a[k] = kv; localStorage.setItem(ACCTS, JSON.stringify(a)); localStorage.setItem(PROF, JSON.stringify(ps)); setLogin(email, keep);
  }
  function login(email, kv, keep) { const s = accounts()[normEmail(email)]; if (!s || s !== kv) return false; setLogin(email, keep); return true; }
  function logout() { const r = load(); if (r) { r.keep = false; save(r); } sessionStorage.removeItem(SES_EM); }
  /** 탈퇴: 이 기기에서 그 이메일의 등록을 지우고 로그아웃한다 */
  function deleteAccount(email) {
    const e = normEmail(email), a = accounts(); delete a[e]; localStorage.setItem(ACCTS, JSON.stringify(a));
    const ps = jget(PROF, {}); delete ps[e]; localStorage.setItem(PROF, JSON.stringify(ps));
    const r = load(); if (r && normEmail(r.email) === e) localStorage.removeItem(KEY);
    sessionStorage.removeItem(SES_EM); current = '';
  }

  /** reason: OK | NONE(등록 없음) | LOGIN(비밀번호 다시) | EXPIRED */
  function status(now) {
    const days = daysLeft();
    const rec = load(); if (!rec || !rec.email || !hasAccount(rec.email)) return { ok: false, reason: 'NONE', days, email: rec && rec.email };
    if (rec.keep || sessionStorage.getItem(SES_EM) === normEmail(rec.email)) return { ok: true, reason: 'OK', days, email: rec.email };
    return { ok: false, reason: 'LOGIN', days, email: rec.email };
  }

  // ---------- 화면 ----------
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const finish = email => { current = normEmail(email); resolveReady(current); const g = document.getElementById('licGate'); if (g) g.remove(); const s = document.getElementById('licStyle'); if (s) s.remove(); document.body.classList.remove('licLocked'); if (License.onOk) License.onOk(); };

  /** 비밀번호 칸 오른쪽에 보기/숨기기 눈 버튼을 붙인다 */
  const EYE = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12Q12 3 22 12Q12 21 2 12"/><circle cx="12" cy="12" r="3"/><path class="sl" d="M4 4L20 20" style="display:none"/></svg>';
  function eyeify(input) {
    if (!input || input.parentNode.classList.contains('pwwrap')) return;
    // 보기로 바꿔(type=text) 입력해도 키보드가 비밀번호를 단어로 배우거나 추천하지 않게 한다
    input.setAttribute('autocorrect', 'off'); input.setAttribute('autocapitalize', 'off'); input.spellcheck = false;
    if (!document.getElementById('licEyeStyle')) { const st = document.createElement('style'); st.id = 'licEyeStyle'; st.textContent = '.pwwrap input::-ms-reveal,.pwwrap input::-ms-clear{display:none}'; document.head.appendChild(st); } // 엣지 기본 눈 아이콘과 겹치지 않게
    const wrap = document.createElement('div'); wrap.className = 'pwwrap'; wrap.style.cssText = 'position:relative';
    input.parentNode.insertBefore(wrap, input); wrap.appendChild(input); input.style.paddingRight = '44px';
    const b = document.createElement('button'); b.type = 'button'; b.title = '비밀번호 보기'; b.setAttribute('aria-label', '비밀번호 보기'); b.innerHTML = EYE;
    b.style.cssText = 'position:absolute;right:4px;top:50%;transform:translateY(-50%);min-height:0;width:36px;height:32px;padding:0;border:0;background:none;color:#6b7280;cursor:pointer;display:flex;align-items:center;justify-content:center';
    b.onclick = () => { const show = input.type === 'password'; input.type = show ? 'text' : 'password'; b.title = show ? '비밀번호 숨기기' : '비밀번호 보기'; b.setAttribute('aria-label', b.title); b.querySelector('.sl').style.display = show ? '' : 'none'; };
    wrap.appendChild(b);
  }

  function showGate(st0) {
    if (document.getElementById('licGate')) return;
    const rec = load() || {}, st = document.createElement('style');
    st.id = 'licStyle';
    st.textContent = `body.licLocked > *:not(#licGate):not(script):not(style){display:none !important}
      #licGate{position:fixed;inset:0;z-index:1000;background:#f3f4f6;overflow:auto;display:flex;align-items:flex-start;justify-content:center;padding:24px 16px calc(64px + env(safe-area-inset-bottom, 0px))}
      #licGate .box{background:#fff;border:1px solid #e5e7eb;border-radius:8px;padding:20px;width:100%;max-width:420px;margin-top:6vh;margin-bottom:48px}
      #licGate h2{margin:0 0 4px;font-size:20px} #licGate p{margin:6px 0;font-size:14px;color:#374151;line-height:1.5} #licGate .hint{font-size:12.5px;color:#6b7280}
      #licGate .msg{min-height:20px;margin:8px 0 0;font-size:13px;color:#b42318;white-space:pre-wrap;word-break:break-all} #licGate .msg.ok{color:#1e6b2f}
      #licGate .btns{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0 4px} #licGate hr{border:0;border-top:1px solid #e5e7eb;margin:16px 0}
      #licGate .chk{display:flex;gap:8px;align-items:center;font-size:13px;color:#374151;margin:10px 0 0} #licGate .chk input{width:auto;height:auto}
      #licGate .lnk{background:none;border:0;color:#2f6b45;text-decoration:underline;min-height:0;padding:4px 0}`;
    document.head.appendChild(st); document.body.classList.add('licLocked');
    const g = document.createElement('div'); g.id = 'licGate'; document.body.appendChild(g);
    const $ = id => document.getElementById(id), msg = (t, ok) => { const m = $('licMsg'); if (m) { m.textContent = t; m.className = 'msg' + (ok ? ' ok' : ''); } };
    const busy = async (btn, fn) => { btn.disabled = true; const old = btn.textContent; btn.textContent = '확인 중…'; try { await fn(); } finally { btn.disabled = false; btn.textContent = old; } };
    function draw(reg, note, email) {
      g.innerHTML = `<div class="box">
        <h2>${reg ? 'MyFootPrint 사용 등록' : 'MyFootPrint 로그인'}</h2>
        <p class="hint">${reg ? `이메일과 이름, 비밀번호(${LicenseConfig.minPw}~${LicenseConfig.maxPw}자)를 정하면 바로 시작합니다. 이 기기에만 등록되며 어디에도 보내지 않습니다.` : '비밀번호는 저장하지 않으며, 이 기기에서만 확인합니다.'}</p>
        <label for="licEmail">이메일</label><input type="email" id="licEmail" autocomplete="username" inputmode="email" autocapitalize="off" spellcheck="false" placeholder="name@gmail.com" value="${esc(email || '')}"><div class="hint" id="licEmHint" style="color:#b42318;min-height:0"></div>
        ${reg ? '<label for="licName">이름</label><input type="text" id="licName" maxlength="30" autocomplete="name" placeholder="홍길동">' : ''}
        <label for="licPw">비밀번호</label><input type="password" id="licPw" maxlength="${LicenseConfig.maxPw}" autocomplete="${reg ? 'new-password' : 'current-password'}">
        ${reg ? `<label for="licPw2">비밀번호 확인</label><input type="password" id="licPw2" maxlength="${LicenseConfig.maxPw}" autocomplete="new-password">` : ''}
        <label class="chk"><input type="checkbox" id="licKeep" checked> 이 기기에서 로그인 유지</label>
        <div class="btns"><button id="licGo" class="primary">${reg ? '등록하고 시작' : '로그인'}</button></div>
        <div class="msg" id="licMsg">${esc(note || '')}</div>
        <hr><button class="lnk" id="licSwap">${reg ? '이미 등록했어요. 로그인' : '처음이세요? 사용 등록'}</button>
        ${reg ? '' : '<p class="hint">비밀번호를 잊었으면 "사용 등록"에서 같은 이메일로 새 비밀번호를 정하세요. 이 기기의 트립은 그대로 남습니다.</p>'}</div>`;
      eyeify($('licPw')); eyeify($('licPw2'));
      $('licSwap').onclick = () => draw(!reg, '', $('licEmail').value);
      const emCheck = () => { $('licEmHint').textContent = emailHint($('licEmail').value); }; $('licEmail').oninput = emCheck; emCheck(); // 입력하는 동안 형식을 바로 알려 준다
      const go = async () => {
        const email = $('licEmail').value.trim(), pw = $('licPw').value, keep = $('licKeep').checked;
        if (!validEmail(email)) return msg(emailHint(email) || '이메일을 입력해 주세요.');
        if (reg) {
          const nm = $('licName').value.trim(); if (!nm && !(profile(email) && profile(email).name)) return msg('이름을 입력해 주세요.');
          if (pw.length < LicenseConfig.minPw || pw.length > LicenseConfig.maxPw) return msg(`비밀번호는 ${LicenseConfig.minPw}~${LicenseConfig.maxPw}자로 정해 주세요.`);
          if (pw !== $('licPw2').value) return msg('비밀번호 확인이 다릅니다.');
          if (hasAccount(email) && !await IosUI.confirm('이 기기에 이미 등록된 이메일입니다. 새 비밀번호로 바꿀까요? 이 이메일의 트립은 그대로 남습니다.', { ok: '바꾸기' })) return;
          register(email, await kvOf(email, pw), keep, nm); return finish(email);
        }
        if (!pw) return msg('비밀번호를 입력해 주세요.');
        if (!hasAccount(email)) return draw(true, '이 기기에 등록되지 않은 이메일입니다. 비밀번호를 정해 등록해 주세요.', email);
        if (login(email, await kvOf(email, pw), keep)) finish(email); else msg('비밀번호가 맞지 않습니다.');
      };
      $('licGo').onclick = () => busy($('licGo'), go);
      const enter = e => { if (e.key === 'Enter') $('licGo').click(); }; $('licPw').onkeydown = enter; if ($('licPw2')) $('licPw2').onkeydown = enter;
    }
    draw(!st0 || st0.reason === 'NONE', '', rec.email);
  }

  /** 설정 화면의 "사용 인증" 카드 */
  function mountCard(el, opts = {}) {
    const r = status();
    // 자세한 설명은 (?) 팝업(app.js HELP.account)
    el.innerHTML = `<div class="gr"><div class="sRow" style="min-height:68px"><img src="icon.svg" alt="" width="46" height="46" style="border-radius:11px"><span class="tx">${r.ok ? `<b>${esc((profile(r.email) || {}).name || r.email)}</b><small>${esc(profile(r.email) && profile(r.email).name ? r.email + ' · ' : '')}${(profile(r.email) || {}).joinedAt ? '가입일 ' + profile(r.email).joinedAt.slice(0, 10) : '사용 기간 제한 없음'}</small>` : '로그인하지 않음'}</span><button type="button" class="q" data-help="account" aria-label="사용 인증 도움말"></button></div>
      </div>`;
  }

  /** 설정 화면 맨 아래의 로그아웃·탈퇴 */
  function mountActions(el, opts = {}) {
    const r = status();
    el.innerHTML = `<div class="gr"><button class="sRow act" id="licOut" type="button">로그아웃</button>${r.ok && opts.withdraw ? '<button class="sRow red" id="licDel" type="button">탈퇴</button>' : ''}</div>`;
    el.querySelector('#licOut').onclick = () => { logout(); location.reload(); };
    const del = el.querySelector('#licDel');
    if (del) del.onclick = async () => {
      const n = opts.count ? await opts.count() : 0;
      if (!await IosUI.confirm(`${r.email}의 트립 ${n}개와 사진, 지도 키, ${opts.backupNote ? opts.backupNote + ', ' : ''}이 기기의 등록 정보를 모두 지웁니다. 되돌릴 수 없습니다. 다른 아이디의 트립은 그대로 남습니다.`, { ok: '탈퇴', danger: true })) return;
      del.disabled = true;
      try { await opts.withdraw(r.email); deleteAccount(r.email); location.reload(); }
      catch (e) { del.disabled = false; IosUI.alert('탈퇴하지 못했습니다: ' + (e && e.message || e)); }
    };
  }

  /** 시작할 때 한 번, 그리고 앱으로 돌아올 때마다 확인한다 */
  function guard() {
    if (window.AndroidBridge || window.MFP_NO_GATE) { resolveReady(''); return; } // 안드로이드 앱 안의 화면은 앱 시작 때 이미 확인함
    const r = status();
    if (!r.ok) showGate(r);
    else { current = normEmail(r.email); resolveReady(current); }
    return r;
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') guard(); });
  return { profile, status, guard, showGate, mountCard, mountActions, register, login, logout, deleteAccount, hasAccount, load, effectiveToday, daysLeft, normEmail, validEmail, emailHint, today, kvOf, kv: e => accounts()[normEmail(e)] || null, ready, user: () => current, onOk: null };
})();
document.addEventListener('DOMContentLoaded', () => License.guard());
