'use strict';
/**
 * 쓸 수 있는 기기 확인(사용자 결정 2026-12-26).
 * - PC: 웹(브라우저)과 웹앱(설치) 모두 사용
 * - 아이폰·아이패드: 홈 화면에 추가한 웹앱으로만 사용(사파리 탭에서는 추가 방법 안내)
 * - 안드로이드 폰·태블릿: Play 스토어 앱 안내(앱 안의 웹 화면 AndroidBridge 는 그대로)
 * 브라우저가 알려 주는 기기 정보로 판단하는 안내용이며 보안 장치가 아니다.
 */
const MfpDevice = (() => {
  const PLAY = 'https://play.google.com/store/apps/details?id=com.myfootprint.app';
  /** null = 사용 가능, 'android' | 'ios-browser' | 'mobile' = 막고 안내 */
  function kind({ ua = '', touch = 0, standalone = false, bridge = false } = {}) {
    if (bridge) return null;
    if (/Android/i.test(ua)) return 'android';
    const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touch > 1); // 아이패드 사파리는 Mac 으로 알리는 경우가 있다
    if (ios) return standalone ? null : 'ios-browser';
    if (/Mobi|Tablet|Silk|Kindle|BlackBerry|IEMobile|Opera Mini/i.test(ua)) return 'mobile';
    return null;
  }
  function current() {
    const mm = q => { try { return matchMedia(q).matches; } catch { return false; } };
    return kind({ ua: navigator.userAgent, touch: navigator.maxTouchPoints || 0, bridge: !!window.AndroidBridge,
      standalone: navigator.standalone === true || mm('(display-mode: standalone)') || mm('(display-mode: fullscreen)') });
  }
  function page(k) {
    if (k === 'android') return `<h2>안드로이드에서는 앱을 써 주세요</h2>
      <p>안드로이드 폰·태블릿에서는 Play 스토어의 MyFootPrint 앱으로 씁니다. 웹은 PC에서, 웹앱은 PC·아이폰·아이패드에서 쓸 수 있습니다.</p>
      <p><a class="btn" href="${PLAY}">Play 스토어에서 열기</a></p>
      <p class="hint">비공개 테스트 중이라 테스터로 등록된 계정에서만 설치할 수 있습니다.</p>`;
    if (k === 'ios-browser') return `<h2>홈 화면에 추가해 주세요</h2>
      <p>아이폰·아이패드에서는 홈 화면에 추가한 웹앱으로 씁니다.</p>
      <ol><li>사파리 아래쪽(아이패드는 위쪽)의 <b>공유 버튼</b>(네모에 위쪽 화살표)을 누릅니다.</li>
      <li><b>홈 화면에 추가</b>를 누르고 <b>추가</b>를 누릅니다.</li>
      <li>홈 화면에 생긴 <b>MyFootPrint</b> 아이콘으로 엽니다.</li></ol>
      <p class="hint">홈 화면 웹앱으로 열면 트립이 기기에 오래 남습니다. 사파리 탭에서는 오래 열지 않으면 저장한 트립이 지워질 수 있습니다.</p>`;
    return `<h2>이 기기에서는 쓸 수 없습니다</h2>
      <p>MyFootPrint 웹은 PC에서, 웹앱은 PC·아이폰·아이패드에서 씁니다. 안드로이드는 Play 스토어 앱을 써 주세요.</p>`;
  }
  /** 막아야 하면 안내 화면을 띄우고 앱(로그인 창 포함)을 숨긴다 */
  function guard() {
    const k = current(); if (!k) return null;
    window.MFP_DEVICE_BLOCKED = k; window.MFP_NO_GATE = true; // 사용 등록 창을 띄우지 않는다
    const st = document.createElement('style');
    st.textContent = `body > *:not(#devGate){display:none !important}
      #devGate{position:fixed;inset:0;z-index:3000;background:#f3f4f6;overflow:auto;display:flex;justify-content:center;align-items:flex-start;padding:32px 16px;font:15px/1.6 -apple-system,"Apple SD Gothic Neo","Malgun Gothic",sans-serif;color:#1f2937}
      #devGate .box{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:22px;max-width:440px;width:100%;margin-top:6vh}
      #devGate h2{margin:0 0 10px;font-size:20px} #devGate p,#devGate li{margin:6px 0} #devGate ol{padding-left:20px} #devGate .hint{font-size:13px;color:#6b7280}
      #devGate .btn{display:inline-block;background:#2f6b45;color:#fff;text-decoration:none;padding:10px 16px;border-radius:8px;margin-top:6px}
      #devGate .logo{display:flex;align-items:center;gap:8px;font-weight:700;margin-bottom:14px} #devGate .logo img{width:32px;height:32px;border-radius:7px}`;
    document.head.appendChild(st);
    const show = () => { if (document.getElementById('devGate')) return; const g = document.createElement('div'); g.id = 'devGate';
      g.innerHTML = `<div class="box"><div class="logo"><img src="icon-192.png" alt="">MyFootPrint</div>${page(k)}</div>`; document.body.appendChild(g); };
    if (document.body) show(); else document.addEventListener('DOMContentLoaded', show);
    return k;
  }
  return { kind, current, guard, PLAY };
})();
if (typeof window !== 'undefined' && typeof document !== 'undefined' && !window.MFP_DEVICE_TEST) MfpDevice.guard();
