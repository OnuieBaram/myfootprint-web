'use strict';
/* 좌표 → 국가(기기 안에서만 계산, 좌표를 밖으로 보내지 않음). 경계 데이터: Natural Earth(공개 도메인)을 단순화한 geo-data.js
 * 좌표는 0.01도 단위 정수, 한 폴리곤 = [dx,dy,dx,dy…](앞 점과의 차이) */
const Geo = (() => {
  let polys = null;
  const load = () => {
    if (polys) return polys; polys = [];
    const d = window.GEO_DATA || {};
    for (const cc in d) for (const arr of d[cc]) {
      const xs = new Float32Array(arr.length / 2), ys = new Float32Array(arr.length / 2); let x = 0, y = 0, x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
      for (let i = 0; i < xs.length; i++) { x += arr[2 * i]; y += arr[2 * i + 1]; xs[i] = x / 100; ys[i] = y / 100; if (xs[i] < x0) x0 = xs[i]; if (xs[i] > x1) x1 = xs[i]; if (ys[i] < y0) y0 = ys[i]; if (ys[i] > y1) y1 = ys[i]; }
      polys.push({ cc, xs, ys, x0, x1, y0, y1 });
    }
    return polys;
  };
  const inside = (p, lon, lat) => { let c = false; const { xs, ys } = p; for (let i = 0, j = xs.length - 1; i < xs.length; j = i++) if ((ys[i] > lat) !== (ys[j] > lat) && lon < (xs[j] - xs[i]) * (lat - ys[i]) / (ys[j] - ys[i]) + xs[i]) c = !c; return c; };
  /** 점이 든 나라(해안·단순화 오차는 가까운 나라로 보정, 먼 바다·공중은 null) */
  const cc = (lat, lon) => {
    const P = load(); if (!P.length || !isFinite(lat) || !isFinite(lon)) return null;
    for (const p of P) if (lon >= p.x0 && lon <= p.x1 && lat >= p.y0 && lat <= p.y1 && inside(p, lon, lat)) return p.cc;
    let best = null, bd = 0.3 * 0.3; const k = Math.cos(lat * Math.PI / 180);
    for (const p of P) { if (lon < p.x0 - .3 || lon > p.x1 + .3 || lat < p.y0 - .3 || lat > p.y1 + .3) continue;
      for (let i = 0; i < p.xs.length; i++) { const dx = (p.xs[i] - lon) * k, dy = p.ys[i] - lat, d = dx * dx + dy * dy; if (d < bd) { bd = d; best = p.cc; } } }
    return best;
  };
  const flag = c => c && c.length === 2 ? String.fromCodePoint(...[...c].map(ch => 127397 + ch.charCodeAt(0))) : '';
  const cache = new Map();
  /** 트립이 지난 나라 국기(시작·각 구간의 시작·끝, 겹치지 않게 최대 3개) */
  const flagsOf = t => {
    const key = t.id + ':' + t.points.length + ':' + (t.segs ? t.segs.length : 0); if (cache.has(key)) return cache.get(key);
    const P = t.points || [], at = i => P[i] && cc(P[i].lat, P[i].lon), seen = [];
    const idx = [0]; if (t.segs) for (const s of t.segs) { const i = P.findIndex(p => p.t >= s.t); if (i > 0) idx.push(i - 1, i); } idx.push(P.length - 1);
    for (const i of idx) { const c = at(i); if (c && !seen.includes(c)) seen.push(c); if (seen.length >= 3) break; }
    const r = seen.map(c => ({ cc: c, e: flag(c) })); cache.set(key, r); return r;
  };
  return { cc, flag, flagsOf };
})();
