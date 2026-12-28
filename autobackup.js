'use strict';
/**
 * 폴더 자동 백업(웹). 앱 AutoBackup.kt·BackupLayout.kt와 같은 폴더 구조·파일 형식이라 폰과 PC 사이에 폴더째 옮겨 쓸 수 있다.
 *
 * <고른 폴더>/MyFootPrint/
 *   <이메일>/                        아이디마다 하나(소문자, 폴더에 못 쓰는 글자는 _). 예전 acct-<해시 16자> 폴더는 처음 백업할 때 이쪽으로 옮긴다
 *     account.json                     가린 이메일, 비밀번호 키값으로 암호화한 Mapbox 키
 *     t-<만든 시각>-<첫 점 시각>/       트립마다 하나
 *       trip.json  track.gpx  photos/<이름>.mfp(재생·영상용으로 줄인 JPEG, 사진 확장자를 쓰지 않음)
 *
 * 브라우저는 사용자가 고른 폴더에만 쓸 수 있다(File System Access API, 크롬·엣지). 밖으로 보내지 않는다.
 */
const BkLayout = (() => {
  const enc = new TextEncoder();
  const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
  const sha = async s => hex(await crypto.subtle.digest('SHA-256', typeof s === 'string' ? enc.encode(s) : s));
  const b64 = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
  const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const L = {
    ROOT: 'MyFootPrint', ACCOUNT_JSON: 'account.json', TRIP_JSON: 'trip.json', TRACK_GPX: 'track.gpx', PHOTO_EXT: '.mfp', ACCT_FORMAT: 'myfootprint-account',
    sha, hex,
    acctFolder: async e => String(e).trim().toLowerCase().replace(/[^a-z0-9._@+-]/g, '_').slice(0, 120).replace(/^\.+|\.+$/g, '') || '_',
    legacyAcctFolder: async e => 'acct-' + (await sha('MyFootPrint-acct-v1:' + String(e).trim().toLowerCase())).slice(0, 16), // 예전 폴더 이름(이메일 해시)
    isAcctFolder: n => /^[A-Za-z0-9._@+-]{1,120}$/.test(n) && !n.startsWith('.'), // 아이디 폴더 이름 꼴(실제로는 account.json 이 있는지도 본다)
    tripFolder: (createdAt, startMs) => `t-${createdAt}-${startMs}`,
    isTripFolder: n => /^t-\d{1,15}-\d{1,15}$/.test(n),
    maskEmail(email) { const e = String(email).trim().toLowerCase(), at = e.indexOf('@'); return at <= 0 ? '***' : e.slice(0, Math.min(2, at)) + '***' + e.slice(at); },
    /** 사진의 백업 이름(확장자 없음). 되살린 사진은 원래 이름(bk)을 그대로 쓰고, 아니면 사진 정보의 해시 */
    async photoBase(p) { return typeof p.bk === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(p.bk) ? p.bk : (await sha(`${p.name}|${p.t}|${p.lat}|${p.lon}|${p.blob ? p.blob.size : 0}`)).slice(0, 20); },
    photoPath: base => `photos/${base}.mfp`,
    baseOf: path => { const m = /^photos\/([A-Za-z0-9_-]{1,64})\.mfp$/.exec(path); return m ? m[1] : null; },
    tripJson: (t, photos) => Core.backupEncode([{ name: t.name, createdAt: t.createdAt, points: t.points, photos, segs: t.segs }], t.createdAt),
    // ---------- Mapbox 키: 키값(kv)으로 만든 AES-GCM 키로 암호화(앱과 같은 계산). kv는 백업에 넣지 않는다 ----------
    async aesRaw(kv) { const mk = await crypto.subtle.importKey('raw', enc.encode(kv), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); return new Uint8Array(await crypto.subtle.sign('HMAC', mk, enc.encode('MyFootPrint-mapbox-backup-v1'))); },
    async aesKey(kv) { return crypto.subtle.importKey('raw', await L.aesRaw(kv), 'AES-GCM', false, ['encrypt', 'decrypt']); },
    async encryptKey(kv, plain) { const iv = crypto.getRandomValues(new Uint8Array(12)); const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await L.aesKey(kv), enc.encode(plain))); return { v: 1, iv: b64(iv), ct: b64(ct) }; },
    async decryptKey(kv, blob) { try { return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(blob.iv) }, await L.aesKey(kv), unb64(blob.ct))); } catch { return null; } },
    keyHash: async (kv, plain) => (await sha(`MyFootPrint-keyhash-v1:${kv}:${plain}`)).slice(0, 32),
    accountJson: (masked, key, keyStatus, keyHash) => JSON.stringify({ format: L.ACCT_FORMAT, version: 1, email: masked, key: key || null, keyStatus: keyStatus || null, keyHash: keyHash || null }),
    readAccount(json) {
      try { const o = JSON.parse(json); if (!o || o.format !== L.ACCT_FORMAT) return null; const s = k => typeof o[k] === 'string' && o[k] ? o[k] : null;
        return { masked: typeof o.email === 'string' ? o.email : '***', key: o.key && typeof o.key.iv === 'string' && typeof o.key.ct === 'string' ? o.key : null, keyStatus: s('keyStatus'), keyHash: s('keyHash') }; } catch { return null; }
    },
  };
  return L;
})();

/** 폴더 읽기·쓰기. root 는 MyFootPrint 폴더의 FileSystemDirectoryHandle */
const FolderSync = (() => {
  const written = new Map(); // 'acct/path' → 이번에 쓴 글(같으면 다시 쓰지 않음)
  let lock = Promise.resolve();
  const run = fn => { const p = lock.then(fn); lock = p.catch(() => { }); return p; };
  async function walk(d, prefix, depth, m) {
    for await (const [n, h] of d.entries()) {
      if (h.kind === 'directory') { if (depth < 3) await walk(h, prefix + n + '/', depth + 1, m); }
      else m.set(prefix + n, { h, parent: d, name: n });
    }
    return m;
  }
  async function subFile(dir, name) { try { return await dir.getFileHandle(name); } catch { return null; } }
  async function subDir(root, name, create) { try { return await root.getDirectoryHandle(name, { create }); } catch { return null; } }
  async function dirFor(acctDir, dirPart) { let cur = acctDir; for (const seg of dirPart.split('/').filter(Boolean)) cur = await cur.getDirectoryHandle(seg, { create: true }); return cur; }
  async function write(acctDir, path, data, ex) {
    const i = path.lastIndexOf('/'), fh = ex ? ex.h : await (await dirFor(acctDir, i < 0 ? '' : path.slice(0, i))).getFileHandle(path.slice(i + 1), { create: true });
    const w = await fh.createWritable();
    try { await w.write(data); await w.close(); } catch (e) { try { await w.abort(); } catch { } throw e; }
  }
  const readText = async ex => { try { return await (await ex.h.getFile()).text(); } catch { return null; } };

  /** 고른 폴더 → MyFootPrint 폴더(고른 폴더가 MyFootPrint 이거나 그 위, 또는 아이디 폴더가 든 폴더여도 된다) */
  async function resolveRoot(picked) {
    if (picked.name === BkLayout.ROOT) return picked;
    const sub = await subDir(picked, BkLayout.ROOT, false); if (sub) return sub;
    for await (const [n, h] of picked.entries()) if (h.kind === 'directory' && BkLayout.isAcctFolder(n) && await subFile(h, BkLayout.ACCOUNT_JSON)) return picked;
    return picked.getDirectoryHandle(BkLayout.ROOT, { create: true });
  }

  /** 사진을 재생·영상용 크기(긴 변 1920)의 JPEG로. 못 읽으면 원본 그대로 */
  async function photoBytes(blob) {
    try {
      const bm = await createImageBitmap(blob, { imageOrientation: 'from-image' }), s = Math.min(1, 1920 / Math.max(bm.width, bm.height));
      if (s >= 1 && blob.type === 'image/jpeg') { bm.close(); return new Uint8Array(await blob.arrayBuffer()); }
      const c = new OffscreenCanvas(Math.max(1, Math.round(bm.width * s)), Math.max(1, Math.round(bm.height * s)));
      c.getContext('2d').drawImage(bm, 0, 0, c.width, c.height); bm.close();
      return new Uint8Array(await (await c.convertToBlob({ type: 'image/jpeg', quality: 0.88 })).arrayBuffer());
    } catch { return new Uint8Array(await blob.arrayBuffer()); }
  }

  /** 이 아이디의 트립·사진·키를 폴더에 맞춘다. 바뀐 것만 쓰고, 지운 트립의 폴더는 지운다. key: {kv, plain, status} | null */
  const sync = (root, owner, trips, key) => run(async () => {
    const acct = await BkLayout.acctFolder(owner), acctDir = await root.getDirectoryHandle(acct, { create: true });
    // 예전 폴더(acct-해시)가 있으면 없는 파일만 이메일 폴더로 복사한 뒤 지운다(하나라도 못 읽으면 예전 폴더는 그대로 둔다)
    const legacyName = await BkLayout.legacyAcctFolder(owner), legacyDir = legacyName === acct ? null : await subDir(root, legacyName, false);
    if (legacyDir) {
      try {
        const cur = await walk(acctDir, '', 1, new Map()), old = await walk(legacyDir, '', 1, new Map());
        for (const [path, ex] of old) if (!cur.has(path)) await write(acctDir, path, new Uint8Array(await (await ex.h.getFile()).arrayBuffer()));
        await root.removeEntry(legacyName, { recursive: true });
      } catch (e) { console.warn('legacy backup migrate failed', e && e.name); }
    }
    const have = await walk(acctDir, '', 1, new Map()), keep = new Set(); let wrote = 0;
    const putText = async (path, text) => {
      keep.add(path); const k = acct + '/' + path, ex = have.get(path);
      if (ex && written.get(k) === text) return;
      if (ex && !written.has(k) && (await readText(ex)) === text) { written.set(k, text); return; }
      await write(acctDir, path, text, ex); written.set(k, text); wrote++;
    };
    let nTrips = 0;
    for (const t of trips) {
      if (!t.points || !t.points.length) continue;
      const folder = BkLayout.tripFolder(t.createdAt, t.points[0].t), photos = [];
      for (const p of t.photos || []) {
        if (!p.blob) continue;
        const path = folder + '/' + BkLayout.photoPath(await BkLayout.photoBase(p));
        if (!have.has(path) && !keep.has(path)) { await write(acctDir, path, await photoBytes(p.blob)); wrote++; }
        keep.add(path); photos.push({ t: p.t, lat: p.lat, lon: p.lon, file: path.slice(folder.length + 1) });
      }
      const gpx = folder + '/' + BkLayout.TRACK_GPX;
      if (!have.has(gpx)) { await write(acctDir, gpx, Core.writeGpx(t.name, t.points)); wrote++; }
      keep.add(gpx);
      await putText(folder + '/' + BkLayout.TRIP_JSON, BkLayout.tripJson(t, photos)); nTrips++;
    }
    // 계정 정보: 키가 그대로면 예전 암호문을 그대로 둔다
    const oldEx = have.get(BkLayout.ACCOUNT_JSON), old = oldEx ? BkLayout.readAccount(await readText(oldEx)) : null;
    const kh = key && key.plain ? await BkLayout.keyHash(key.kv, key.plain) : null;
    const blob = !kh ? null : old && old.keyHash === kh && old.key ? old.key : await BkLayout.encryptKey(key.kv, key.plain);
    await putText(BkLayout.ACCOUNT_JSON, BkLayout.accountJson(BkLayout.maskEmail(owner), blob, kh ? key.status : null, kh));
    // 지운 트립·사진
    const keptTops = new Set([...keep].map(p => p.split('/')[0])), drop = new Set();
    for (const [path, ex] of have) {
      if (keep.has(path)) continue;
      const top = path.split('/')[0]; written.delete(acct + '/' + path);
      if (BkLayout.isTripFolder(top) && !keptTops.has(top)) drop.add(top); else { try { await ex.parent.removeEntry(ex.name); } catch { } }
    }
    for (const d of drop) { try { await acctDir.removeEntry(d, { recursive: true }); } catch { } }
    return { wrote, trips: nTrips };
  });

  /** 폴더의 이 아이디 트립 중 haveFolders(이 기기에 있는 트립 폴더 이름)에 없는 것을 읽어 온다 */
  const restore = (root, owner, haveFolders, kv) => run(async () => {
    const out = { trips: [], photos: 0, missing: 0, key: null, keyStatus: null, keyFailed: false };
    const acctDir = (await subDir(root, await BkLayout.acctFolder(owner), false)) || (await subDir(root, await BkLayout.legacyAcctFolder(owner), false)); if (!acctDir) return out; // 예전 폴더만 있으면 그쪽에서 되살린다
    const have = await walk(acctDir, '', 1, new Map());
    const folders = [...new Set([...have.keys()].map(p => p.split('/')[0]).filter(BkLayout.isTripFolder))].sort();
    for (const folder of folders) {
      if (haveFolders.has(folder)) continue;
      const tj = have.get(folder + '/' + BkLayout.TRIP_JSON); if (!tj) continue;
      let t; try { t = Core.backupDecode(await readText(tj))[0]; } catch { continue; } if (!t) continue;
      const photos = [];
      for (const p of t.photos) {
        const base = BkLayout.baseOf(p.file), ex = have.get(folder + '/' + p.file);
        if (!base || !ex) { out.missing++; continue; }
        try { photos.push({ name: '사진 ' + (photos.length + 1) + '.jpg', t: p.t, lat: p.lat, lon: p.lon, bk: base, blob: new Blob([await (await ex.h.getFile()).arrayBuffer()], { type: 'image/jpeg' }) }); } catch { out.missing++; }
      }
      photos.sort((a, b) => a.t - b.t);
      out.trips.push({ ...t, photos }); out.photos += photos.length; haveFolders.add(folder);
    }
    const accEx = have.get(BkLayout.ACCOUNT_JSON), acc = accEx ? BkLayout.readAccount(await readText(accEx)) : null;
    if (acc && acc.key) { out.key = kv ? await BkLayout.decryptKey(kv, acc.key) : null; out.keyFailed = !out.key; out.keyStatus = acc.keyStatus; }
    written.clear();
    return out;
  });

  /** 내 아이디가 아닌 백업 목록 */
  const otherAccounts = (root, owner) => run(async () => {
    const mine = await BkLayout.acctFolder(owner), legacy = await BkLayout.legacyAcctFolder(owner), list = [];
    for await (const [n, h] of root.entries()) {
      if (h.kind !== 'directory' || !BkLayout.isAcctFolder(n) || n === mine || n === legacy) continue;
      const files = await walk(h, '', 1, new Map()), acc = files.get(BkLayout.ACCOUNT_JSON); if (!acc) continue; // 아이디 폴더가 아님
      const masked = (acc && (BkLayout.readAccount(await readText(acc)) || {}).masked) || '알 수 없는 아이디';
      list.push({ acct: n, masked, trips: [...files.keys()].filter(p => p.endsWith('/' + BkLayout.TRIP_JSON)).length });
    }
    return list.sort((a, b) => a.masked.localeCompare(b.masked));
  });

  /** 한 아이디의 백업 폴더를 통째로 지운다 */
  const deleteAccount = (root, acct) => run(async () => {
    if (!BkLayout.isAcctFolder(acct)) return;
    try { await root.removeEntry(acct, { recursive: true }); } catch (e) { if (e && e.name !== 'NotFoundError') throw e; }
    for (const k of [...written.keys()]) if (k.startsWith(acct + '/')) written.delete(k);
  });

  return { resolveRoot, sync, restore, otherAccounts, deleteAccount, photoBytes, reset: () => written.clear() };
})();
