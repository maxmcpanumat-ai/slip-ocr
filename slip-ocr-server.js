// =====================================================================
// 🧾 Slip OCR Server — เซิร์ฟเวอร์อ่านข้อความในรูปสลิป (ฟรี · Tesseract)
// ใช้คู่กับบอตหลัก: บอตส่งรูปสลิปมา -> ตอบข้อความที่อ่านได้ + QR บนสลิปกลับไป
// ตั้งค่าใน Render → Environment:
//   OCR_SECRET = รหัสลับ (ตั้งเอง ยาว ๆ) ต้องตรงกับที่ใส่ในหน้าตั้งค่าตรวจสลิปของบอต
//   (ไม่บังคับ) KEEP_AWAKE=0 ปิดการปลุกตัวเอง · OCR_ENG_PASS=0 ปิดรอบอ่านตัวเลข/อังกฤษ
// =====================================================================
const express = require('express');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { createWorker } = require('tesseract.js');
let jpeg = null, PNG = null, jsQR = null;
try { jpeg = require('jpeg-js'); PNG = require('pngjs').PNG; } catch (e) { console.warn('⚠️ [OCR] ไม่มี jpeg-js/pngjs -> ไม่ขยายรูปก่อนอ่าน'); }
try { jsQR = require('jsqr'); } catch (e) { console.warn('⚠️ [OCR] ไม่มี jsqr -> ไม่อ่าน QR บนสลิป'); }

const PORT = process.env.PORT || 3000;
// เวอร์ชันของไฟล์นี้ (ปุ่ม "ทดสอบการเชื่อมต่อ" ในบอทจะแสดง -> เช็กได้ว่าเซิร์ฟเวอร์ทุกตัว Deploy ตัวเดียวกันแล้ว)
const OCR_VERSION = '2026-12-02';
const OCR_SECRET = String(process.env.OCR_SECRET || '');
const LANGS = (process.env.OCR_LANGS || 'tha+eng').split('+').map(s => s.trim()).filter(Boolean);
const ENG_PASS = process.env.OCR_ENG_PASS !== '0';
const MAX_QUEUE = Number(process.env.OCR_MAX_QUEUE) || 20;
const MAX_BYTES = 10 * 1024 * 1024;
// แรมเกินค่านี้ (MB) -> ปิดแล้วเปิดตัวอ่านใหม่ คืนแรม (Render ฟรีมีแรม 512 MB)
const RECYCLE_MB = Number(process.env.OCR_RECYCLE_MB) || 330;

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '15mb' }));

// ---------- Tesseract (ประหยัดแรม: Render ฟรีมีแรม 512 MB) ----------
// รอบ 1: ไทย+อังกฤษ (ชื่อ / คำว่า จำนวน / วันที่) — เปิดค้างไว้ อ่านได้ทันที
// รอบ 2: อังกฤษอย่างเดียว แบบหาข้อความกระจาย (เลขบัญชี xxx-x-x1234-x / เลขที่รายการ อ่านแม่นกว่า)
//        ใช้เฉพาะเมื่อรอบ 1 อ่านเลขบัญชีไม่ครบ · ปิดตัวอ่านรอบ 1 ก่อน แล้วค่อยเปิดรอบ 2 (ไม่ให้กินแรมพร้อมกัน)
const workerOpts = () => {
  const o = { cachePath: process.env.TESS_CACHE || path.join(os.tmpdir(), 'tess-cache') };
  if (process.env.TESS_LANG_PATH) o.langPath = process.env.TESS_LANG_PATH;
  return o;
};
let mainP = null;
let readyAt = 0;
function getMain() {
  if (!mainP) {
    const t0 = Date.now();
    mainP = (async () => {
      const w = await createWorker(LANGS, 1, workerOpts());
      // ⚡ tessedit_do_invert=0: ไม่ต้องลองอ่านแบบกลับสีทุกบรรทัด (สลิปเป็นตัวหนังสือเข้มบนพื้นสว่าง) -> เร็วขึ้น
      await w.setParameters({ preserve_interword_spaces: '1', tessedit_do_invert: process.env.OCR_INVERT === '1' ? '1' : '0' });
      if (!readyAt) console.log('✅ [OCR] พร้อมใช้งาน (' + LANGS.join('+') + (ENG_PASS ? ' + รอบตัวเลข' : '') + ') ใน ' + (Date.now() - t0) + ' ms');
      readyAt = Date.now();
      return w;
    })().catch(e => { mainP = null; console.error('❌ [OCR] โหลด Tesseract ไม่สำเร็จ:', e.message || e); throw e; });
  }
  return mainP;
}
async function closeMain() {
  const p = mainP;
  mainP = null;
  if (p) { try { await (await p).terminate(); } catch (e) {} }
}
// ⚡ ตัวอ่านรอบ 2 เปิดค้างไว้ใช้ซ้ำ (เดิมเปิด-ปิดทุกครั้ง เสีย CPU โหลดภาษาใหม่ทุกรอบ) · แรมเกินกำหนดค่อยปิดคืนแรม
let engP = null;
function getEng() {
  if (!engP) {
    engP = (async () => {
      const w = await createWorker(['eng'], 1, workerOpts());
      await w.setParameters({ tessedit_pageseg_mode: '11' });
      return w;
    })().catch(e => { engP = null; throw e; });
  }
  return engP;
}
async function closeEng() {
  const p = engP;
  engP = null;
  if (p) { try { await (await p).terminate(); } catch (e) {} }
}
// ⏱️ กันตัวอ่านค้าง: อ่านรูปเดียวนานเกินกำหนด -> ปิดตัวอ่านแล้วเปิดใหม่ (ไม่ให้คิวทั้งหมดค้างตาม)
const RECOG_TIMEOUT = Number(process.env.OCR_JOB_TIMEOUT_MS) || 100000;
async function recognizeSafe(w, img, which, opts, output) {
  let timer;
  try {
    return await Promise.race([opts || output ? w.recognize(img, opts || {}, output) : w.recognize(img), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('OCR_STUCK')), RECOG_TIMEOUT); })]);
  } catch (e) {
    if (e && e.message === 'OCR_STUCK') {
      console.error('⏱️ [OCR] ตัวอ่าน' + (which === 'eng' ? 'รอบ 2' : '') + 'ค้างเกิน ' + Math.round(RECOG_TIMEOUT / 1000) + ' วิ -> เปิดใหม่');
      if (which === 'eng') await closeEng(); else await closeMain();
    }
    throw e;
  } finally { clearTimeout(timer); }
}
async function engPass(img) {
  const w = await getEng();
  return String((await recognizeSafe(w, img, 'eng')).data.text || '');
}
// รอบ 2 + ตำแหน่งคำ (tsv) -> ใช้หาตำแหน่งยอดเงินเพื่ออ่านซ้ำ (ข้อความที่ได้เหมือน engPass ทุกตัวอักษร)
async function engPassFull(img) {
  const w = await getEng();
  const r = await recognizeSafe(w, img, 'eng', {}, { text: true, tsv: true });
  return { text: String(r.data.text || ''), tsv: String(r.data.tsv || '') };
}
// ---------- 💰 อ่านยอดเงินซ้ำ (กันอ่านยอดผิด เช่น 2,100.00 -> 27,100.00) ----------
// สลิปบางแบบ (MyMo/ออมสิน) ตัวอ่านไทยข้ามยอดตัวใหญ่ไป ยอดจึงมาจากรอบ 2 อย่างเดียว
// -> หาตำแหน่งยอดเงินที่รอบ 2 อ่านได้ แล้วอ่านเฉพาะกรอบนั้นอีก 2 ครั้ง (ตัวอ่านไทย + ตัวอ่านรอบ 2)
//    บอทจะเทียบ: อ่านได้ไม่ตรงกัน -> ให้แอดมินตรวจ (ไม่ตอบว่าผ่านด้วยยอดที่อาจผิด)
const MONEY_TOKEN = /^(\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/;
function moneyFromText(t) {
  const m = String(t || '').replace(/(\d),\s(\d{3})/g, '$1,$2').match(/(?<![\d.,])(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})(?!\d)/);
  return m ? parseFloat(m[1].replace(/,/g, '') + '.' + m[2]) : null;
}
async function checkAmounts(img, tsv) {
  const words = String(tsv || '').split('\n').map(l => l.split('\t')).filter(c => c[0] === '5' && c[11] && c[11].trim());
  const lines = new Map();
  for (const c of words) {
    const k = c[2] + '/' + c[3] + '/' + c[4];
    if (!lines.has(k)) lines.set(k, []);
    lines.get(k).push({ l: +c[6], t: +c[7], w: +c[8], h: +c[9], s: c[11].trim() });
  }
  const found = [];
  for (const ws of lines.values()) {
    for (let a = 0; a < ws.length; a++) for (let b = a; b < Math.min(ws.length, a + 3); b++) {
      const part = ws.slice(a, b + 1), s = part.map(x => x.s).join('');
      if (!MONEY_TOKEN.test(s)) continue;
      const v = parseFloat(s.replace(/,/g, ''));
      if (!(v > 0) || found.some(f => f.v === v)) continue;
      const L = Math.min(...part.map(x => x.l)), T = Math.min(...part.map(x => x.t));
      const R = Math.max(...part.map(x => x.l + x.w)), B = Math.max(...part.map(x => x.t + x.h));
      const pad = Math.max(4, Math.round((B - T) * 0.35));
      found.push({ v, eng: s, rect: { left: Math.max(0, L - pad), top: Math.max(0, T - pad), width: R - L + 2 * pad, height: B - T + 2 * pad } });
    }
  }
  const out = [];
  for (const f of found.slice(0, 4)) {
    let th = null, en = null;
    try { th = moneyFromText((await recognizeSafe(await getMain(), img, 'main', { rectangle: f.rect })).data.text); } catch (e) {}
    try { en = moneyFromText((await recognizeSafe(await getEng(), img, 'eng', { rectangle: f.rect })).data.text); } catch (e) {}
    out.push({ v: f.v, eng: f.eng, th, en });
  }
  return out;
}
// รอบ 1 อ่านเลขบัญชีที่ปิดบางหลักได้ครบ 2 เลข (ผู้โอน + ผู้รับ) แล้ว -> ไม่ต้องอ่านรอบ 2
// คำที่พบในสลิปโอนเงิน (ครอบคลุมคำที่บอทใช้ตัดสินว่า "ดูเหมือนสลิป" ทั้งหมด)
// ไม่มีคำเหล่านี้เลย + ไม่มีตัวเลขแบบยอดเงิน = ไม่ใช่สลิป (รูปพระ / รูปสินค้า / ที่อยู่ / แชท)
const SLIP_WORDS = /โอน|สำเร็จ|สําเร็จ|จำนวน|จํานวน|ยอดเงิน|บาท|THB|ธนาคาร|ธ\.|รายการ|อ้างอิง|ธรรมเนียม|ผู้รับ|ไปยัง|ไปที่|ชำระ|ชําระ|พร้อมเพย์|เป๋าตัง|กสิกร|ไทยพาณิชย์|กรุงไทย|กรุงเทพ|กรุงศรี|ทีทีบี|ทหารไทย|ออมสิน|อาคารสงเคราะห์|ยูโอบี|ซีไอเอ็มบี|เกียรตินาคิน|แลนด์|ทิสโก้|Bank|Transfer|Success|Amount|Ref|PromptPay|K\s*PLUS|K\+|SCB|Krungthai|Krungsri|ttb|GSB|BAAC|UOB|TISCO|CIMB|KKP|kbank|MyMo|Wallet|Paotang/i;
const MONEY_LIKE = /\d[\d,]*\s?[.,]\s?\d{2}(?!\d)|\d\s*(um|vm|ym|uw|wm|un|wn)(?![a-z])/i;
function looksLikeSlipText(t) {
  const x = String(t || '').replace(/ํา/g, 'ำ');
  return SLIP_WORDS.test(x) || MONEY_LIKE.test(x);
}
function needEngPass(text) {
  // ข้อความไม่มีคำที่พบในสลิปเลย -> ไม่ต้องอ่านรอบ 2 (ประหยัด ~5-7 วิ บน Render ฟรี)
  if (!SLIP_WORDS.test(String(text || '').replace(/ํา/g, 'ำ'))) return false;
  const acc = (String(text || '').match(/(?<![A-Za-z0-9])[xX*%\d](?:[xX*%\d\- ]{5,20})[xX*%\d](?![A-Za-z0-9])/g) || [])
    .filter(x => (x.match(/\d/g) || []).length >= 3 && /[xX*%]/.test(x) && x.replace(/[^0-9xX*%]/g, '').length >= 9);
  // บัญชีผู้รับแบบสั้นหลังคำว่า ไปยัง (SCB: "x-0129") ถือว่าอ่านได้แล้ว
  const shortTo = /(ไปยัง|ไปที่)[\s\S]{0,120}?(?<![A-Za-z0-9])[xX*%]{1,8}-?\d{4}(?!\d)/.test(String(text || ''));
  if (new Set(acc.map(a => a.replace(/[^0-9]/g, ''))).size < 2 && !shortTo) return true;
  // ไม่เจอยอดเงิน (x.xx ที่มากกว่า 0 · ค่าธรรมเนียม 0.00 ไม่นับ) -> อ่านรอบ 2 ช่วยหายอด
  // ไม่นับบรรทัดวันเวลา (เช่น "4 พ.ย. 69, 07:20 น.") · ยอดเงินต้องมีจุดทศนิยม (x.xx)
  const money = [];
  for (const l of String(text || '').split('\n')) {
    if (/\d{1,2}:\d{2}/.test(l) && !/บาท|THB|฿/i.test(l)) continue;
    if (/ค่าธรรมเนียม|ธรรมเนียม/.test(l)) continue;
    for (const x of l.match(/\d[\d,]*\s?\.\s?\d\d(?!\d)/g) || []) money.push(parseFloat(x.replace(/[\s,]/g, '')));
  }
  return !money.some(v => v > 0);
}
// ---------- 🔎 เช็กว่าเลขที่รายการใน QR ปรากฏในข้อความที่อ่านได้ไหม (เหมือนที่บอทใช้ตัดสิน) ----------
// รูปเล็ก/ถูกบีบอัด ตัวอ่านภาษาไทยมักอ่านตัวอักษรอังกฤษในเลขที่รายการเพี้ยน (เช่น RXSWv9 -> ค6%ธเหง9)
// -> บอทจะเข้าใจผิดว่า "เลขที่รายการไม่ตรงกับ QR" · กรณีนี้ให้อ่านรอบ 2 (อังกฤษ) ช่วย ซึ่งอ่านเลขอ้างอิงได้แม่นกว่า
function refSkeleton(s, dropMarks) {
  let x = String(s || '').replace(/[๐-๙]/g, d => String('๐๑๒๓๔๕๖๗๘๙'.indexOf(d))).replace(/b/g, '6').toUpperCase();
  x = dropMarks ? x.replace(/[|)(\][!\/\\]/g, '') : x.replace(/[|)(\][!\/\\]/g, '1');
  return x.replace(/[IL1]/g, '1').replace(/[O0QD]/g, '0').replace(/[S5]/g, '5')
    .replace(/[B8]/g, '8').replace(/[Z2]/g, '2').replace(/[G6]/g, '6')
    .replace(/[^0-9A-Z]/g, '');
}
// คืนค่า true ถ้าพบเลขที่รายการของ QR อยู่ในข้อความสลิป (ยอมให้อ่านผิด/ขาดได้เล็กน้อย)
function slipRefFoundInText(qref, texts) {
  const variants = [refSkeleton(qref, false), refSkeleton(qref, true)];
  const q = variants[0];
  if (q.length < 6) return true;
  const need = Math.min(12, q.length);                       // ตรงกันติดกันอย่างน้อย 12 ตัว
  const needTol = q.length >= 14 ? 12 : Math.max(8, q.length - 2); // หรือตรง 12 ตัว โดยผิดได้ไม่เกิน 2 ตัว
  const K = 2;
  for (const src of texts) {
    if (!src) continue;
    for (const drop of [false, true]) {
      // แต่ละบรรทัดต่อกันเป็นสายเดียว (เลขที่ถูกตัดขึ้นบรรทัดใหม่จะต่อกันได้)
      const t = refSkeleton(String(src).replace(/\s+/g, ''), drop);
      const qq = drop ? variants[1] : variants[0];
      if (!t || !qq) continue;
      for (let d = -(qq.length - 1); d < t.length; d++) {
        const i0 = Math.max(0, -d), i1 = Math.min(qq.length, t.length - d);
        if (i1 - i0 < Math.min(need, needTol)) continue;
        let lo = i0, mis = 0, match = 0, run = 0;
        for (let i = i0; i < i1; i++) {
          if (qq[i] === t[i + d]) {
            match++; run++;
            if (run >= need) return true;
          } else {
            run = 0; mis++;
            while (mis > K) { if (qq[lo] !== t[lo + d]) mis--; else match--; lo++; }
          }
          if (match >= needTol) return true;
        }
      }
    }
  }
  return false;
}
function refLooksMissing(qref, text) {
  const toks = (String(text || '').match(/[A-Za-z0-9]{12,}/g) || []).filter(x => /\d{6,}/.test(x)).map(x => x.toUpperCase());
  if (!toks.length) return false; // ไม่มีเลขยาว ๆ ให้เทียบ -> บอทไม่ตัดสินว่าไม่ตรงอยู่แล้ว
  const norm = (x) => x.replace(/[IL]/g, '1').replace(/O/g, '0');
  const q = String(qref || '').toUpperCase();
  if (toks.some(x => x.length >= 10 && (norm(q).includes(norm(x)) || norm(x).includes(norm(q))))) return false;
  if (Math.max(...toks.map(x => similarity(x, q))) >= 0.6) return false; // ใกล้เคียงพอ บอทถือว่าตรงอยู่แล้ว
  return !slipRefFoundInText(q, [text]);
}
// ความเหมือนของข้อความ 0..1 (เหมือนในบอท)
function similarity(a, b) {
  a = String(a); b = String(b);
  if (!a || !b) return 0;
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[n] / Math.max(m, n);
}

async function recycleIfHeavy() {
  const rssMB = () => Math.round(process.memoryUsage().rss / 1048576);
  const rss = rssMB();
  if (rss < RECYCLE_MB) return;
  // ⚡ ปิดตัวอ่านรอบ 2 ก่อน (ใช้ไม่บ่อย) -> แรมลดพอ ก็เก็บตัวอ่านหลักไว้ ไม่ต้องโหลดภาษาใหม่ (โหลดใหม่ใช้หลายวินาที)
  if (engP) {
    await closeEng();
    await new Promise(r => setTimeout(r, 50));
    const after = rssMB();
    if (after < RECYCLE_MB) { console.log('♻️ [OCR] แรม ' + rss + ' MB -> ปิดตัวอ่านรอบ 2 เหลือ ' + after + ' MB (ตัวอ่านหลักยังพร้อม)'); return; }
  }
  await closeMain();
  console.log('♻️ [OCR] แรม ' + rss + ' MB เกิน ' + RECYCLE_MB + ' MB -> เปิดตัวอ่านใหม่');
}

// ---------- ♻️ รูปเดิมซ้ำ (ลูกค้าส่งซ้ำ / บอทลองใหม่ / กดตรวจใหม่) -> ใช้ผลที่อ่านไว้แล้ว ไม่ต้องอ่านใหม่ ----------
// ผลอ่านของรูปเดิมเหมือนเดิมทุกครั้งอยู่แล้ว · เก็บ 200 รูปล่าสุด 1 ชั่วโมง (ข้อความล้วน ใช้แรมไม่ถึง 1 MB)
const CACHE_MAX = Number(process.env.OCR_CACHE_MAX) || 200;
const CACHE_MS = 60 * 60 * 1000;
const resultCache = new Map();
const inflight = new Map();
function cacheGet(key) {
  const c = resultCache.get(key);
  if (!c) return null;
  if (Date.now() - c.at > CACHE_MS) { resultCache.delete(key); return null; }
  return c.out;
}
function cachePut(key, out) {
  resultCache.delete(key);
  resultCache.set(key, { out, at: Date.now() });
  while (resultCache.size > CACHE_MAX) resultCache.delete(resultCache.keys().next().value);
}

// ---------- คิว: อ่านทีละรูป (กันแรมเต็ม) ----------
let chain = Promise.resolve();
let pending = 0;
function runQueued(fn) {
  pending++;
  const p = chain.then(fn, fn).finally(() => { pending--; });
  chain = p.catch(() => {});
  return p;
}

// ---------- 🔥 อุ่นเครื่องตอนเปิดเซิร์ฟเวอร์ ----------
// รูปแรกหลัง Deploy/รีสตาร์ตช้ากว่ารูปถัด ๆ ไปมาก (โค้ดยังไม่ถูกปรับให้เร็ว + ตัวอ่านรอบ 2 ยังไม่โหลด)
// -> ตอนเปิดเครื่อง อ่านรูปตัวเลขที่วาดขึ้นเอง 1 รูป (ผ่านขั้นตอนเดียวกับสลิปจริง) ให้สลิปแรกของลูกค้าไม่ช้า
// ไม่เกี่ยวกับผลอ่านสลิป: ตัวอ่านไม่จำอะไรจากรูปก่อนหน้า (ทดสอบแล้ว ผลอ่านเหมือนเดิมทุกตัวอักษร) · ปิดได้ด้วย OCR_WARMUP=0
const WARM_FONT = { // ตัวเลข 5x7 จุด
  '0': [14, 17, 19, 21, 25, 17, 14], '1': [4, 12, 4, 4, 4, 4, 14], '2': [14, 17, 1, 2, 4, 8, 31], '3': [30, 1, 1, 14, 1, 1, 30],
  '4': [2, 6, 10, 18, 31, 2, 2], '5': [31, 16, 30, 1, 1, 17, 14], '6': [6, 8, 16, 30, 17, 17, 14], '7': [31, 1, 2, 4, 8, 8, 8],
  '8': [14, 17, 17, 14, 17, 17, 14], '9': [14, 17, 17, 15, 1, 2, 12], '.': [0, 0, 0, 0, 0, 12, 12], ',': [0, 0, 0, 0, 12, 4, 8],
  ':': [0, 12, 12, 0, 12, 12, 0], '-': [0, 0, 0, 31, 0, 0, 0]
};
function warmupImage() {
  const lines = ['2026110571 1234', '05-11-2569 23:07', '1,234.00 270.00', '009-4 8969'];
  const S = 4, CW = 6 * S, CH = 10 * S, W = 800, H = (lines.length + 2) * CH;
  const data = new Uint8Array(W * H * 4).fill(255);
  lines.forEach((t, li) => {
    for (let ci = 0; ci < t.length; ci++) {
      const rows = WARM_FONT[t[ci]];
      if (!rows) continue;
      const ox = 40 + ci * CW, oy = CH + li * CH;
      for (let r = 0; r < 7; r++) for (let c = 0; c < 5; c++) {
        if (!(rows[r] & (16 >> c))) continue;
        for (let yy = 0; yy < S; yy++) for (let xx = 0; xx < S; xx++) {
          const i = ((oy + r * S + yy) * W + ox + c * S + xx) * 4;
          data[i] = data[i + 1] = data[i + 2] = 25;
        }
      }
    }
  });
  return { data, width: W, height: H };
}
async function warmUp() {
  if (process.env.OCR_WARMUP === '0') { getMain().catch(() => {}); return; }
  const t0 = Date.now();
  try {
    await runQueued(async () => {
      const raw = warmupImage();
      const jpg = jpeg ? jpeg.encode(raw, 90).data : null;
      const rgba = (jpg && decodeRGBA(jpg, 'jpeg')) || raw;
      findSlipQr(rgba, 1);
      const img = prepareImage(rgba, null);
      const main = await getMain();
      if (img) await recognizeSafe(main, img, 'main');
      if (img && ENG_PASS) await engPass(img);
      await recycleIfHeavy();
    });
    console.log('🔥 [OCR] อุ่นเครื่องเสร็จใน ' + (Date.now() - t0) + ' ms (สลิปแรกหลังเปิดเครื่องจะไม่ช้า)');
  } catch (e) { console.error('⚠️ [OCR] อุ่นเครื่องไม่สำเร็จ (ไม่กระทบการอ่านสลิป):', e.message || e); }
}

function keyOk(req) {
  if (!OCR_SECRET) return false;
  const got = Buffer.from(String(req.get('x-ocr-key') || ''));
  const want = Buffer.from(OCR_SECRET);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

function imageType(buf) {
  if (buf.length < 12) return '';
  if (buf[0] === 0xFF && buf[1] === 0xD8) return 'jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'png';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buf[0] === 0x42 && buf[1] === 0x4D) return 'bmp';
  return '';
}

function decodeRGBA(buf, type) {
  if (!jpeg || !PNG) return null;
  try {
    if (type === 'jpeg') return jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 300 });
    if (type === 'png') return PNG.sync.read(buf);
  } catch (e) { console.error('⚠️ [OCR] แปลงรูปไม่สำเร็จ:', e.message); }
  return null;
}

// 🔍 เตรียมรูปก่อนอ่าน: ขาวดำ + ขยายรูปเล็ก (สลิปที่ส่งผ่าน Messenger มักถูกย่อ ตัวหนังสือเล็ก อ่านพลาดง่าย)
const OCR_TARGET_WIDTH = Number(process.env.OCR_TARGET_WIDTH) || 1000;
const QUICK_WIDTH = Number(process.env.OCR_QUICK_WIDTH) || 480;     // ความกว้างรูปตอนเช็กเร็วว่าเป็นสลิปไหม
const QUICK_CHECK = process.env.OCR_QUICK_CHECK !== '0';
const DESAT_RETRY = process.env.OCR_DESAT_RETRY !== '0';            // 🌸 อ่านซ้ำแบบลบพื้นหลังสี เมื่อหายอดเงินไม่เจอ · ปิดได้ด้วย OCR_DESAT_RETRY=0
const DESAT_K = Number(process.env.OCR_DESAT_K) || 3;            // ปิดได้ด้วย OCR_QUICK_CHECK=0
function prepareImage(src, fallbackBuf, targetWidth, desat) {
  if (!src) return fallbackBuf;
  try {
    const w = src.width, h = src.height, d = src.data;
    // ⚡ ความกว้างเป้าหมาย: รูปเล็กขยายขึ้น · รูปใหญ่ย่อลง (Render ฟรีมี CPU น้อย ยิ่งพิกเซลมากยิ่งช้า)
    const TARGET = targetWidth || OCR_TARGET_WIDTH;
    const scale = Math.min(3, TARGET / w);
    const W = Math.round(w * scale), H = Math.round(h * scale);
    if (W * H > 6e6) return fallbackBuf;
    const g = new Float32Array(w * h);
    if (desat) {
      // 🌸 ลบพื้นหลังสี (ธีมสลิปลายดอกไม้/การ์ตูน): พิกเซลยิ่งมีสีสด ยิ่งถูกดันให้ขาว · ตัวหนังสือสีเทา/ดำไม่มีสี จึงเหลืออยู่
      for (let i = 0, j = 0; i < g.length; i++, j += 4) {
        const r = d[j], gg = d[j + 1], b = d[j + 2];
        const mx = r > gg ? (r > b ? r : b) : (gg > b ? gg : b), mn = r < gg ? (r < b ? r : b) : (gg < b ? gg : b);
        const v = 0.299 * r + 0.587 * gg + 0.114 * b + DESAT_K * (mx - mn);
        g[i] = v > 255 ? 255 : v;
      }
    } else for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
    // ⚡ ส่งให้ Tesseract เป็นไฟล์ PGM (ภาพขาวดำแบบไม่บีบอัด) แทน PNG
    //    พิกเซลเหมือนเดิมทุกจุด -> ผลอ่านเหมือนเดิมทุกตัวอักษร แต่ไม่ต้องบีบอัด/คลายไฟล์ (เร็วขึ้น ~0.5-1 วิ บน Render ฟรี)
    const head = Buffer.from('P5\n' + W + ' ' + H + '\n255\n', 'ascii');
    const all = Buffer.alloc(head.length + W * H);
    head.copy(all, 0);
    const outBuf = all.subarray(head.length);
    if (scale < 0.75) {
      // ย่อมาก: เฉลี่ยพิกเซลเป็นบล็อก (คมกว่าเลือกจุด)
      const inv = 1 / scale;
      const SX0 = new Int32Array(W), SX1 = new Int32Array(W);
      for (let x = 0; x < W; x++) { SX0[x] = Math.floor(x * inv); SX1[x] = Math.min(w, Math.floor((x + 1) * inv)); }
      for (let y = 0; y < H; y++) {
        const sy0 = Math.floor(y * inv), sy1 = Math.min(h, Math.floor((y + 1) * inv));
        for (let x = 0; x < W; x++) {
          const sx0 = SX0[x], sx1 = SX1[x];
          let sum = 0, n = 0;
          for (let yy = sy0; yy < sy1; yy++) for (let xx = sx0; xx < sx1; xx++) { sum += g[yy * w + xx]; n++; }
          outBuf[y * W + x] = n ? sum / n : 255;
        }
      }
    } else {
      // ⚡ คำนวณตำแหน่ง/น้ำหนักของแต่ละคอลัมน์ไว้ครั้งเดียว (เดิมคำนวณซ้ำทุกพิกเซล)
      //    สูตรและลำดับการคำนวณเหมือนเดิมทุกขั้น -> ได้พิกเซลเหมือนเดิมทุกจุด (ผลอ่านไม่เปลี่ยน)
      const X0 = new Int32Array(W), X1 = new Int32Array(W), TX = new Float64Array(W), ITX = new Float64Array(W);
      for (let x = 0; x < W; x++) {
        const fx = Math.min(w - 1, (x + 0.5) / scale - 0.5), x0 = Math.max(0, Math.floor(fx)), tx = Math.max(0, fx - x0);
        X0[x] = x0; X1[x] = Math.min(w - 1, x0 + 1); TX[x] = tx; ITX[x] = 1 - tx;
      }
      for (let y = 0; y < H; y++) {
        const fy = Math.min(h - 1, (y + 0.5) / scale - 0.5), y0 = Math.max(0, Math.floor(fy)), y1 = Math.min(h - 1, y0 + 1), ty = Math.max(0, fy - y0);
        const r0 = y0 * w, r1 = y1 * w, ity = 1 - ty, o = y * W;
        for (let x = 0; x < W; x++) {
          const x0 = X0[x], x1 = X1[x], tx = TX[x], itx = ITX[x];
          outBuf[o + x] = (g[r0 + x0] * itx + g[r0 + x1] * tx) * ity + (g[r1 + x0] * itx + g[r1 + x1] * tx) * ty;
        }
      }
    }
    return all;
  } catch (e) { console.error('⚠️ [OCR] เตรียมรูปไม่สำเร็จ ใช้รูปเดิม:', e.message); return fallbackBuf; }
}

// ---------- 📷 QR บนสลิป (เลขที่รายการแม่น 100% · ไม่มียอดเงิน) ----------
function crc16(str) {
  let crc = 0xFFFF;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}
function parseTlv(str) {
  const out = {};
  let i = 0;
  while (i + 4 <= str.length) {
    const id = str.slice(i, i + 2), len = parseInt(str.slice(i + 2, i + 4), 10);
    if (!/^\d{2}$/.test(id) || !(len >= 0) || i + 4 + len > str.length) return null;
    out[id] = str.slice(i + 4, i + 4 + len);
    i += 4 + len;
  }
  return i === str.length ? out : null;
}
function parseSlipQr(text) {
  const t = String(text || '').trim();
  if (!/^00\d{2}/.test(t) || t.length < 20 || t.length > 200) return null;
  const top = parseTlv(t);
  const sub = top && top['00'] ? parseTlv(top['00']) : null;
  if (!sub || !sub['02'] || !/^[A-Za-z0-9][A-Za-z0-9\-]{7,44}$/.test(sub['02'].trim())) return null; // UOB มีขีด เช่น 2611036428481645-TFR
  return { bank: /^\d{3}$/.test(sub['01'] || '') ? sub['01'] : '', transRef: sub['02'].trim(), crcOk: top['91'] ? crc16(t.slice(0, -4)) === String(top['91']).toUpperCase() : null };
}
function scaleCrop(img, x0, y0, w, h, s) {
  x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
  w = Math.min(img.width - x0, Math.floor(w)); h = Math.min(img.height - y0, Math.floor(h));
  if (w < 20 || h < 20) return null;
  const W = Math.round(w * s), H = Math.round(h * s);
  if (W * H > 4e6) return null;
  const o = new Uint8ClampedArray(W * H * 4);
  // ⚡ ตำแหน่งต้นทางของแต่ละคอลัมน์คำนวณครั้งเดียว (พิกเซลที่ได้เหมือนเดิมทุกจุด)
  const SX = new Int32Array(W);
  for (let x = 0; x < W; x++) SX[x] = (x0 + Math.min(w - 1, Math.floor(x / s))) * 4;
  const src = img.data, iw4 = img.width * 4;
  for (let y = 0; y < H; y++) {
    const row = (y0 + Math.min(h - 1, Math.floor(y / s))) * iw4;
    for (let x = 0, di = y * W * 4; x < W; x++, di += 4) {
      const si = row + SX[x];
      o[di] = src[si]; o[di + 1] = src[si + 1]; o[di + 2] = src[si + 2]; o[di + 3] = 255;
    }
  }
  return { data: o, width: W, height: H };
}
// ขยายแบบเกลี่ยสี (bilinear) -> QR ในรูปเล็ก/ถูกย่อ (ลูกค้าส่งต่อ / แคปหน้าจอ) อ่านได้ ขยายแบบจุดต่อจุดอ่านไม่ออก
function scaleCropSmooth(img, x0, y0, w, h, s) {
  x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
  w = Math.min(img.width - x0, Math.floor(w)); h = Math.min(img.height - y0, Math.floor(h));
  if (w < 20 || h < 20) return null;
  const W = Math.round(w * s), H = Math.round(h * s);
  if (W * H > 4e6) return null;
  const src = img.data, iw = img.width;
  const g = (x, y) => { const i = (y * iw + x) * 4; return (src[i] * 77 + src[i + 1] * 150 + src[i + 2] * 29) >> 8; };
  const o = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    const fy = Math.min(h - 1.001, Math.max(0, (y + 0.5) / s - 0.5)), iy = Math.floor(fy), dy = fy - iy;
    for (let x = 0; x < W; x++) {
      const fx = Math.min(w - 1.001, Math.max(0, (x + 0.5) / s - 0.5)), ix = Math.floor(fx), dx = fx - ix;
      const ax = x0 + ix, ay = y0 + iy;
      const v = g(ax, ay) * (1 - dx) * (1 - dy) + g(ax + 1, ay) * dx * (1 - dy) + g(ax, ay + 1) * (1 - dx) * dy + g(ax + 1, ay + 1) * dx * dy;
      const di = (y * W + x) * 4; o[di] = o[di + 1] = o[di + 2] = v; o[di + 3] = 255;
    }
  }
  return { data: o, width: W, height: H };
}
// phase 1 = จุดที่ QR สลิปอยู่บ่อย (เร็ว เจอเกือบทุกธนาคาร) · phase 2 = ลองละเอียด (ช้า ใช้เมื่อรู้แล้วว่าน่าจะเป็นสลิป)
// 'smooth' = เฉพาะขยายแบบเกลี่ยสี (รูปเล็ก · เร็ว) · 'heavy' = ลองละเอียดแบบขยายใหญ่/กลับสี (ช้า) โดยไม่ทำ smooth ซ้ำ
function findSlipQr(img, phase) {
  if (!jsQR || !img) return null;
  const W = img.width, H = img.height;
  const big = Math.max(W, H);
  const fit = (n) => Math.min(3, Math.max(0.4, n / big));
  // ⚡ เริ่มจากจุดที่ QR สลิปอยู่บ่อย (ขวาล่าง / ขวาบน) ขนาดจริง -> เล็กกว่าทั้งรูป อ่านเร็วกว่ามาก
  const up = (n) => Math.min(3, Math.max(1, n / big)); // รูปเล็กมาก -> ขยาย
  // ⚡ ส่วนที่ตัดมาหา QR: รูปใหญ่ย่อให้ด้านยาวไม่เกิน ~800px (QR สลิปยังใหญ่พอ) · รูปเล็กขยายเหมือนเดิม
  const cs = (w, h) => big < 700 ? up(700) : Math.max(0.5, Math.min(1, 800 / Math.max(w, h)));
  const tries = [
    [W * 0.45, H * 0.4, W * 0.55, H * 0.6, cs(W * 0.55, H * 0.6), 'dontInvert'],   // ขวาล่าง (กสิกร / SCB / ttb / กรุงเทพ / กรุงศรี / ธ.ก.ส.)
    [W * 0.55, 0, W * 0.45, H * 0.4, cs(W * 0.45, H * 0.4), 'dontInvert'],         // ขวาบน (กรุงไทย)
    [0, H * 0.55, W, H * 0.45, cs(W, H * 0.45), 'dontInvert'],                     // แถบล่างทั้งแถบ (UOB อยู่ซ้ายล่าง)
    [W * 0.45, H * 0.4, W * 0.55, H * 0.6, up(700), 'dontInvert'],                 // ขวาล่าง ขนาดเต็ม (เผื่อ QR เล็ก)
    [0, 0, W, H, Math.min(1, fit(1100)), 'dontInvert'],
    [0, 0, W, H, fit(1600), 'attemptBoth'],
    [0, H * 0.4, W, H * 0.6, fit(2000), 'attemptBoth'],
    [0, 0, W, H, fit(2400), 'attemptBoth'],
    [0, H * 0.55, W * 0.5, H * 0.45, up(1000), 'attemptBoth']
  ];
  const list = phase === 1 ? tries.slice(0, 3) : (phase === 2 || phase === 'heavy') ? tries.slice(3) : phase === 'smooth' ? [] : tries;
  for (const [x, y, w, h, s, inv] of list) {
    const part = scaleCrop(img, x, y, w, h, s);
    if (!part) continue;
    let code = null;
    try { code = jsQR(part.data, part.width, part.height, { inversionAttempts: inv }); } catch (e) {}
    const p = code && parseSlipQr(code.data);
    if (p) return p;
  }
  // 🔎 รูปเล็ก (QR แค่ไม่กี่สิบพิกเซล เช่น แคปจอ/ส่งต่อ) -> ขยายแบบเกลี่ยสีแล้วลองใหม่ (ทำเฉพาะรูปเล็กที่วิธีปกติหาไม่เจอ)
  // รูปใหญ่ไม่ทำ (QR ใหญ่พออยู่แล้ว) -> รูปที่ไม่ใช่สลิป (รูปพระ/สินค้า) ไม่เสียเวลาเพิ่ม
  if (phase !== 1 && phase !== 'heavy' && big < 1000) {
    const smooth = [
      [W * 0.45, H * 0.4, W * 0.55, H * 0.6],   // ขวาล่าง
      [W * 0.55, 0, W * 0.45, H * 0.45],        // ขวาบน
      [0, H * 0.5, W, H * 0.5]                  // ครึ่งล่าง
    ];
    for (const [x, y, w, h] of smooth) {
      for (const want of [900]) {
        const s = Math.min(4, Math.max(1.5, want / Math.max(w, h)));
        const part = scaleCropSmooth(img, x, y, w, h, s);
        if (!part) continue;
        let code = null;
        try { code = jsQR(part.data, part.width, part.height, { inversionAttempts: 'dontInvert' }); } catch (e) {}
        const p = code && parseSlipQr(code.data);
        if (p) return p;
      }
    }
  }
  return null;
}

// เช็กว่าเซิร์ฟเวอร์ตื่นอยู่ (ไม่ต้องใช้รหัส)
app.get('/healthz', (req, res) => res.type('text').send('ok'));

// สถานะ (ต้องใช้รหัส) — บอตใช้ปุ่ม "ทดสอบการเชื่อมต่อ"
app.get('/status', (req, res) => {
  if (!keyOk(req)) return res.status(401).json({ success: false, error: 'UNAUTHORIZED' });
  res.json({ success: true, version: OCR_VERSION, ready: !!readyAt, langs: LANGS.concat(ENG_PASS ? ['eng-digits'] : []), qr: !!jsQR, queue: pending, memMB: Math.round(process.memoryUsage().rss / 1048576), uptimeSec: Math.round(process.uptime()) });
});

// อ่านข้อความในรูป: body = { image: "<base64>" }
// ตอบ: { text (ไทย+อังกฤษ), textEng (รอบตัวเลข), qr: { bank, transRef } | null }
app.post('/ocr', async (req, res) => {
  if (!keyOk(req)) return res.status(401).json({ success: false, error: 'UNAUTHORIZED' });
  const b64 = String((req.body && req.body.image) || '').replace(/^data:image\/\w+;base64,/, '');
  if (!b64) return res.status(400).json({ success: false, error: 'NO_IMAGE' });
  const buf = Buffer.from(b64, 'base64');
  if (buf.length > MAX_BYTES) return res.status(413).json({ success: false, error: 'FILE_TOO_LARGE' });
  const type = imageType(buf);
  if (!type) return res.status(415).json({ success: false, error: 'IMAGE_FORMAT_UNSUPPORTED' });
  const t0 = Date.now();
  const key = crypto.createHash('sha1').update(buf).digest('hex');
  const hit = cacheGet(key);
  if (hit) {
    console.log('♻️ [OCR] รูปเดิม ใช้ผลที่อ่านไว้แล้ว (' + Math.round(buf.length / 1024) + ' KB · ' + (hit.qr ? 'QR ' + hit.qr.transRef : 'ไม่พบ QR') + ')');
    return res.json({ success: true, ...hit, cached: true, ms: Date.now() - t0 });
  }
  // รูปเดียวกันกำลังอ่านอยู่ (เช่น บอทลองใหม่ระหว่างที่ยังอ่านไม่เสร็จ) -> รอผลเดียวกัน ไม่เข้าคิวซ้ำ
  let job = inflight.get(key);
  if (!job && pending >= MAX_QUEUE) return res.status(503).json({ success: false, error: 'BUSY' });
  if (!job) {
    job = { waiting: 0 };
    // ทุกคนที่รอรูปนี้เลิกรอแล้ว (หมดเวลา/ตัดการเชื่อมต่อ) -> ไม่ต้องอ่าน ไม่ให้คิวยาวโดยเปล่าประโยชน์
    job.p = runQueued(() => {
      if (job.waiting <= 0) { const err = new Error('CLIENT_GONE'); err.gone = true; throw err; }
      return readSlipImage(buf, type);
    });
    inflight.set(key, job);
    job.p.then(out => cachePut(key, out), () => {}).finally(() => { if (inflight.get(key) === job) inflight.delete(key); });
  }
  job.waiting++;
  let left = false;
  res.on('close', () => { if (!res.writableFinished && !left) { left = true; job.waiting--; } });
  try {
    const out = await job.p;
    if (left) return;
    const ms = Date.now() - t0;
    if (job.logged) {
      console.log('♻️ [OCR] รูปเดียวกับที่เพิ่งอ่าน (ส่งเข้ามาซ้ำระหว่างอ่าน) ใช้ผลเดียวกัน · รอ ' + ms + ' ms');
      return res.json({ success: true, ...out, cached: true, ms });
    }
    job.logged = true;
    console.log('🧾 [OCR] อ่านรูป ' + Math.round(buf.length / 1024) + ' KB ใน ' + ms + ' ms (' + (out.notSlip ? 'ไม่ใช่สลิป' : 'ความมั่นใจ ' + out.confidence + '%') + (out.qr ? ' · QR ' + out.qr.transRef : ' · ไม่พบ QR') + ') [' + out.timing + ']');
    res.json({ success: true, ...out, ms });
  } catch (e) {
    if (e && e.gone) { console.log('⏭️ [OCR] ข้ามรูปที่บอทเลิกรอแล้ว (รอคิว ' + Math.round((Date.now() - t0) / 1000) + ' วิ)'); return; }
    if (left) return;
    console.error('❌ [OCR] อ่านไม่สำเร็จ:', e.message || e);
    res.status(500).json({ success: false, error: 'OCR_FAILED', detail: String(e.message || e).slice(0, 200) });
  }
});

// อ่านรูปสลิป 1 รูป (ทำในคิว ทีละรูป)
// ✏️ ลบเส้นบาง ๆ (ลายเส้นการ์ตูน/ลายผ้าที่ทับตัวเลข) ออกจากรูป PGM: ขยายสีขาว k พิกเซล แล้วหดกลับ
//    เส้นที่บางกว่า k หายไป · ตัวเลขยอดเงินตัวใหญ่ (เส้นหนา) ยังอยู่ · ตัวหนังสือเล็กอาจหายด้วย จึงใช้อ่านยอดเงินอย่างเดียว
function closeThinLines(pgm, k) {
  try {
    const head = pgm.subarray(0, 40).toString('latin1');
    const m = head.match(/^P5\n(\d+) (\d+)\n255\n/);
    if (!m) return null;
    const W = +m[1], H = +m[2], off = m[0].length;
    const src = pgm.subarray(off, off + W * H);
    const r = Math.floor(k / 2);
    const pass = (inp, horiz, useMax) => {
      const out = new Uint8Array(W * H);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        let v = useMax ? 0 : 255;
        for (let d = -r; d <= r; d++) {
          const xx = horiz ? x + d : x, yy = horiz ? y : y + d;
          if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
          const p = inp[yy * W + xx];
          if (useMax ? p > v : p < v) v = p;
        }
        out[y * W + x] = v;
      }
      return out;
    };
    let g = pass(src, true, true); g = pass(g, false, true);   // ขยายสีขาว (ลบเส้นมืดที่บาง)
    g = pass(g, true, false); g = pass(g, false, false);       // หดกลับ (ตัวเลขหนาคืนขนาดเดิม)
    const out = Buffer.alloc(off + W * H);
    pgm.copy(out, 0, 0, off);
    Buffer.from(g.buffer).copy(out, off);
    return out;
  } catch (e) { return null; }
}

// 👤 ชื่อไทยที่ตัวอ่านภาษาอังกฤษ "แย่ง" ไปอ่านเป็นตัวอังกฤษ (เช่น "นาย IgA อบแก้ว" แทน "นาย ณัฐวุฒิ อบแก้ว")
//    -> อ่านเฉพาะบรรทัดนั้นซ้ำ โดยห้ามตัวอักษรอังกฤษ (บังคับให้อ่านเป็นภาษาไทย) แล้วใช้แทนบรรทัดเดิม
const LATIN_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const TH_NAME_PREFIX = /(นาย|นางสาว|นาง|น\.ส\.|ด\.ช\.|ด\.ญ\.)/;
function mixedNameLine(line) {
  const m = String(line || '').match(/(นาย|นางสาว|นาง|น\.ส\.|ด\.ช\.|ด\.ญ\.)\s*(.*)$/);
  if (!m) return false;
  return /[A-Za-z]/.test(m[2]) && /[ก-ฮ]/.test(m[2]);
}
function pgmSize(pgm) {
  const m = pgm && pgm.subarray(0, 40).toString('latin1').match(/^P5\n(\d+) (\d+)\n/);
  return m ? { W: +m[1], H: +m[2] } : null;
}
// รวมคำจาก tsv เป็นบรรทัด (ตัดช่องว่างออก) พร้อมกรอบของบรรทัด
function tsvLines(tsv) {
  const lines = new Map();
  for (const row of String(tsv || '').split('\n')) {
    const c = row.split('\t');
    if (c.length < 12 || c[0] !== '5') continue;
    const word = String(c[11] || '').replace(/\s+/g, '');
    if (!word) continue;
    const key = c[2] + '.' + c[3] + '.' + c[4];
    const l = +c[6], t = +c[7], w = +c[8], h = +c[9];
    let L = lines.get(key);
    if (!L) { L = { text: '', l, t, r: l + w, b: t + h }; lines.set(key, L); }
    L.text += word;
    L.l = Math.min(L.l, l); L.t = Math.min(L.t, t); L.r = Math.max(L.r, l + w); L.b = Math.max(L.b, t + h);
  }
  return Array.from(lines.values());
}
async function fixMixedNameLines(w, img, text, tsv) {
  const src = String(text || '').split('\n');
  const targets = src.map((l, i) => ({ l, i })).filter(x => mixedNameLine(x.l)).slice(0, 3);
  const size = pgmSize(img);
  if (!targets.length || !tsv || !size) return text;
  const lines = tsvLines(tsv);
  let changed = 0, blk = false;
  try {
    for (const tg of targets) {
      const key = tg.l.replace(/\s+/g, '');
      const L = lines.find(x => x.text === key);
      if (!L) continue;
      if (!blk) { await w.setParameters({ tessedit_char_blacklist: LATIN_LETTERS }); blk = true; }
      const pad = Math.max(6, Math.round((L.b - L.t) * 0.3));
      const left = Math.max(0, L.l - pad), top = Math.max(0, L.t - pad);
      const rect = { left, top, width: Math.min(size.W - left, L.r - L.l + pad * 2), height: Math.min(size.H - top, L.b - L.t + pad * 2) };
      const r = await recognizeSafe(w, img, 'main', { rectangle: rect });
      const nl = String(r.data.text || '').replace(/\s*\n+\s*/g, ' ').trim();
      // ใช้ผลใหม่เมื่อยังมีคำนำหน้าชื่อ และอ่านได้ตัวไทยไม่น้อยกว่าเดิม
      const thai = (t) => (t.match(/[ก-ฮ]/g) || []).length;
      if (nl && TH_NAME_PREFIX.test(nl) && !/[A-Za-z]/.test(nl) && thai(nl) >= thai(tg.l)) {
        console.log('👤 [OCR] อ่านชื่อซ้ำ (ไทยล้วน): "' + tg.l.trim() + '" -> "' + nl + '"');
        src[tg.i] = nl; changed++;
      }
    }
  } catch (e) { console.error('⚠️ [OCR] อ่านชื่อซ้ำไม่สำเร็จ:', e.message); }
  finally { if (blk) { try { await w.setParameters({ tessedit_char_blacklist: '' }); } catch (e) {} } }
  return changed ? src.join('\n') : text;
}

// ยอดเงิน (x.xx > 0) ทั้งหมดในข้อความ · ไม่นับบรรทัดค่าธรรมเนียม และบรรทัดเวลา
function moneyList(text) {
  const out = [];
  for (const l of String(text || '').split('\n')) {
    if (/ธรรมเนียม/.test(l)) continue;
    if (/\d{1,2}:\d{2}/.test(l) && !/บาท|THB|฿/i.test(l)) continue;
    for (const x of l.replace(/(\d),\s(\d{3})/g, '$1,$2').match(/(?<![\d.,])(\d{1,3}(?:,\d{3})+|\d+)\.\d{2}(?!\d)/g) || []) {
      const v = parseFloat(x.replace(/,/g, ''));
      if (v > 0) out.push(v);
    }
  }
  return out;
}

async function readSlipImage(buf, type) {
  const T = { s: Date.now() };
  let rgba = decodeRGBA(buf, type);
  // ⚡ หา QR จุดที่เจอบ่อยก่อน (เร็ว) · ยังไม่เจอ -> เช็กก่อนว่าเป็นสลิปไหม ค่อยหาละเอียด (ช้า)
  let qr = findSlipQr(rgba, 1);
  // รูปเล็ก (เช่น แคปจอย่อ) -> ลองขยายแบบเกลี่ยสีก่อน (เร็ว เจอ QR รูปเล็กได้ดี)
  // ส่วนที่ช้า (ขยายใหญ่ 3 เท่า/กลับสี) เก็บไว้ทำหลังเช็กแล้วว่าน่าจะเป็นสลิป -> รูปเล็กที่ไม่ใช่สลิปไม่เสียเวลา
  const smallImg = !!(rgba && Math.max(rgba.width, rgba.height) < 1000);
  if (!qr && smallImg) qr = findSlipQr(rgba, 'smooth');
  T.qr = Date.now();
  const main = await getMain();
  // ⚡ ไม่พบ QR -> อ่านเร็ว ๆ จากรูปย่อก่อน (ราว 1/3 ของเวลาอ่านเต็ม)
  // ไม่มีคำที่พบในสลิปเลย = ไม่ใช่สลิป (รูปพระ/สินค้า/ที่อยู่) -> หยุดเลย ไม่อ่านเต็ม ไม่ให้คิวช้า
  // สลิปที่มี QR (เกือบทั้งหมด) ไม่ผ่านขั้นนี้ -> เร็วเท่าเดิม
  if (!qr && QUICK_CHECK && rgba) {
    const fullW = Math.round(rgba.width * Math.min(3, OCR_TARGET_WIDTH / rgba.width));
    if (fullW > QUICK_WIDTH * 1.25) {
      const small = prepareImage(rgba, buf, QUICK_WIDTH);
      const rq = await recognizeSafe(main, small, 'main');
      T.quick = Date.now();
      const qt = String(rq.data.text || '');
      if (!looksLikeSlipText(qt)) {
        T.qr2 = 0;
        await recycleIfHeavy();
        return { text: qt.trim() ? qt : '(ไม่พบข้อความในรูป)', textEng: '', qr: null, notSlip: true, confidence: Math.round(Number(rq.data.confidence) || 0),
          timing: 'QR ' + (T.qr - T.s) + ' · เช็กสลิป ' + (T.quick - T.qr) + ' ms · ไม่ใช่สลิป ข้ามการอ่านเต็ม' };
      }
    }
  }
  // น่าจะเป็นสลิป (หรือรูปเล็กที่ไม่ได้เช็กเร็ว) -> หา QR แบบละเอียดต่อ
  if (!qr) { const tq = Date.now(); qr = findSlipQr(rgba, smallImg ? 'heavy' : 2); T.qr2 = Date.now() - tq; }
  const tPrep0 = Date.now();
  const img = prepareImage(rgba, buf);
  const rgbaKeep = DESAT_RETRY ? rgba : null; // เก็บไว้อ่านซ้ำแบบลบพื้นหลังสี (ถ้าหายอดไม่เจอ)
  rgba = null;
  T.prep = Date.now();
  const r1 = await recognizeSafe(main, img, 'main', {}, { text: true, tsv: true });
  T.ocr = Date.now();
  let text = String(r1.data.text || '');
  if (text.split('\n').some(mixedNameLine)) { text = await fixMixedNameLines(main, img, text, r1.data.tsv); T.ocr = Date.now(); }
  let textEng = '', tsvEng = '';
  let refRetry = false;
  const runEng = async () => {
    try { const r = await engPassFull(img); textEng = r.text; tsvEng = r.tsv; } catch (e) { console.error('⚠️ [OCR] รอบตัวเลขไม่สำเร็จ:', e.message); }
  };
  if (ENG_PASS && needEngPass(text)) await runEng();
  else if (ENG_PASS && qr && qr.crcOk !== false && refLooksMissing(qr.transRef, text)) {
    // QR ถูกต้อง แต่หาเลขที่รายการในข้อความไม่เจอ -> อ่านรอบ 2 กันบอทตีว่า "เลขไม่ตรงกับ QR" ผิด ๆ
    refRetry = true;
    await runEng();
  }
  T.eng = Date.now();
  let amounts;
  if (tsvEng) { try { amounts = await checkAmounts(img, tsvEng); } catch (e) { console.error('⚠️ [OCR] อ่านยอดซ้ำไม่สำเร็จ:', e.message); } }
  // 🌸 ยังหายอดเงินไม่เจอทั้ง 2 รอบ (มักเป็นสลิปธีมลายดอกไม้/การ์ตูน) -> อ่านซ้ำ 2 แบบ
  //    แบบ A: ลบพื้นหลังสี · แบบ B: ลบพื้นหลังสี + ลบเส้นบาง (ลายเส้นการ์ตูนที่ทับตัวเลข)
  //    ใช้ยอดเฉพาะเมื่อตัวอ่านไทย + ตัวอ่านตัวเลข อ่านได้ "ตรงกัน" และอีกแบบไม่ขัดกัน (กันยอดเพี้ยน)
  let desat = null;
  // ⚡ ทำเฉพาะรูปที่มี QR สลิปจริง (ไม่เสียเวลากับรูปแชท/รูปสินค้าที่บังเอิญมีคำว่า โอน/บาท)
  if (rgbaKeep && qr && qr.transRef && qr.crcOk !== false && !moneyList(text).length && !moneyList(textEng).length) {
    const td = Date.now();
    try {
      const imgA = prepareImage(rgbaKeep, null, undefined, true);
      if (imgA) {
        const readV = async (img) => {
          const r = await recognizeSafe(main, img, 'main', {}, { text: true, tsv: true });
          let th = String(r.data.text || '');
          if (img === imgA && th.split('\n').some(mixedNameLine)) th = await fixMixedNameLines(main, img, th, r.data.tsv);
          const en = await engPassFull(img);
          const a = moneyList(th), b = moneyList(en.text);
          return { img, th, en: en.text, tsv: en.tsv, vals: Array.from(new Set(a.concat(b))), agree: Array.from(new Set(a.filter(v => b.includes(v)))) };
        };
        const A = await readV(imgA);
        const imgB = closeThinLines(imgA, 3);
        const B = imgB ? await readV(imgB) : { vals: [], agree: [] };
        let X = null, use = null;
        if (A.agree.length && B.agree.length) {
          const both = A.agree.filter(v => B.agree.includes(v));
          if (both.length) { X = Math.max.apply(null, both); use = B.agree.length && !A.agree.includes(X) ? B : A; }
        } else if (A.agree.length) {
          const x = Math.max.apply(null, A.agree);
          if (!B.vals.length || B.vals.includes(x)) { X = x; use = A; }
        } else if (B.agree.length) {
          const x = Math.max.apply(null, B.agree);
          if (!A.vals.length || A.vals.includes(x)) { X = x; use = B; }
        }
        const ms = Date.now() - td;
        if (X != null) {
          desat = { X, use, A, B, ms };
          console.log('🌸 [OCR] สลิปพื้นหลังสี: อ่านซ้ำได้ยอด ' + X + ' (แบบ ' + (use === A ? 'A ลบพื้นหลัง' : 'B ลบพื้นหลัง+เส้นบาง') + ' · A=' + A.agree.join(',') + ' B=' + B.agree.join(',') + ' · ' + ms + ' ms)');
        } else console.log('🌸 [OCR] อ่านซ้ำแล้ว ยอดไม่ตรงกัน/ไม่พบ -> ใช้ผลเดิม (A=' + A.vals.join(',') + ' B=' + B.vals.join(',') + ' · ' + ms + ' ms)');
      }
    } catch (e) { console.error('⚠️ [OCR] อ่านซ้ำแบบลบพื้นหลังไม่สำเร็จ:', e.message); }
  }
  if (desat) {
    const { X, use, A, B } = desat;
    // ข้อความ: ใช้ของแบบ A (ชื่อ/บัญชี/เลขที่รายการ อ่านได้ครบกว่า) · ตัดตัวเลขแบบยอดเงินที่ไม่ใช่ยอดที่อ่านตรงกันออก
    // แล้วใส่บรรทัดยอดที่อ่านตรงกันไว้ท้าย (บอทจะได้ยอดเดียว ไม่สับสนกับตัวเลขที่อ่านเพี้ยน)
    const Xs = X.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const scrub = (t) => String(t || '').split('\n').map(l => /ธรรมเนียม/.test(l) ? l : l.replace(/(?<![\d.,])(\d{1,3}(?:,\d{3})+|\d+)\.\d{2}(?!\d)/g, m => Math.abs(parseFloat(m.replace(/,/g, '')) - X) < 0.005 ? m : ' ')).join('\n');
    let outText = scrub(A.th);
    if (!moneyList(outText).includes(X)) outText += '\nจำนวน: ' + Xs + ' บาท';
    // อ่านยอดซ้ำเฉพาะกรอบยอด จากรูปแบบ B (ตัวเลขชัดกว่า เพราะลบเส้นที่ทับออกแล้ว) -> บอทเทียบอีกชั้น
    let am2;
    const chk = B && B.tsv ? B : use;
    if (chk.tsv) { try { am2 = await checkAmounts(chk.img, chk.tsv); } catch (e) {} }
    await recycleIfHeavy();
    T.end = Date.now();
    const out = { text: outText, textEng: scrub(use.en), qr, desat: use === A ? 'A' : 'B', timing: 'QR ' + (T.qr - T.s) + ' · อ่านปกติ ' + (T.eng - tPrep0) + ' · อ่านซ้ำลบพื้นหลัง ' + desat.ms + ' ms', confidence: Math.round(Number(r1.data.confidence) || 0) };
    if (am2) out.amounts = am2;
    return out;
  }
  await recycleIfHeavy();
  T.end = Date.now();
  const timing = 'QR ' + (T.qr - T.s) + (T.quick ? ' · เช็กสลิป ' + (T.quick - T.qr) : '') + (T.qr2 ? ' · QR ละเอียด ' + T.qr2 : '') + ' · เตรียมรูป ' + (T.prep - tPrep0) + ' · อ่าน ' + (T.ocr - T.prep) + (textEng ? ' · รอบ 2' + (refRetry ? ' (เช็กเลขอ้างอิง)' : '') + ' ' + (T.eng - T.ocr) : '') + (amounts && amounts.length ? ' · อ่านยอดซ้ำ ' + (T.end - T.eng) : '') + ' ms';
  const res = { text, textEng, qr, timing, confidence: Math.round(Number(r1.data.confidence) || 0) };
  if (amounts) res.amounts = amounts;
  return res;
}

process.on('unhandledRejection', (e) => console.error('⚠️ [Unhandled Rejection]', e && e.message || e));
process.on('uncaughtException', (e) => console.error('⚠️ [Uncaught Exception]', e && e.stack || e));

app.listen(PORT, () => {
  console.log('🧾 Slip OCR Server พร้อมที่พอร์ต ' + PORT + (OCR_SECRET ? '' : ' · ⚠️ ยังไม่ได้ตั้ง OCR_SECRET (จะปฏิเสธทุกคำขอ)'));
  console.log('🏷️ [OCR] เวอร์ชัน ' + OCR_VERSION);
  warmUp(); // โหลดภาษา + อุ่นเครื่องไว้ก่อน รูปแรกจะได้ไม่ช้า
  // ☕ ปลุกตัวเองทุก 10 นาที (Render ฟรีหลับเมื่อไม่มีคนเรียก 15 นาที) · ปิดได้ด้วย KEEP_AWAKE=0
  const selfUrl = String(process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
  if (selfUrl && process.env.KEEP_AWAKE !== '0') {
    setInterval(() => {
      fetch(selfUrl + '/healthz').catch(e => console.error('⚠️ [Keep-awake] ปลุกตัวเองไม่สำเร็จ:', e.message));
    }, 10 * 60 * 1000);
    console.log('☕ [Keep-awake] ปลุกตัวเองทุก 10 นาที: ' + selfUrl);
  }
});
