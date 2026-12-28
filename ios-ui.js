'use strict';
/**
 * 아이폰 느낌 공용 창: 알림 · 확인 · 입력. 브라우저 기본 alert/confirm/prompt(밋밋한 시스템 팝업) 대신 쓴다.
 * 앱(ui/IosStyle.kt의 IosAlert)과 같은 모양: 가운데 둥근 카드, 제목·본문 가운데 정렬, 아래에 가로로 나뉜 단추.
 * 모두 Promise를 돌려준다. 바깥을 누르거나 Esc는 "취소"로 본다.
 */
const IosUI = (() => {
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  /** buttons: [{ label, value, kind: ''|'primary'|'danger', cancel: true }]. input 이 있으면 입력칸을 보여 주고 값을 { button, text }로 돌려준다 */
  function open({ title = '', msg = '', input = null, buttons }) {
    return new Promise(resolve => {
      const back = document.activeElement, bg = document.createElement('div'); bg.className = 'iosBack';
      const cancelBtn = buttons.find(b => b.cancel) || buttons[0], mainBtn = buttons.find(b => b.kind === 'primary' || b.kind === 'danger') || buttons[buttons.length - 1];
      bg.innerHTML = `<div class="iosAlert" role="alertdialog" aria-modal="true" aria-label="${esc(title || msg)}">
        <div class="tx">${title ? `<h4>${esc(title)}</h4>` : ''}${msg ? `<p>${esc(msg)}</p>` : ''}${input ? `<input type="text" maxlength="${input.max || 100}" value="${esc(input.value || '')}" aria-label="${esc(title || msg)}">` : ''}</div>
        <div class="bt">${buttons.map((b, i) => `<button type="button" data-i="${i}" class="${b.kind || ''}">${esc(b.label)}</button>`).join('')}</div></div>`;
      const field = bg.querySelector('input');
      const done = b => { document.removeEventListener('keydown', key, true); bg.remove(); if (back && back.isConnected) try { back.focus(); } catch { } resolve(input ? { button: b.value, text: field.value } : b.value); };
      const key = e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(cancelBtn); }
        else if (e.key === 'Enter' && field && e.target === field) { e.preventDefault(); done(mainBtn); }
        else if (e.key === 'Tab') { const f = [...bg.querySelectorAll('input,button')], i = f.indexOf(document.activeElement); e.preventDefault(); f[(i + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus(); } // 창 밖으로 포커스가 나가지 않게
      };
      bg.onclick = e => { const b = e.target.closest && e.target.closest('button[data-i]'); if (b) done(buttons[+b.dataset.i]); };
      document.addEventListener('keydown', key, true);
      (document.fullscreenElement || document.body).appendChild(bg);
      if (field) { field.focus(); field.select(); } else bg.querySelector(`button[data-i="${buttons.indexOf(mainBtn)}"]`).focus();
    });
  }
  /** 알림(확인 하나) */
  const alert = (msg, title = '') => open({ title, msg, buttons: [{ label: '확인', value: true, kind: 'primary', cancel: true }] }).then(() => undefined);
  /** 확인/취소. danger = 되돌릴 수 없는 동작(빨간 글씨). true/false */
  const confirm = (msg, { ok = '확인', cancel = '취소', danger = false, title = '' } = {}) =>
    open({ title, msg, buttons: [{ label: cancel, value: false, cancel: true }, { label: ok, value: true, kind: danger ? 'danger' : 'primary' }] });
  /** 한 줄 입력. 취소면 null, 확인이면 입력한 글 */
  const prompt = (msg, value = '', { ok = '확인', max = 100, title = '' } = {}) =>
    open({ title, msg, input: { value, max }, buttons: [{ label: '취소', value: false, cancel: true }, { label: ok, value: true, kind: 'primary' }] }).then(r => r.button ? r.text : null);
  return { open, alert, confirm, prompt };
})();
