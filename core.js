'use strict';
/* MyFootPrint 코어 — Kotlin 코어(GpxEngine/MapAdapterSelector/RecordingLogic)의 JS 이식. DOM 없이도 대부분 동작. */
(function (root) {
  const Core = {};

  // ---------- GPX ----------
  /** 시각이 있는 점만 읽는다 */
  Core.parseGpx = text => { const r = Core.readGpx(text); return r.planned ? [] : r.pts; };
  /**
   * GPX를 읽는다. 시각 있는 점이 하나라도 있으면 시각 없는 점은 버린다(planned=false).
   * 시각이 하나도 없으면 계획 경로로 보고 t 없는 점을 그대로 돌려준다(planned=true). 시각은 Core.arrangeTracks가 넣는다.
   */
  Core.readGpx = function (text) {
    if (/<!DOCTYPE/i.test(text)) throw new Error('DOCTYPE 금지');
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error('GPX 파싱 실패');
    const out = [], plain = [];
    for (const n of doc.getElementsByTagName('trkpt')) {
      const lat = parseFloat(n.getAttribute('lat')), lon = parseFloat(n.getAttribute('lon'));
      if (!isFinite(lat) || !isFinite(lon)) continue;
      const te = n.getElementsByTagName('time')[0];
      const t = te ? Date.parse(te.textContent.trim()) : NaN;
      const ee = n.getElementsByTagName('ele')[0];
      const ele = ee ? parseFloat(ee.textContent) : NaN;
      const p = { lat, lon, ele: isFinite(ele) ? ele : null };
      if (isFinite(t)) out.push({ t, ...p }); else plain.push(p);
    }
    return !out.length && plain.length > 1 ? { pts: plain, planned: true } : { pts: out, planned: false };
  };

  // ---------- 계획 경로(시각 없는 GPX) ---------- 앱 PlanPath(GpxEngine.kt)와 같은 규칙
  /** 예상 시간에 쓰는 이동 표시별 속도(km/h) */
  Core.PLAN_KMH = { dot: 3, trek: 3, walk: 4, run: 9, bike: 16, moto: 40, ski: 20, car: 50, plane: 700 };
  /** 걸어서 가는 종류는 오르막 600 m마다 1시간을 더한다 */
  Core.PLAN_CLIMB = ['dot', 'trek', 'walk', 'run'];
  /** 점 사이가 멀면 사이를 채우고(30 m 간격, 긴 경로는 전체 3000칸) 시작 시각 t0부터 예상 시각을 넣는다 */
  Core.planTimes = function (raw, type, t0) {
    const step = Math.max(30, Core.totalDistanceM(raw) / 3000), fine = [raw[0]];
    for (let i = 1; i < raw.length; i++) {
      const a = raw[i - 1], b = raw[i], n = Math.abs(b.lon - a.lon) > 180 ? 1 : Math.max(1, Math.ceil(Core.distanceM(a, b) / step));
      for (let k = 1; k < n; k++) { const f = k / n; fine.push({ lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f, ele: a.ele != null && b.ele != null ? a.ele + (b.ele - a.ele) * f : null }); }
      fine.push(b);
    }
    const mps = (Core.PLAN_KMH[type] || 3) / 3.6, climb = Core.PLAN_CLIMB.includes(type); let ms = 0, last = t0;
    return fine.map((p, i) => {
      if (i) {
        const q = fine[i - 1], up = climb && p.ele != null && q.ele != null ? Math.max(0, p.ele - q.ele) : 0;
        ms += Core.distanceM(q, p) / mps * 1000 + up * 6000; last = Math.max(last + 1, t0 + Math.round(ms));
      }
      return { t: last, lat: p.lat, lon: p.lon, ele: p.ele };
    });
  };
  /** 경로의 시작·끝 시각(점이 시간순이 아니어도). 계획 경로는 null */
  Core.trackSpan = p => p.planned ? null : p.pts.reduce((a, q) => [Math.min(a[0], q.t), Math.max(a[1], q.t)], [Infinity, -Infinity]);
  /** 목록에 더할 자리: 기록 시각이 더 늦은 첫 항목 앞. 시각 없는 계획 경로는 맨 뒤. starts는 항목마다 시작 시각(계획 경로는 null) */
  Core.insertIndex = function (starts, start) { const k = start == null ? -1 : starts.findIndex(x => x != null && x > start); return k < 0 ? starts.length : k; };
  /** 기록 시각 순서(계획 경로는 기록 뒤, 넣은 순서대로) */
  Core.sortParts = parts => { const out = [], st = []; for (const p of parts) { const s = p.planned ? null : Core.trackSpan(p)[0], at = s == null ? out.length : Core.insertIndex(st, s); out.splice(at, 0, p); st.splice(at, 0, s); } return out; };
  /**
   * 목록 순서대로 이어 붙일 시각을 정한다.
   * - 계획 경로는 앞 항목이 끝나고 1분 뒤부터. 맨 앞이면 다음 기록의 시작에 맞춰 그 앞에, 기록이 없으면 t0부터.
   * - 기록은 시각을 그대로 둔다. 사용자가 시간과 다르게 놓았거나 앞의 계획 경로와 겹칠 때만 통째로 뒤로 옮기고 옮긴 양을 shift에 남긴다.
   */
  Core.arrangeTracks = function (parts, t0) {
    const GAP = 60000; let cur = null, prevStart = null, tight = false;
    const plan = p => Core.planTimes(p.pts, p.type, 0);
    return parts.map((p, i) => {
      if (p.planned) {
        const pts = plan(p), dur = pts[pts.length - 1].t; let at;
        if (cur != null) at = cur + GAP;
        else {
          const k = parts.findIndex(x => !x.planned); at = t0;
          if (k >= 0) at = Core.trackSpan(parts[k])[0] - parts.slice(i, k).reduce((a, x) => { const q = plan(x); return a + q[q.length - 1].t + GAP; }, 0);
        }
        cur = at + dur; tight = true; return { ...p, pts: pts.map(q => ({ ...q, t: q.t + at })), shift: 0 };
      }
      const [s, e] = Core.trackSpan(p);
      const shift = (prevStart != null && s < prevStart) || (tight && s < cur + GAP) ? cur + GAP - s : 0;
      tight = shift !== 0; prevStart = s + shift; cur = cur == null ? e : Math.max(cur, e + shift);
      return { ...p, pts: shift ? p.pts.map(q => ({ ...q, t: q.t + shift })) : p.pts, shift };
    });
  };
  /** 이어 붙인 경로 하나의 구간 정보. plan = 예상 시각, shift = 원래 기록 시각에서 뒤로 옮긴 양(ms) */
  Core.segOf = p => ({ t: p.pts.reduce((a, q) => Math.min(a, q.t), Infinity), type: p.type, ...(p.planned ? { plan: true } : {}), ...(p.shift ? { shift: p.shift } : {}) });
  /** 계획 경로만 있을 때의 시작: 가져온 날 오전 9시(현지). 같은 날 가져온 같은 이름의 트립이 백업에서 겹치지 않게 1분 안에서 다르게 한다 */
  Core.planStart = (now = Date.now()) => new Date(now).setHours(9, 0, 0, 0) + now % 60000;
  Core.hasPlan = segs => !!segs && segs.some(s => s.plan);
  /** 저장·백업에서 읽은 구간 하나를 정리한다 */
  Core.cleanSeg = s => ({ t: s.t, type: Core.MOVE_KEYS.includes(s.type) ? s.type : 'trek', ...(s.plan === true ? { plan: true } : {}), ...(Number.isFinite(s.shift) && s.shift ? { shift: s.shift } : {}) });

  // ---------- 삼성헬스 ----------
  /** 삼성헬스 '개인 데이터 다운로드'의 *.location_data.json → 트랙 포인트. 필드: latitude, longitude, altitude, start_time(epoch ms 또는 'YYYY-MM-DD HH:mm:ss.SSS' UTC) */
  Core.parseSamsungLocation = function (text) {
    let data = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!Array.isArray(data)) data = data.location_data || data.data || [];
    const out = [];
    for (const r of data) {
      const lat = Number(r.latitude ?? r.lat), lon = Number(r.longitude ?? r.lon ?? r.lng), raw = r.start_time ?? r.timestamp ?? r.time;
      const t = typeof raw === 'number' ? raw : /^\d+$/.test(raw || '') ? Number(raw) : Date.parse(String(raw).replace(' ', 'T') + (/(Z|[+-]\d\d:?\d\d)$/.test(raw) ? '' : 'Z'));
      if (!isFinite(lat) || !isFinite(lon) || !isFinite(t) || (lat === 0 && lon === 0) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
      const ele = r.altitude == null ? NaN : Number(r.altitude);
      out.push({ t, lat, lon, ele: isFinite(ele) ? ele : null });
    }
    return out.sort((a, b) => a.t - b.t);
  };

  Core.mergeTracks = function (tracks) {
    const all = tracks.flat().sort((a, b) => a.t - b.t);
    const out = [];
    for (const p of all) if (!out.length || out[out.length - 1].t !== p.t) out.push(p);
    return out;
  };

  Core.smoothElevation = function (pts, window = 5) {
    if (!pts.some(p => p.ele != null)) return pts;
    const w = window % 2 === 0 ? window + 1 : window, half = (w - 1) / 2;
    let last = pts.find(p => p.ele != null).ele;
    const filled = pts.map(p => { if (p.ele != null) last = p.ele; return last; });
    return pts.map((p, i) => {
      const from = Math.max(0, i - half), to = Math.min(pts.length - 1, i + half);
      let s = 0; for (let k = from; k <= to; k++) s += filled[k];
      return { ...p, ele: s / (to - from + 1) };
    });
  };

  const rad = d => d * Math.PI / 180;
  Core.distanceM = function (a, b) {
    const R = 6371000, dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  };
  Core.totalDistanceM = pts => { let s = 0; for (let i = 1; i < pts.length; i++) s += Core.distanceM(pts[i - 1], pts[i]); return s; };
  Core.elevationGain = pts => { let s = 0; for (let i = 1; i < pts.length; i++) s += Math.max(0, (pts[i].ele ?? 0) - (pts[i - 1].ele ?? 0)); return s; };

  Core.downsample = function (pts, max) {
    if (pts.length <= max || max < 2) return pts;
    const step = (pts.length - 1) / (max - 1);
    return Array.from({ length: max }, (_, i) => pts[Math.min(pts.length - 1, Math.floor(i * step))]);
  };

  Core.positionAt = function (pts, t, maxGapMs) {
    if (!pts.length) return null;
    const first = pts[0], last = pts[pts.length - 1];
    if (t < first.t) return first.t - t <= maxGapMs ? [first.lat, first.lon] : null;
    if (t > last.t) return t - last.t <= maxGapMs ? [last.lat, last.lon] : null;
    let lo = 0, hi = pts.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >>> 1; if (pts[mid].t <= t) lo = mid; else hi = mid; }
    const a = pts[lo], b = pts[hi], span = b.t - a.t;
    if (span <= 0) return [a.lat, a.lon];
    const f = (t - a.t) / span;
    return [a.lat + (b.lat - a.lat) * f, a.lon + (b.lon - a.lon) * f];
  };

  // ---------- 3D 녹화 ----------
  /** 3D 화면 녹화 허용 범위. 지도 출처는 영상 아래에 새긴다. */
  // 내 키(Mapbox) 3D도 녹화한다(사용자 결정 2026-12-23, 개인·가족 공유용). 출처는 영상 아래에 새긴다.
  Core.canRecord3D = kind => kind === 'KEYLESS_3D' || kind === 'BYOK_3D';
  /** 가족 공유가 쉬운 MP4(H.264) 우선, 지원하지 않으면 WebM */
  Core.pickVideoMime = function (hasAudio, isSupported) {
    const list = hasAudio
      ? ['video/mp4;codecs=avc1.4d002a,mp4a.40.2', 'video/mp4;codecs=avc1.4d002a,opus', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
      : ['video/mp4;codecs=avc1.4d002a', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
    return list.find(isSupported) || null;
  };

  // ---------- 계절 분위기 (위성영상 색감 효과. 실제 그 계절에 찍은 영상이 아니다) ----------
  Core.SEASONS = [['', '기본'], ['winter', '겨울']];
  // 하늘·배경·음영만 계절에 맞춘다. 지면 색은 recolorPixel이 위성 타일의 숲 픽셀을 다시 칠한다.
  const BASE_LOOK = { bg: '#2f3b2f', shadow: '#10200f', highlight: '#ffffff', sky: '#7ab8f5', horizon: '#dcefff', fog: '#cfe3f2' };
  const SEASON_LOOK = {
    winter: { bg: '#e6edf3', shadow: '#5b7391', sky: '#9fb6cc', horizon: '#f1f5f9', fog: '#e6edf4' },
  };
  const hasSeason = key => Object.prototype.hasOwnProperty.call(SEASON_LOOK, key);
  /** 알 수 없는 값이나 선택 안 함은 기본 색감 */
  Core.seasonLook = key => ({ ...BASE_LOOK, ...(hasSeason(key) ? SEASON_LOOK[key] : null) });

  const mix = (a, b, f) => a + (b - a) * f, cap = v => v < 0 ? 0 : v > 255 ? 255 : v;
  /**
   * 위성영상 한 픽셀의 계절 색. 녹색이 우세한 정도(식생)만큼 계절 색으로 바꾸고, 밝기 결은 유지해 지형이 보이게 한다.
   * noise(0~1)는 나무 무리마다 색이 다르게 보이도록 하는 값. 선택이 없으면 원래 색 그대로.
   */
  Core.recolorPixel = function (season, r, g, b, noise) {
    if (!hasSeason(season)) return [r, g, b];
    const lum = 0.3 * r + 0.59 * g + 0.11 * b;
    const veg = Math.max(0, Math.min(1, (2 * g - r - b - 5) / 18));
    let c, f = veg * 0.85;
    { // 겨울: 숲은 눈이 희끗한 어두운 회색, 트인 곳은 밝은 눈
      const wood = 78 + lum * 0.9 + (noise - 0.5) * 100, open = 150 + lum * 0.75 + (noise - 0.5) * 30, snow = cap(mix(open, wood, veg));
      c = [snow - 4, snow, snow + 8]; f = mix(0.8, 0.92, veg);
    }
    return [cap(mix(r, c[0], f)), cap(mix(g, c[1], f)), cap(mix(b, c[2], f))];
  };
  // ---------- 영상 구성: 시작 카드 → 이동(사진은 끼워 넣기) → 전체 경로 ----------
  /** sec초 시점에 무엇을 보여줄지. photoFracs는 사진이 찍힌 경로 진행률(0~1) 목록 */
  Core.videoFrame = function (sec, duration, photoFracs, photoSec = 3) {
    const intro = Math.min(3, duration * 0.12), outro = duration >= 30 ? 7 : duration * 0.2, /* 짧은 영상(15초 쇼츠)은 처음·끝 카드를 비율로 줄인다 */ fr = photoFracs.map((f, i) => ({ f: Math.min(1, Math.max(0, f)), i })).sort((a, b) => a.f - b.f);
    const each = fr.length ? Math.min(photoSec, duration * (photoSec > 3 ? 0.6 : 0.45) / fr.length) : 0, travel = duration - intro - outro - each * fr.length;
    if (sec < intro) return { phase: 'intro', p: 0, u: Math.max(0, sec) / intro };
    let s = sec - intro, done = 0;
    for (const ph of fr) {
      const lead = (ph.f - done) * travel;
      if (s < lead) return { phase: 'travel', p: done + s / travel };
      s -= lead; done = ph.f;
      if (s < each) return { phase: 'photo', p: done, u: s / each, photo: ph.i };
      s -= each;
    }
    if (s < (1 - done) * travel) return { phase: 'travel', p: done + s / travel };
    return { phase: 'outro', p: 1, u: Math.min(1, (s - (1 - done) * travel) / outro) };
  };
  /** 자동 길이(초): 사진이 많고 길수록 길게. 30~180초 */
  Core.autoDurationSec = (photoCount, distanceM) => Math.round(Math.min(180, Math.max(30, 18 + photoCount * 4 + distanceM / 1000 * 1.6)));

  // ---------- 영상 옵션 ----------
  Core.VIDEO_SPEEDS = { slow: 9, normal: 6, fast: 3.5 };       // 1 km를 이동하는 영상 시간(초)
  Core.VIDEO_PHOTO_SECS = [1, 2, 3, 4, 5];
  /** 'random' 이면 사진 번호(또는 무작위 수)로 실제 효과 하나를 고른다 */
  Core.pickPhotoStyle = (s, n) => { if (s !== 'random') return s; const L = Core.VIDEO_PHOTO_STYLES.filter(x => x !== 'random'); return L[Math.abs(Math.floor(n * 5 + 2)) % L.length]; };
  Core.VIDEO_PHOTO_STYLES = ['pop', 'fade', 'slide', 'zoom', 'drop', 'rise', 'spin', 'flip', 'random']; // random = 사진마다 위 효과 중 하나를 무작위로
  Core.VIDEO_HEIGHTS = { low: 0.6, normal: 0, high: -0.7 };    // 지도 확대 가감(작을수록 높이서)
  Core.videoOptions = function (o = {}) {
    return {
      length: [15, 30, 60].includes(+o.length) ? +o.length : 'auto', // 15초 = 쇼츠
      speed: o.speed in Core.VIDEO_SPEEDS ? o.speed : 'normal',
      photoSec: Core.VIDEO_PHOTO_SECS.includes(+o.photoSec) ? +o.photoSec : 3,
      photoStyle: Core.VIDEO_PHOTO_STYLES.includes(o.photoStyle) ? o.photoStyle : 'pop',
      height: o.height in Core.VIDEO_HEIGHTS ? o.height : 'normal',
      orient: o.orient === 'port' ? 'port' : 'land', // 영상 방향: 가로 16:9 / 세로 9:16
    };
  };
  /** 영상 크기(px). 세로는 휴대폰 화면·스토리용 */
  Core.videoSize = o => (o && o.orient === 'port') ? { w: 720, h: 1280 } : { w: 1280, h: 720 };
  /** 선택한 속도·사진 시간으로 정한 영상 길이(초). 시작 3초 + 이동 + 사진 + 끝 4초, 최대 180초 */
  Core.optionDurationSec = function (photoCount, distanceM, opts) {
    if (opts.length !== 'auto') return opts.length;
    const travel = Math.min(150, Math.max(8, distanceM / 1000 * Core.VIDEO_SPEEDS[opts.speed]));
    return Math.round(Math.min(180, Math.max(20, 7 + photoCount * opts.photoSec + travel)));
  };
  Core.ascentM = function (points) { // 2m 미만의 흔들림은 무시
    let ref = null, up = 0;
    for (const p of points) { if (p.ele == null) continue; if (ref == null || p.ele < ref) ref = p.ele; else if (p.ele - ref >= 2) { up += p.ele - ref; ref = p.ele; } }
    return Math.round(up);
  };

  /** 각 점까지의 누적 거리(m) */
  Core.cumDistM = points => { let d = 0; return points.map((p, i) => (d += i ? Core.totalDistanceM([points[i - 1], p]) : 0)); };
  /** 거리 진행률 f(0~1) 위치를 두 점 사이에서 보간. 일정한 속도로 움직이게 한다. i는 지나온 마지막 점 */
  Core.pathAt = function (points, cum, f) {
    const n = points.length, d = Math.min(1, Math.max(0, f)) * cum[n - 1];
    let lo = 0, hi = n - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= d) lo = m; else hi = m; }
    const a = points[lo], b = points[hi] || a, k = cum[hi] > cum[lo] ? Math.min(1, (d - cum[lo]) / (cum[hi] - cum[lo])) : 0;
    const mix = (x, y) => (x == null ? y : y == null ? x : x + (y - x) * k);
    return { lat: mix(a.lat, b.lat), lon: mix(a.lon, b.lon), ele: mix(a.ele, b.ele), t: mix(a.t, b.t), i: k >= 1 ? hi : lo };
  };

  // ----- 이어 붙인 트립의 구간: segs = [{ t: 구간 시작 시각(ms), type: 이동 표시 }] (시간순) -----
  Core.MOVE_KEYS = ['trek', 'walk', 'run', 'bike', 'moto', 'ski', 'car', 'plane', 'dot'];
  /** 시각 t가 속한 구간 번호. 구간이 없으면 0 */
  Core.segIndex = (segs, t) => { let k = 0; if (segs) for (let i = 1; i < segs.length; i++) if (t >= segs[i].t) k = i; return k; };
  /** 점 i-1 → i 가 구간 경계를 넘는지 */
  const isJump = (points, segs, i) => !!segs && segs.length > 1 && Core.segIndex(segs, points[i].t) !== Core.segIndex(segs, points[i - 1].t);
  /**
   * 재생용 누적 거리. 구간 사이(기록 없이 건너뛴 곳)는 실제 거리 대신 짧게(실제 이동 거리의 2% 이하) 쳐서,
   * 재생이 그 사이를 금방 날아 다음 구간 시작점으로 간다. 구간이 없으면 cumDistM과 같다.
   */
  Core.playCumM = function (points, segs) {
    const cum = Core.cumDistM(points); if (!segs || segs.length < 2) return cum;
    const step = i => cum[i] - cum[i - 1]; let jumpSum = 0;
    for (let i = 1; i < points.length; i++) if (isJump(points, segs, i)) jumpSum += step(i);
    const cap = Math.max(1, (cum[cum.length - 1] - jumpSum) * 0.02), out = cum.slice(); let off = 0;
    for (let i = 1; i < points.length; i++) { if (isJump(points, segs, i)) off += step(i) - Math.min(step(i), cap); out[i] = cum[i] - off; }
    return out;
  };
  /** 실제로 이동한 누적 거리. 구간 사이(기록 없는 곳)는 0으로 친다 */
  Core.movingCumM = function (points, segs) {
    const cum = Core.cumDistM(points); if (!segs || segs.length < 2) return cum;
    const out = cum.slice(); let off = 0;
    for (let i = 1; i < points.length; i++) { if (isJump(points, segs, i)) off += cum[i] - cum[i - 1]; out[i] = cum[i] - off; }
    return out;
  };
  Core.movingDistM = (points, segs) => points.length ? Core.movingCumM(points, segs)[points.length - 1] : 0;
  /** 시각 t까지의 경과 시간(ms). 구간 사이의 빈 시간은 뺀다 */
  Core.movingMs = function (points, segs, t) {
    if (!points.length) return 0; if (!segs || segs.length < 2) return Math.max(0, t - points[0].t);
    let ms = 0;
    for (let i = 1; i < points.length; i++) {
      if (isJump(points, segs, i)) { if (points[i].t > t) break; continue; }
      if (points[i].t <= t) ms += points[i].t - points[i - 1].t; else { ms += Math.max(0, t - points[i - 1].t); break; }
    }
    return ms;
  };
  /** 전체 이동 시간(분). 구간 사이의 빈 시간은 뺀다 */
  Core.movingMin = (points, segs) => points.length ? Core.movingMs(points, segs, points[points.length - 1].t) / 60000 : 0;

  /**
   * 자동 연출: 진행률에 따라 드론의 위치를 바꾼다. yaw=진행 방향에서 돌아간 각도, pitch=기울기, dz=확대 정도.
   * 뒤에서 따라가기 → 낮게 접근 → 옆에서 → 높이 올라 내려다보기 → 반대편 낮게 → 선회 → 물러나기. 구간 사이는 곡선으로 잇는다.
   */
  const SHOTS = [ // p, yaw, pitch, dz
    [0, 0, 55, 0], [0.15, -8, 62, 0.2], [0.34, 40, 56, 0.1], [0.52, 20, 40, -0.05], [0.70, -30, 61, 0.15], [0.86, -55, 52, 0], [1, -20, 45, -0.05],
  ];
  Core.droneShot = function (p) {
    const x = Math.min(1, Math.max(0, p)); let i = 0; while (i < SHOTS.length - 2 && x > SHOTS[i + 1][0]) i++;
    const a = SHOTS[i], b = SHOTS[i + 1], h = b[0] - a[0], u = (x - a[0]) / h;
    const at = k => { // 속도가 끊기지 않는 3차 곡선(Catmull-Rom)
      const slope = n => (n <= 0 || n >= SHOTS.length - 1) ? 0 : (SHOTS[n + 1][k] - SHOTS[n - 1][k]) / (SHOTS[n + 1][0] - SHOTS[n - 1][0]);
      return (2 * u ** 3 - 3 * u ** 2 + 1) * a[k] + (u ** 3 - 2 * u ** 2 + u) * h * slope(i) + (-2 * u ** 3 + 3 * u ** 2) * b[k] + (u ** 3 - u ** 2) * h * slope(i + 1);
    };
    return { yaw: at(1), pitch: at(2), dz: at(3) };
  };

  /**
   * 멀리서 전체를 보여 주는 정도(0=가까이 따라가기, 1=전체 경로가 보이는 시점). 진행률 42% 근처에서 한 번 크게, 80% 근처에서 한 번 작게 물러났다가 다시 다가온다.
   * 가까이↔멀리가 번갈아 나와 단조롭지 않게 하되, 나머지 구간은 가까이서 따라간다.
   */
  const bump = (p, c, hold, ramp) => { const d = Math.abs(p - c); if (d <= hold) return 1; if (d >= hold + ramp) return 0; const u = (d - hold) / ramp; return 1 - u * u * (3 - 2 * u); };
  Core.wideMix = function (p) { return Math.max(bump(p, 0.42, 0.03, 0.09), 0.8 * bump(p, 0.80, 0.015, 0.08)); };
  /** 영상의 기준 방향: 출발점에서 가장 높은 곳(없으면 가장 먼 곳)을 바라본다. 길이 꺾이거나 되돌아와도 화면이 돌지 않게 고정한다 */
  Core.baseBearing = function (points) {
    const a = points[0]; let top = a, far = a, fd = 0;
    for (const p of points) { const d = Core.totalDistanceM([a, p]); if (d > fd) { fd = d; far = p; } if (p.ele != null && (top.ele == null || p.ele > top.ele)) top = p; }
    return Core.bearingDeg(a, Core.totalDistanceM([a, top]) > fd * 0.3 ? top : far);
  };

  // ---------- 드론 카메라용 방향 계산 ----------
  /** a→b 진행 방위각(0=북, 90=동), 0~360 */
  Core.bearingDeg = function (a, b) {
    const dl = rad(b.lon - a.lon);
    const y = Math.sin(dl) * Math.cos(rad(b.lat));
    const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(dl);
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  };
  /** 각도 a→b를 짧은 쪽으로 f(0~1)만큼 보간(350°→10° 같은 경계 처리) */
  Core.lerpAngle = (a, b, f) => (a + (((b - a + 540) % 360) - 180) * f + 360) % 360;
  /** i 지점 기준 앞(i+k)·뒤(i−k) 포인트로 본 경로 진행 방향. 제자리면 0 */
  Core.routeHeading = function (pts, i, k) {
    const a = pts[Math.max(0, i - k)], b = pts[Math.min(pts.length - 1, i + k)];
    return a.lat === b.lat && a.lon === b.lon ? 0 : Core.bearingDeg(a, b);
  };

  // ---------- EXIF ----------
  /** "YYYY:MM:DD HH:MM:SS"(시간대 없음)를 UTC로 가정한 epoch ms */
  Core.parseExifTime = function (s) {
    const m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec((s || '').trim());
    if (!m) return null;
    return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  };

  /** JPEG ArrayBuffer에서 DateTimeOriginal(없으면 DateTime) 문자열을 읽는다. 실패 시 null. */
  Core.readExifDateString = function (buf) {
    try {
      const v = new DataView(buf);
      if (v.getUint16(0) !== 0xFFD8) return null;
      let off = 2;
      while (off + 4 < v.byteLength) {
        const marker = v.getUint16(off), len = v.getUint16(off + 2);
        if (marker === 0xFFE1 && v.getUint32(off + 4) === 0x45786966) { // "Exif"
          const t = off + 10; // TIFF 시작
          const le = v.getUint16(t) === 0x4949;
          const u16 = o => v.getUint16(t + o, le), u32 = o => v.getUint32(t + o, le);
          const readAscii = (entryOff) => {
            const count = u32(entryOff + 4);
            const valOff = count > 4 ? u32(entryOff + 8) : entryOff + 8;
            let s = ''; for (let i = 0; i < count - 1; i++) s += String.fromCharCode(v.getUint8(t + valOff + i));
            return s;
          };
          const scan = (ifdOff, wanted) => {
            const n = u16(ifdOff); const found = {};
            for (let i = 0; i < n; i++) {
              const e = ifdOff + 2 + i * 12, tag = u16(e);
              if (wanted.includes(tag)) found[tag] = tag === 0x8769 ? u32(e + 8) : readAscii(e);
            }
            return found;
          };
          const ifd0 = scan(u32(4), [0x0132, 0x8769]);
          if (ifd0[0x8769] !== undefined) {
            const sub = scan(ifd0[0x8769], [0x9003]);
            if (sub[0x9003]) return sub[0x9003];
          }
          return ifd0[0x0132] || null;
        }
        if ((marker & 0xFF00) !== 0xFF00) break;
        off += 2 + len;
      }
    } catch (e) { /* 손상된 EXIF */ }
    return null;
  };

  /** JPEG ArrayBuffer에서 GPS 좌표 [lat, lon]을 읽는다(GPS IFD 0x8825). 없거나 0,0이면 null. */
  Core.readExifGps = function (buf) {
    try {
      const v = new DataView(buf);
      if (v.getUint16(0) !== 0xFFD8) return null;
      let off = 2;
      while (off + 4 < v.byteLength) {
        const marker = v.getUint16(off), len = v.getUint16(off + 2);
        if (marker === 0xFFE1 && v.getUint32(off + 4) === 0x45786966) {
          const t = off + 10, le = v.getUint16(t) === 0x4949;
          const u16 = o => v.getUint16(t + o, le), u32 = o => v.getUint32(t + o, le);
          const ifd0 = u32(4), n0 = u16(ifd0); let gpsOff = null;
          for (let i = 0; i < n0; i++) { const e = ifd0 + 2 + i * 12; if (u16(e) === 0x8825) gpsOff = u32(e + 8); }
          if (gpsOff == null) return null;
          const n = u16(gpsOff), tags = {};
          for (let i = 0; i < n; i++) {
            const e = gpsOff + 2 + i * 12, tag = u16(e), type = u16(e + 2), cnt = u32(e + 4);
            if ((tag === 1 || tag === 3) && type === 2) tags[tag] = String.fromCharCode(v.getUint8(t + e + 8));
            if ((tag === 2 || tag === 4) && type === 5 && cnt === 3) { const o = u32(e + 8), r = k => { const d = u32(o + k * 8 + 4); return d ? u32(o + k * 8) / d : 0; }; tags[tag] = r(0) + r(1) / 60 + r(2) / 3600; }
          }
          if (tags[2] == null || tags[4] == null) return null;
          const lat = tags[2] * (tags[1] === 'S' ? -1 : 1), lon = tags[4] * (tags[3] === 'W' ? -1 : 1);
          return (Math.abs(lat) < 1e-6 && Math.abs(lon) < 1e-6) || Math.abs(lat) > 90 || Math.abs(lon) > 180 ? null : [lat, lon];
        }
        if ((marker & 0xFF00) !== 0xFF00) break;
        off += 2 + len;
      }
    } catch (e) { /* 손상된 EXIF */ }
    return null;
  };

  /** 사진을 트랙 위에 놓는 기준: 사진 GPS가 트랙에서 이 거리 안이면 그 자리(시각보다 우선) */
  Core.PHOTO_GPS_NEAR_M = 150;

  /**
   * 사진을 트랙 위에 놓는다. 사진에 GPS 좌표가 있고 트랙에서 150 m 안이면 그 자리(같은 길을 여러 번 지났으면 촬영 시각에 가장 가까운 지점),
   * 없으면 촬영 시각으로 찾는다. 카메라 시계 = UTC+offsetHours 의 현지 시각 → 실제 UTC = local − offsetHours.
   * 촬영 시각이 트랙 시간 범위를 maxGap 넘게 벗어나면(다른 날 같은 길에서 찍은 사진 등) unmatched.
   * photos: [{ name, localTime(없으면 null), gps: [lat, lon] | null, blob }]
   */
  Core.matchPhotos = function (photos, pts, offsetHours, maxGapMs = 10 * 60 * 1000) {
    const shift = offsetHours * 3600000, matched = []; let unmatched = 0, byGps = 0;
    for (const p of photos) {
      const t = p.localTime == null ? null : p.localTime - shift, pos = t == null ? null : Core.positionAt(pts, t, maxGapMs);
      if (t != null && !pos) { unmatched++; continue; }
      if (p.gps && pts.length) {
        // 150 m 안을 지난 구간마다 가장 가까운 점을 고르고, 여러 번 지났으면 촬영 시각에 가까운 구간(시각 없으면 더 가까운 점)
        const g = { lat: p.gps[0], lon: p.gps[1] }; let best = -1, key = Infinity, runBest = -1, runD = Infinity;
        const close = () => { if (runBest < 0) return; const k = t == null ? runD : Math.abs(pts[runBest].t - t); if (k < key) { key = k; best = runBest; } runBest = -1; runD = Infinity; };
        for (let i = 0; i < pts.length; i++) { const d = Core.distanceM(pts[i], g); if (d > Core.PHOTO_GPS_NEAR_M) { close(); continue; } if (d < runD) { runD = d; runBest = i; } }
        close();
        if (best >= 0) { const q = pts[best]; matched.push({ t: q.t, name: p.name, lat: q.lat, lon: q.lon, blob: p.blob }); byGps++; continue; }
      }
      if (!pos) unmatched++; else matched.push({ t, name: p.name, lat: pos[0], lon: pos[1], blob: p.blob });
    }
    matched.sort((a, b) => a.t - b.t);
    return { matched, unmatched, byGps };
  };

  /**
   * 카메라 시계가 UTC보다 몇 시간 빠른지 사진과 경로에서 알아낸다(사용자가 몰라도 되게).
   * ① GPS가 있는 사진: 트랙에서 300 m 안이면 가장 가까운 점의 시각과 촬영 시각의 차이(0.5시간 단위)에 한 표씩, 가장 많은 값
   * ② GPS가 없으면: -12~+14시간 중 촬영 시각이 트랙 시간 범위(앞뒤 10분)에 가장 많이 들어가는 값, 같으면 기본값에 가까운 쪽
   * ③ 근거가 없으면 기본값(한국 9). 반환 { hours, basis: 'gps' | 'time' | 'default' }
   */
  Core.guessOffsetHours = function (photos, pts, def = 9) {
    if (!pts.length) return { hours: def, basis: 'default' };
    const closer = (a, b) => Math.abs(a - def) < Math.abs(b - def);
    const votes = new Map();
    for (const p of photos) {
      if (p.localTime == null || !p.gps) continue;
      const g = { lat: p.gps[0], lon: p.gps[1] }; let bi = -1, bd = Infinity;
      for (let i = 0; i < pts.length; i++) { const d = Core.distanceM(pts[i], g); if (d < bd) { bd = d; bi = i; } }
      if (bi < 0 || bd > 300) continue;
      const h = Math.round((p.localTime - pts[bi].t) / 1800000) / 2; if (Math.abs(h) > 14) continue;
      votes.set(h, (votes.get(h) || 0) + 1);
    }
    if (votes.size) { let best = null, n = -1; for (const [h, c] of votes) if (c > n || (c === n && closer(h, best))) { best = h; n = c; } return { hours: best, basis: 'gps' }; }
    const t0 = pts[0].t - 600000, t1 = pts[pts.length - 1].t + 600000; let best = def, bestN = 0;
    for (let h = -12; h <= 14; h += 0.5) {
      let n = 0; for (const p of photos) if (p.localTime != null) { const t = p.localTime - h * 3600000; if (t >= t0 && t <= t1) n++; }
      if (n > bestN || (n === bestN && n > 0 && closer(h, best))) { bestN = n; best = h; }
    }
    return bestN > 0 ? { hours: best, basis: 'time' } : { hours: def, basis: 'default' };
  };
  /**
   * 트립에 사진을 놓는다. 기록 구간은 촬영 시각·좌표로(matchPhotos), 거기 맞지 않은 사진은 계획 구간에 좌표만으로 놓는다.
   * 계획 구간의 시각은 예상이라 촬영 시각과 견주지 않는다. 시각을 옮긴 구간은 원래 기록 시각으로 되돌려 견준다. offset은 기록 구간이 없으면 null.
   */
  Core.placePhotos = function (photos, pts, segs, def = 9) {
    const segAt = p => segs && segs.length ? segs[Core.segIndex(segs, p.t)] : {}, real = [], plan = [];
    for (const p of pts) { const g = segAt(p); if (g.plan) plan.push(p); else real.push(g.shift ? { ...p, t: p.t - g.shift, shift: g.shift } : p); }
    const moved = real.some(p => p.shift); if (moved) real.sort((a, b) => a.t - b.t);
    /** 원래 시각 → 옮긴 시각 */
    const back = m => { if (!moved) return m; let q = real[0]; for (const p of real) if (Math.abs(p.t - m.t) < Math.abs(q.t - m.t)) q = p; return { ...m, t: m.t + (q.shift || 0) }; };
    const offset = real.length ? Core.guessOffsetHours(photos, real, def) : null, matched = []; let unmatched = 0, byGps = 0;
    for (const p of photos) {
      let r = real.length ? Core.matchPhotos([p], real, offset.hours) : null, m = r && r.matched.length ? back(r.matched[0]) : null;
      if (!m && plan.length && p.gps) { r = Core.matchPhotos([{ ...p, localTime: null }], plan, 0); m = r.matched[0]; }
      if (m) { matched.push(m); byGps += r.byGps; } else unmatched++;
    }
    return { matched: matched.sort((a, b) => a.t - b.t), unmatched, byGps, offset };
  };
  /** 트랙에서 (lat, lon)에 가장 가까운 점 번호 */
  Core.nearestIndex = function (pts, lat, lon) {
    let best = 0, bd = Infinity; const g = { lat, lon };
    for (let i = 0; i < pts.length; i++) { const d = Core.distanceM(pts[i], g); if (d < bd) { bd = d; best = i; } }
    return best;
  };

  // ---------- 상태머신 ----------
  /**
   * 우선순위: ① 유효한 BYOK 키 + 온라인 → BYOK_3D
   *          ② (사용자가 켠) 무키 3D + 온라인 + 직전 실패 없음 → KEYLESS_3D (키 문제가 있었다면 reason에 그대로 남겨 안내)
   *          ③ 그 외 → 항상 기본 2.5D 폴백
   * opts: { keyless: 사용자가 무키 3D를 켰는가, keylessFailed: 이번 세션에서 무키 3D가 로딩/네트워크로 실패했는가 }
   */
  Core.resolveMap = function (cfg, online, runtimeError = 'NONE', opts = {}) {
    let reason;
    if (!cfg || !cfg.hasKey) reason = 'NO_KEY';
    else if (runtimeError === 'INVALID_KEY' || runtimeError === 'QUOTA_EXCEEDED') reason = runtimeError;
    else if (cfg.status === 'INVALID') reason = 'INVALID_KEY';
    else if (cfg.status === 'QUOTA_EXCEEDED') reason = 'QUOTA_EXCEEDED';
    else if (!online) reason = 'OFFLINE';
    else reason = 'NONE';
    if (reason === 'NONE') return { kind: 'BYOK_3D', mode: 'BYOK_ENHANCED', reason };
    if (opts.keyless) {
      if (!online || opts.keylessFailed) return { kind: 'FALLBACK_25D', mode: 'CORE_LOCAL', reason: 'OFFLINE' };
      return { kind: 'KEYLESS_3D', mode: 'ONLINE_OPEN', reason: reason === 'NO_KEY' ? 'NONE' : reason };
    }
    return { kind: 'FALLBACK_25D', mode: 'CORE_LOCAL', reason };
  };

  Core.resolveAudio = function (sel, probeOk) {
    if (!sel || sel.mode === 'SILENT' || !sel.hasFile) return 'SILENT';
    return probeOk ? 'LOCAL_READY' : 'UNAVAILABLE';
  };

  Core.mapHttpCode = code => code === 200 ? 'VALID' : (code === 401 || code === 403) ? 'INVALID' : code === 429 ? 'QUOTA_EXCEEDED' : 'UNVERIFIED';
  /**
   * 앱 기본 지도 키(앱 BuiltinMapKey와 같은 규칙). b = { token, until:'yyyy-MM-dd' }. 마지막 날 24시(한국 시간)까지 on, 그 뒤 expired.
   * 결과 { state:'none'|'on'|'expired', key, untilText:'2027년 2월 28일', endText:'2027년 3월 1일' }
   */
  Core.builtinKey = function (b, now) {
    const m = b && typeof b.until === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(b.until.trim());
    if (!m || !Core.isAcceptableMapboxToken(b.token)) return { state: 'none' };
    const KST = 9 * 3600000, end = Date.UTC(+m[1], +m[2] - 1, +m[3] + 1) - KST;
    const label = ms => { const d = new Date(ms + KST); return `${d.getUTCFullYear()}년 ${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일`; };
    const r = { untilText: label(end - 1), endText: label(end) };
    return now < end ? { state: 'on', key: b.token, ...r } : { state: 'expired', ...r };
  };
  Core.isAcceptableMapboxToken = k => typeof k === 'string' && k.startsWith('pk.') && k.length >= 20 && !/\s/.test(k);

  // ---------- 직렬화/내보내기 ----------
  Core.writeGpx = function (name, pts) {
    const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="TrekReplay" xmlns="http://www.topografix.com/GPX/1/1">\n<trk><name>' + esc(name) + '</name><trkseg>\n' +
      pts.map(p => `<trkpt lat="${p.lat}" lon="${p.lon}">${p.ele != null ? `<ele>${p.ele}</ele>` : ''}<time>${new Date(p.t).toISOString()}</time></trkpt>`).join('\n') +
      '\n</trkseg></trk></gpx>\n';
  };

  // ---------- 녹화 계획 ----------
  Core.recordingOptions = function (o = {}) {
    const fps = Math.min(30, Math.max(24, o.fps ?? 30)), durationSec = Math.min(180, Math.max(5, o.durationSec ?? 30));
    return { fps, durationSec, totalFrames: fps * durationSec };
  };

  // ---------- ZIP(무압축) ----------
  const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = u8 => { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = crcTable[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  Core.zipStore = function (files) { // files: [{name, data:Uint8Array}]
    const enc = new TextEncoder(), parts = [], central = []; let offset = 0;
    for (const f of files) {
      const name = enc.encode(f.name), crc = crc32(f.data), size = f.data.length;
      const h = new DataView(new ArrayBuffer(30)); h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);
      h.setUint32(14, crc, true); h.setUint32(18, size, true); h.setUint32(22, size, true); h.setUint16(26, name.length, true);
      parts.push(new Uint8Array(h.buffer), name, f.data);
      const c = new DataView(new ArrayBuffer(46)); c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
      c.setUint32(16, crc, true); c.setUint32(20, size, true); c.setUint32(24, size, true); c.setUint16(28, name.length, true); c.setUint32(42, offset, true);
      central.push(new Uint8Array(c.buffer), name);
      offset += 30 + name.length + size;
    }
    const cenSize = central.reduce((s, a) => s + a.length, 0);
    const end = new DataView(new ArrayBuffer(22)); end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, cenSize, true); end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
  };

  /** 사진 무리 나누기: 경로 순서대로 놓인 사진에서 앞 사진과 찍은 시각이 gapMs(기본 10분)보다 벌어지면 새 무리. items: [{t}] → [[번호…], …] */
  // ----- 구간 속도 색(재생 화면 고도 그래프·진행 표시줄의 지나온 구간) -----
  /** 이동 유형별 평지 기본 속도(km/h). 걷기 계열·자전거는 경사 보정, 탈것은 보정 없음 */
  Core.BASE_KMH = { walk: 5, trek: 4, run: 10, bike: 18, ski: 20, moto: 40, car: 50, plane: 500 };
  Core.SLOPE_TYPES = ['walk', 'trek', 'run', 'bike'];
  /** 판정 색: 빨강 / 주황 / 연주황 / 평균 노랑 / 빠름 초록 / 아주 빠름 하늘색, 멈춤 회색 */
  Core.SPEED_COLORS = ['#E24B4A', '#D85A30', '#F0997B', '#FAC775', '#639922', '#85B7EB'];
  Core.STOP_COLOR = '#878787';
  /** Tobler 걷기 공식의 경사 배율(평지=1). grade = 오르내린 높이 / 수평 거리 */
  Core.toblerFactor = grade => Math.exp(-3.5 * Math.abs(grade + 0.05)) / Math.exp(-3.5 * 0.05);
  /** 실제 ÷ 기대 속도 비율 → 색 번호(0~5): <30% / 30~50 / 50~70 / 70~115 / 115~150 / >150% */
  Core.speedClass = r => r < 0.3 ? 0 : r < 0.5 ? 1 : r < 0.7 ? 2 : r <= 1.15 ? 3 : r <= 1.5 ? 4 : 5;
  /** 이동 유형을 안 골랐을 때: 트립 전체가 1km당 50m 넘게 오르면 산악(트레킹), 아니면 평지(걷기) */
  Core.autoPaceType = (points, segs) => { const km = Core.movingDistM(points, segs) / 1000; return km > 0 && Core.elevationGain(points) / km > 50 ? 'trek' : 'walk'; };
  /** 유형 이름 → 기준 유형(고르지 않음·모르는 값은 자동) */
  const paceType = (k, auto) => Core.BASE_KMH[k] ? k : auto;
  /**
   * 점 i → i+1 구간마다 색. 구간 앞뒤 30초(같은 기록 구간 안)를 묶어 속도와 경사를 잰다(GPS 흔들림 완화).
   * 1 km/h 미만은 멈춤(쉼) 회색, 기록 없이 건너뛴 곳(이어 붙인 구간 사이)도 회색.
   * fallback: 구간 정보가 없을 때의 이동 유형(재생 설정 값). 'dot'(아이콘 없음) 등은 자동 판정.
   */
  Core.speedColors = function (points, segs, fallback, winMs = 30000) {
    const n = points.length; if (n < 2) return [];
    const auto = Core.autoPaceType(points, segs), cum = Core.cumDistM(points), out = new Array(n - 1);
    const sec = points.map(p => Core.segIndex(segs, p.t)), multi = !!(segs && segs.length > 1);
    for (let i = 0; i < n - 1; i++) {
      if (multi && sec[i] !== sec[i + 1]) { out[i] = Core.STOP_COLOR; continue; }
      let a = i, b = i + 1;
      while (a > 0 && sec[a - 1] === sec[i] && points[i].t - points[a - 1].t <= winMs) a--;
      while (b < n - 1 && sec[b + 1] === sec[i] && points[b + 1].t - points[i + 1].t <= winMs) b++;
      const d = cum[b] - cum[a], dt = (points[b].t - points[a].t) / 3600000;
      if (!(dt > 0)) { out[i] = i ? out[i - 1] : Core.STOP_COLOR; continue; }
      const kmh = d / 1000 / dt; if (kmh < 1) { out[i] = Core.STOP_COLOR; continue; }
      const type = paceType(multi || (segs && segs.length) ? (segs[sec[i]] || segs[0]).type : fallback, auto);
      const ea = points[a].ele, eb = points[b].ele, grade = d > 1 && ea != null && eb != null ? Math.max(-0.5, Math.min(0.5, (eb - ea) / d)) : 0;
      const expect = Core.BASE_KMH[type] * (Core.SLOPE_TYPES.includes(type) ? Core.toblerFactor(grade) : 1);
      out[i] = Core.SPEED_COLORS[Core.speedClass(kmh / expect)];
    }
    return out;
  };
  /** 같은 색이 이어진 구간 묶음: [{ a: 시작 점, b: 끝 점, c: 색 }] */
  Core.colorRuns = cols => { const r = []; cols.forEach((c, i) => { const l = r[r.length - 1]; if (l && l.c === c) l.b = i + 1; else r.push({ a: i, b: i + 1, c }); }); return r; };

  // 트립 제목 정리(앱 cleanTripName과 같음): 줄바꿈·연속 공백은 한 칸, 앞뒤 공백 제거, 100자까지. 비면 null
  Core.cleanTripName = s => { const v = String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, 100).trim(); return v || null; };

  Core.groupPhotosByTime = function (items, gapMs = 10 * 60000) {
    const out = []; let prev = null;
    items.forEach((x, k) => { if (prev == null || !(Math.abs(x.t - prev) <= gapMs)) out.push([]); out[out.length - 1].push(k); prev = x.t; });
    return out;
  };

  /** zip 읽기(중앙 디렉터리 기준). 무압축(0)과 deflate(8, 브라우저 DecompressionStream) 지원. [{name, data:Uint8Array}] */
  Core.zipRead = async function (buf) {
    const u8 = new Uint8Array(buf), dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), dec = new TextDecoder();
    let eo = -1; for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eo = i; break; }
    if (eo < 0) throw new Error('zip 파일이 아닙니다.');
    const n = dv.getUint16(eo + 10, true); let p = dv.getUint32(eo + 16, true); const out = [];
    for (let k = 0; k < n; k++) {
      if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('zip 파일이 손상되었습니다.');
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true), lo = dv.getUint32(p + 42, true);
      const name = dec.decode(u8.subarray(p + 46, p + 46 + nl)); p += 46 + nl + xl + cl;
      const start = lo + 30 + dv.getUint16(lo + 26, true) + dv.getUint16(lo + 28, true), raw = u8.subarray(start, start + csize);
      if (name.endsWith('/')) continue;
      let data;
      if (method === 0) data = raw.slice();
      else if (method === 8 && typeof DecompressionStream !== 'undefined') data = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
      else throw new Error('이 브라우저에서 읽을 수 없는 zip 형식입니다.');
      out.push({ name, data });
    }
    return out;
  };

  // ---------- 트립 백업(앱과 같은 형식: backup.json + photos/) ----------
  Core.BACKUP_FORMAT = 'myfootprint-backup';
  Core.backupSafeName = n => typeof n === 'string' && n.startsWith('photos/') && n.length >= 8 && n.length <= 200 && !n.includes('..') && !n.includes('\\') && n.split('/').length === 2;
  Core.backupEncode = (trips, createdAt) => JSON.stringify({ format: Core.BACKUP_FORMAT, version: 1, createdAt, trips: trips.map(t => ({
    name: t.name, createdAt: t.createdAt, points: t.points.map(p => [p.t, p.lat, p.lon, p.ele == null ? null : p.ele]),
    photos: t.photos.map(p => ({ t: p.t, lat: p.lat, lon: p.lon, file: p.file })), segs: t.segs || null })) });
  /** 형식이 다르면 Error. 깨진 점·위험한 사진 이름은 건너뛴다 */
  Core.backupDecode = function (json) {
    let r; try { r = JSON.parse(json); } catch { throw new Error('백업 파일이 아닙니다.'); }
    if (!r || r.format !== Core.BACKUP_FORMAT) throw new Error('백업 파일이 아닙니다.');
    if (!(r.version >= 1 && r.version <= 1)) throw new Error('이 앱보다 새 버전에서 만든 백업입니다. 새로 고침해 주세요.');
    const num = v => typeof v === 'number' && isFinite(v);
    return (Array.isArray(r.trips) ? r.trips.slice(0, 2000) : []).map(t => {
      const points = (Array.isArray(t.points) ? t.points : []).filter(p => Array.isArray(p) && num(p[0]) && num(p[1]) && num(p[2]) && Math.abs(p[1]) <= 90 && Math.abs(p[2]) <= 180)
        .map(p => ({ t: p[0], lat: p[1], lon: p[2], ele: num(p[3]) ? p[3] : null }));
      const photos = (Array.isArray(t.photos) ? t.photos : []).filter(p => p && num(p.lat) && num(p.lon) && Core.backupSafeName(p.file)).map(p => ({ t: num(p.t) ? p.t : 0, lat: p.lat, lon: p.lon, file: p.file }));
      const segs = Array.isArray(t.segs) ? t.segs.slice(0, 200).filter(s => s && num(s.t)).map(Core.cleanSeg) : null;
      return { name: String(t.name || '').trim().slice(0, 200) || '트립', createdAt: num(t.createdAt) ? t.createdAt : Date.now(), points, photos, segs: segs && segs.length ? segs : null };
    }).filter(t => t.points.length);
  };

  root.Core = Core;
})(typeof window !== 'undefined' ? window : globalThis);
