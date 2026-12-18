// Time Clock module for the Captain Spurling hub.
// Added 2026-12-04 at Mark's direction: crew pick their name from a
// dropdown, clock in and clock out, and a report view totals hours per
// person per day for any date range. Auth is the hub's (the router is
// mounted behind the hub sign-in), Postgres mode uses the hub's shared
// pool (tables prefixed tc_), and with no pool it falls back to its own
// JSON file under data/. Times are stored as ISO timestamps and shown
// in America/New_York.
// Extended 2026-12-04: each crew member clocks in and out with their
// own 4 digit PIN (stored only as a salted scrypt hash), and a manager
// mode behind its own PIN (also hashed, kept in tc_meta or the JSON
// settings record) can set PINs and pay rates, fix entries, close
// forgotten entries, add manual entries, and see pay in the report.
// The manager also marks the year a signed Form W-9 was received for
// each person, and likewise the year a signed Non-Disclosure
// Agreement was received; only those years are stored, never the
// forms or a tax ID. Both markers are set by hand in manager mode:
// submitting a form on the W-9 or NDA page emails the PDF to Mark and
// never changes the markers by itself. A third marker of the same
// kind records the year a signed Consent to Electronic Delivery of
// Forms 1099 was received; the manager can set or clear it by hand
// too, and it is also set on its own when a crew member signs on
// the consent page under a name that is on the crew list.
// Crew can also complete a Form W-9 on the /timeclock/w9 page: the
// values are filled into the official IRS PDF in memory and emailed
// to Mark (CC Shahzain), and are never stored or logged anywhere in
// the hub. Crew can likewise sign the Legacy Nautical Non-Disclosure
// and Non-Disparagement Agreement on the /timeclock/nda page: the
// signed agreement is built as a PDF in memory and emailed to Mark
// (CC Shahzain), and is never stored or logged anywhere in the hub.
// Crew can likewise consent to electronic delivery of their Forms
// 1099 on the /timeclock/consent1099 page: the completed consent
// form is built as a PDF in memory and emailed to Mark (CC
// Shahzain), and is never stored or logged anywhere in the hub.
// Clock in and out also capture the phone's location when the crew
// member allows it; a clock action never waits on or fails over
// location. Captured points are checked against a geofence around
// Venetian Marina (center and radius live in tc_meta / settings) and
// are shown only in the manager entries list, with map links and an
// outside the fence flag.
'use strict';
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { PDFDocument, StandardFonts } = require('pdf-lib');

const seed = require('../seeds/timeclock.json');
const TZ = 'America/New_York';

function etDateStr(iso) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}
function fmtTimeET(iso) {
  return new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
}
function fmtDayShort(dateStr) {
  return new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(dateStr + 'T12:00:00'));
}
function fmtDayLong(dateStr) {
  return new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(dateStr + 'T12:00:00'));
}
function todayET() { return etDateStr(new Date().toISOString()); }
function validDate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); }
function hoursBetween(a, b) { return (new Date(b) - new Date(a)) / 3600000; }
function round2(n) { return Math.round(n * 100) / 100; }

// ---- geofence ----
// The fence center and radius live in the settings store so they can
// be changed without a code change; these are only the seed defaults
// (Venetian Marina, 1635 N Bayshore Dr, Miami).
const GEOFENCE_DEFAULTS = { lat: 25.7919, lng: -80.1847, radiusM: 500 };
function haversineM(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const rad = d => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
// A location sent with a clock action, cleaned up. Anything missing
// or out of range means the location was not shared, and the entry
// just records that; location never blocks a clock action.
function cleanLocation(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const lat = Number(raw.lat);
  const lng = Number(raw.lng);
  if (!isFinite(lat) || !isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  const accRaw = Number(raw.acc);
  const acc = isFinite(accRaw) && accRaw >= 0 ? round2(accRaw) : null;
  return { lat, lng, acc };
}

// ---- PIN hashing: salted scrypt, never stored or logged in plain text ----
function hashSecret(value) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(value), salt, 32).toString('hex');
  return salt + ':' + hash;
}
function verifySecret(value, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split(':');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false;
  const calc = crypto.scryptSync(String(value), parts[0], 32);
  const orig = Buffer.from(parts[1], 'hex');
  return calc.length === orig.length && crypto.timingSafeEqual(calc, orig);
}

// ---- Eastern wall clock helpers ----
// Manager entry forms use datetime-local inputs whose values are Eastern
// wall times (the app displays everything in Eastern), so convert both
// ways explicitly instead of trusting the device timezone.
function etWallInput(iso) {
  if (!iso) return '';
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = {};
  for (const part of f.formatToParts(new Date(iso))) p[part.type] = part.value;
  return p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute;
}
function etWallToUtcIso(wall) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(wall || '').trim());
  if (!m) return null;
  const wallMs = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  let utc = wallMs;
  for (let i = 0; i < 3; i++) {
    const p = {};
    for (const part of f.formatToParts(new Date(utc))) p[part.type] = part.value;
    const etAsUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
    utc = wallMs - (etAsUtc - utc);
  }
  return new Date(utc).toISOString();
}

// ---- manager session cookie ----
// Same shape as the hub sign-in cookie: an expiry plus an HMAC of it,
// signed with a key derived from the app password, scoped to /timeclock.
const MGR_COOKIE = 'tcmgr';
const MGR_SECRET = crypto.createHash('sha256').update(String(process.env.APP_PASSWORD || '') + ':tc-manager').digest('hex');
const MGR_TTL_MS = 30 * 60 * 1000;
function mgrSign(v) { return crypto.createHmac('sha256', MGR_SECRET).update(v).digest('hex'); }
function managerUnlocked(req) {
  const c = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(MGR_COOKIE + '='));
  if (!c) return false;
  const val = c.slice(MGR_COOKIE.length + 1);
  const dot = val.lastIndexOf('.');
  if (dot < 1) return false;
  const exp = val.slice(0, dot);
  const mac = val.slice(dot + 1);
  if (!exp || !mac || Number(exp) < Date.now()) return false;
  return mgrSign(exp) === mac;
}
function setManagerCookie(res) {
  const exp = String(Date.now() + MGR_TTL_MS);
  res.setHeader('Set-Cookie', MGR_COOKIE + '=' + exp + '.' + mgrSign(exp) + '; Path=/timeclock; HttpOnly; SameSite=Lax; Max-Age=' + Math.floor(MGR_TTL_MS / 1000));
}
function clearManagerCookie(res) {
  res.setHeader('Set-Cookie', MGR_COOKIE + '=; Path=/timeclock; HttpOnly; SameSite=Lax; Max-Age=0');
}
function requireManager(req, res, next) {
  if (managerUnlocked(req)) return next();
  return res.status(401).json({ error: 'Manager mode is locked. Enter the manager PIN to continue.' });
}

// ---- Form W-9 filling ----
// The blank official template (Rev. March 2024, from irs.gov) is kept
// in the repo at templates/fw9.pdf and loaded once, then reused for
// every submission. Submitted values exist only in the request and in
// the in-memory PDF that is emailed to Mark; they are never written
// to the database, to disk, or to any log.
const W9_TEMPLATE = path.join(__dirname, '..', 'templates', 'fw9.pdf');
const LEGACY_LOGO = path.join(__dirname, '..', 'templates', 'legacy-logo.png');
let w9TemplateBytes = null;
function loadW9Template() {
  if (!w9TemplateBytes) w9TemplateBytes = fs.readFileSync(W9_TEMPLATE);
  return w9TemplateBytes;
}
const W9_FIELDS = {
  name: 'topmostSubform[0].Page1[0].f1_01[0]',
  businessName: 'topmostSubform[0].Page1[0].f1_02[0]',
  llcLetter: 'topmostSubform[0].Page1[0].Boxes3a-b_ReadOrder[0].f1_03[0]',
  otherText: 'topmostSubform[0].Page1[0].Boxes3a-b_ReadOrder[0].f1_04[0]',
  address: 'topmostSubform[0].Page1[0].Address_ReadOrder[0].f1_07[0]',
  cityStateZip: 'topmostSubform[0].Page1[0].Address_ReadOrder[0].f1_08[0]',
  ssn: [
    'topmostSubform[0].Page1[0].f1_11[0]',
    'topmostSubform[0].Page1[0].f1_12[0]',
    'topmostSubform[0].Page1[0].f1_13[0]',
  ],
  ein: [
    'topmostSubform[0].Page1[0].f1_14[0]',
    'topmostSubform[0].Page1[0].f1_15[0]',
  ],
};
const W9_CLASS_BOXES = {
  individual: 'topmostSubform[0].Page1[0].Boxes3a-b_ReadOrder[0].c1_1[0]',
  'c-corp': 'topmostSubform[0].Page1[0].Boxes3a-b_ReadOrder[0].c1_1[1]',
  's-corp': 'topmostSubform[0].Page1[0].Boxes3a-b_ReadOrder[0].c1_1[2]',
  partnership: 'topmostSubform[0].Page1[0].Boxes3a-b_ReadOrder[0].c1_1[3]',
  trust: 'topmostSubform[0].Page1[0].Boxes3a-b_ReadOrder[0].c1_1[4]',
  llc: 'topmostSubform[0].Page1[0].Boxes3a-b_ReadOrder[0].c1_1[5]',
  other: 'topmostSubform[0].Page1[0].Boxes3a-b_ReadOrder[0].c1_1[6]',
};

async function fillW9Pdf(v) {
  const doc = await PDFDocument.load(loadW9Template());
  const form = doc.getForm();
  const setText = (fieldName, value) => {
    if (value) form.getTextField(fieldName).setText(String(value));
  };
  setText(W9_FIELDS.name, v.name);
  setText(W9_FIELDS.businessName, v.businessName);
  const box = W9_CLASS_BOXES[v.classification];
  if (box) form.getCheckBox(box).check();
  if (v.classification === 'llc') setText(W9_FIELDS.llcLetter, v.llcLetter);
  if (v.classification === 'other') setText(W9_FIELDS.otherText, v.otherText);
  setText(W9_FIELDS.address, v.address);
  setText(W9_FIELDS.cityStateZip, v.city + ', ' + v.state + ' ' + v.zip);
  if (v.tinType === 'ssn') {
    setText(W9_FIELDS.ssn[0], v.tin.slice(0, 3));
    setText(W9_FIELDS.ssn[1], v.tin.slice(3, 5));
    setText(W9_FIELDS.ssn[2], v.tin.slice(5, 9));
  } else {
    setText(W9_FIELDS.ein[0], v.tin.slice(0, 2));
    setText(W9_FIELDS.ein[1], v.tin.slice(2, 9));
  }
  const helvetica = await doc.embedFont(StandardFonts.Helvetica);
  form.updateFieldAppearances(helvetica);
  // The official PDF has no fillable signature field, so the typed
  // signature and the date are drawn on the signature line instead.
  const page = doc.getPage(0);
  const sigFont = await doc.embedFont(StandardFonts.TimesRomanItalic);
  page.drawText(v.signatureName, { x: 150, y: 192, size: 14, font: sigFont });
  const [yy, mm, dd] = v.date.split('-');
  page.drawText(mm + '/' + dd + '/' + yy, { x: 435, y: 192, size: 11, font: helvetica });
  return doc.save();
}

// ---- Non-Disclosure Agreement PDF ----
// There is no template file for the Legacy Nautical Non-Disclosure and
// Non-Disparagement Agreement, so the complete agreement is laid out
// from text with pdf-lib: title, the six sections, and the signature
// blocks, following the signed Legacy agreement document dated
// Dec 4th 2026 (the date line in the introduction is that fixed
// agreement date, not the signing date). The Receiving Party name,
// typed signature, and signing date are filled in. The Disclosing
// Party (Legacy Nautical) signature and date lines are left blank for
// countersignature. The submitted values exist only in the request
// and in the in-memory PDF that is emailed to Mark; they are never
// written to the database, to disk, or to any log.
const NDA_AGREEMENT_DATE = 'Dec 4th 2026';
function ndaShortDate(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
  if (!m) return String(ymd || '');
  return m[2] + '/' + m[3] + '/' + m[1];
}
function ndaWrapLines(text, font, size, maxWidth) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const w of words) {
    const trial = line ? line + ' ' + w : w;
    if (!line || font.widthOfTextAtSize(trial, size) <= maxWidth) line = trial;
    else { lines.push(line); line = w; }
  }
  if (line) lines.push(line);
  return lines;
}

// Payroll summary PDF (2026-12-15): one clean page per employee. The
// Legacy logo at the top, the days worked as single lines, and one
// total line: total hours x pay rate = total pay. Nothing else.
async function buildPayrollPdf(person, rep) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const W = 612;
  const H = 792;
  const M = 64;
  const page = doc.addPage([W, H]);
  let y = H - 56;
  const money = n => '$' + Number(n).toFixed(2);
  const hrs = n => String(Math.round(Number(n) * 100) / 100);
  const centered = (text, size, f) => {
    page.drawText(text, { x: (W - f.widthOfTextAtSize(text, size)) / 2, y: y - size, size, font: f });
    y -= size * 1.8;
  };
  const line = (text, size, f) => { page.drawText(text, { x: M, y: y - size, size, font: f }); y -= size * 1.9; };
  const rule = () => {
    y -= 2;
    page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.8 });
    y -= 16;
  };
  try {
    if (fs.existsSync(LEGACY_LOGO)) {
      const logo = await doc.embedPng(fs.readFileSync(LEGACY_LOGO));
      const h = 92;
      const w = h * (logo.width / logo.height);
      page.drawImage(logo, { x: (W - w) / 2, y: y - h, width: w, height: h });
      y -= h + 14;
    }
  } catch (e) { /* the logo is decoration; the summary still prints */ }
  centered('Payroll Summary', 17, bold);
  centered('Starship V', 11.5, font);
  y -= 6;
  line('Employee: ' + person.name, 12, bold);
  line('Period: ' + fmtDayLong(rep.from) + ' to ' + fmtDayLong(rep.to), 11.5, font);
  rule();
  for (const d of rep.days) {
    const when = d.stillClockedIn ? 'still clocked in' : fmtTimeET(d.clockIn) + ' to ' + fmtTimeET(d.clockOut);
    let text = fmtDayLong(d.date) + ': ' + when + ', ' + hrs(d.hours) + ' hrs';
    if (d.pay !== null && d.pay !== undefined) text += ', ' + money(d.pay);
    line(text, 11.5, font);
  }
  rule();
  line('Total: ' + hrs(rep.totalHours) + ' hrs x ' + money(rep.rate) + ' per hour = ' + money(rep.pay), 13, bold);
  y -= 10;
  line('Thank you for your work aboard Starship V.', 11, font);
  return await doc.save();
}

async function buildNdaPdf(v) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const sigFont = await doc.embedFont(StandardFonts.TimesRomanItalic);
  const W = 612;
  const H = 792;
  const M = 64;
  const maxW = W - 2 * M;
  let page = doc.addPage([W, H]);
  let y = H - M;
  const ensure = h => { if (y - h < M) { page = doc.addPage([W, H]); y = H - M; } };
  const para = (text, opts = {}) => {
    const f = opts.font || font;
    const size = opts.size || 11;
    const leading = opts.leading || size * 1.45;
    const indent = opts.indent || 0;
    for (const ln of ndaWrapLines(text, f, size, maxW - indent)) {
      ensure(leading);
      page.drawText(ln, { x: M + indent, y: y - size, size, font: f });
      y -= leading;
    }
    y -= opts.after === undefined ? 8 : opts.after;
  };
  const heading = text => para(text, { font: bold, size: 11.5, after: 4 });
  const centered = (text, size, f) => {
    ensure(size * 1.7);
    page.drawText(text, { x: (W - f.widthOfTextAtSize(text, size)) / 2, y: y - size, size, font: f });
    y -= size * 1.7;
  };
  // A "Label: ____" line for the blank countersignature fields.
  const blankLine = label => {
    ensure(26);
    page.drawText(label, { x: M, y: y - 11, size: 11, font });
    const lx = M + font.widthOfTextAtSize(label, 11) + 4;
    page.drawLine({ start: { x: lx, y: y - 12 }, end: { x: lx + 220, y: y - 12 }, thickness: 0.7 });
    y -= 26;
  };
  // A "Label: value" line, the value in the signature script font.
  const signedLine = (label, value) => {
    ensure(26);
    page.drawText(label, { x: M, y: y - 11, size: 11, font });
    const lx = M + font.widthOfTextAtSize(label, 11) + 4;
    page.drawText(value, { x: lx, y: y - 12.5, size: 13.5, font: sigFont });
    page.drawLine({ start: { x: lx, y: y - 14 }, end: { x: lx + 220, y: y - 14 }, thickness: 0.7 });
    y -= 26;
  };

  centered('NON-DISCLOSURE AND NON DISPARAGEMENT AGREEMENT', 13, bold);
  y -= 6;
  para('This Non-Disclosure and Non-Disparagement Agreement (\u201cAgreement\u201d) is made and entered into as of ' + NDA_AGREEMENT_DATE + ' by and between:', { after: 10 });
  para('Legacy Nautical', { font: bold, after: 2 });
  para('(\u201cDisclosing Party\u201d)', { after: 10 });
  para('and', { after: 6 });
  para(v.name, { font: bold, after: 2 });
  para('(\u201cReceiving Party\u201d)', { after: 14 });

  heading('1. Definition of Confidential Information');
  para('For purposes of this Agreement, \u201cConfidential Information\u201d means any and all information disclosed by the Disclosing Party to the Receiving Party, whether in written, oral, electronic, or other form, that is designated as confidential or that reasonably should be understood to be confidential. This includes, but is not limited to, business strategies, financial information, operational procedures, customer lists, and personal information.');

  heading('2. Obligations of Receiving Party');
  para('The Receiving Party agrees to:', { after: 4 });
  para('a. Maintain the confidentiality of the Confidential Information and not disclose it to any third parties without the prior written consent of the Disclosing Party.', { indent: 18, after: 4 });
  para('b. Take all reasonable precautions to protect the confidentiality of the Confidential Information. Including all conversation on board with guests.', { indent: 18, after: 4 });
  para('c. No contact information will be exchanged between guests or clients. Adding guests or clients on Instagram or any other platform is not allowed.', { indent: 18 });

  heading('3. Non-Disparagement');
  para('The Receiving Party agrees not to make any statements, whether written or oral, that disparage or negatively affect the Disclosing Party\u2019s reputation, business, or personal character. This obligation applies to any communication with third parties, including but not limited to, social media, professional networks, and personal conversations.');

  heading('4. Duration');
  para('The obligations of the Receiving Party under this Agreement shall continue indefinitely, even after the termination of employment.');

  heading('5. Governing Law');
  para('This Agreement shall be governed by and construed in accordance with the laws of the State of Florida.');

  heading('6. Entire Agreement');
  para('This Agreement constitutes the entire agreement between the parties concerning the subject matter hereof and supersedes all prior agreements and understandings, whether written or oral, relating to that subject matter.');

  para('IN WITNESS WHEREOF, the parties hereto have executed this Non-Disclosure and Non-Disparagement Agreement as of the date first above written.', { after: 16 });

  para('Disclosing Party:', { font: bold, after: 6 });
  para('Legacy Nautical', { after: 12 });
  blankLine('Signature:');
  blankLine('Date:');
  y -= 10;
  para('Receiving Party:', { font: bold, after: 6 });
  para('Name: ' + v.name, { after: 12 });
  para('Date: ' + ndaShortDate(v.date), { after: 12 });
  signedLine('Signature:', v.signatureName);

  return doc.save();
}

// ---- 1099 electronic delivery consent PDF ----
// There is no template file for the Consent to Electronic Delivery of
// Forms 1099 either, so the form is laid out from text with pdf-lib,
// following the consent form Mark provided: the IRS Publication 1179
// introduction, the recipient name and the checked consent box, the
// nine disclosure points under Important Disclosure Information, the
// payer contact email and address (points 10 and 11), and the
// recipient signature block. The payer name is left blank on a
// line, as on the form Mark provided. The submitted values exist
// only in the request and in
// the in-memory PDF that is emailed to Mark; the only thing kept is
// the year marker on the person's crew list record.
async function buildConsent1099Pdf(v) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const sigFont = await doc.embedFont(StandardFonts.TimesRomanItalic);
  const W = 612;
  const H = 792;
  const M = 64;
  const maxW = W - 2 * M;
  let page = doc.addPage([W, H]);
  let y = H - M;
  const ensure = h => { if (y - h < M) { page = doc.addPage([W, H]); y = H - M; } };
  const para = (text, opts = {}) => {
    const f = opts.font || font;
    const size = opts.size || 11;
    const leading = opts.leading || size * 1.45;
    const indent = opts.indent || 0;
    for (const ln of ndaWrapLines(text, f, size, maxW - indent)) {
      ensure(leading);
      page.drawText(ln, { x: M + indent, y: y - size, size, font: f });
      y -= leading;
    }
    y -= opts.after === undefined ? 8 : opts.after;
  };
  const heading = text => para(text, { font: bold, size: 11.5, after: 4 });
  const centered = (text, size, f) => {
    ensure(size * 1.7);
    page.drawText(text, { x: (W - f.widthOfTextAtSize(text, size)) / 2, y: y - size, size, font: f });
    y -= size * 1.7;
  };
  // A "Label: ____" line for the blank payer name field.
  const blankLine = label => {
    ensure(26);
    page.drawText(label, { x: M, y: y - 11, size: 11, font });
    const lx = M + font.widthOfTextAtSize(label, 11) + 4;
    page.drawLine({ start: { x: lx, y: y - 12 }, end: { x: lx + 220, y: y - 12 }, thickness: 0.7 });
    y -= 26;
  };
  // A "Label: value" line, the value in the signature script font.
  const signedLine = (label, value) => {
    ensure(26);
    page.drawText(label, { x: M, y: y - 11, size: 11, font });
    const lx = M + font.widthOfTextAtSize(label, 11) + 4;
    page.drawText(value, { x: lx, y: y - 12.5, size: 13.5, font: sigFont });
    page.drawLine({ start: { x: lx, y: y - 14 }, end: { x: lx + 220, y: y - 14 }, thickness: 0.7 });
    y -= 26;
  };
  // The consent line: "2) Consent to electronic delivery:" followed
  // by a small box with an X in it and the word Yes.
  const consentLine = () => {
    ensure(26);
    const label = '2) Consent to electronic delivery:';
    page.drawText(label, { x: M, y: y - 11, size: 11, font });
    const bx = M + font.widthOfTextAtSize(label, 11) + 8;
    page.drawLine({ start: { x: bx, y: y - 13 }, end: { x: bx + 11, y: y - 13 }, thickness: 0.8 });
    page.drawLine({ start: { x: bx, y: y - 2 }, end: { x: bx + 11, y: y - 2 }, thickness: 0.8 });
    page.drawLine({ start: { x: bx, y: y - 13 }, end: { x: bx, y: y - 2 }, thickness: 0.8 });
    page.drawLine({ start: { x: bx + 11, y: y - 13 }, end: { x: bx + 11, y: y - 2 }, thickness: 0.8 });
    page.drawText('X', { x: bx + 2.4, y: y - 11.5, size: 9.5, font: bold });
    page.drawText('Yes', { x: bx + 17, y: y - 11, size: 11, font });
    y -= 26;
  };

  centered('CONSENT TO ELECTRONIC DELIVERY OF FORMS 1099', 13, bold);
  y -= 6;
  blankLine('Name of Payer:');
  y -= 2;
  para('Publication 1179 of the Internal Revenue Service requires a Payer to receive affirmative consent from recipients in order to deliver Forms 1099 electronically. This correspondence will provide you with disclosures required under IRS requirements. If after reading the disclosures below you choose to have your 1099 delivered electronically, please return this consent form.', { after: 12 });
  para('1) Name of Recipient: ' + v.name, { after: 6 });
  consentLine();
  y -= 4;

  heading('IMPORTANT DISCLOSURE INFORMATION');
  para('1) If you do not consent to electronic delivery, you will receive a paper 1099 in the mail, which will be delivered to the address that we currently have on file.', { after: 6 });
  para('2) Your consent to electronic delivery will apply to all future 1099s unless consent is withdrawn by you (see point 4 below).', { after: 6 });
  para('3) If for any reason you would like a paper copy of your 1099 after you have consented to electronic delivery, you may submit a request via e-mail (see #10 below) or send a written request to (see #11 below). Requesting a paper copy of your 1099 will not be treated as a withdrawal of consent.', { after: 6 });
  para('4) If you would like to withdraw your consent to electronic delivery, you may submit a notice via e-mail (see #10 below) or send a written request to (see #11 below). Your consent is considered withdrawn on the date the Payer receives your written request to withdraw consent. The Payer will confirm the withdrawal and its effective date in writing. A withdrawal of consent does not apply to a 1099 that was e-mailed to you in accordance with IRS Requirements before the effective date of the withdrawal of consent.', { after: 6 });
  para('5) The Payer will cease providing Forms 1099 to you electronically if you provide a notice to withdraw consent, if you are no longer a Recipient or if regulations change to prohibit the form of delivery.', { after: 6 });
  para('6) If you need to update your contact information that we have on file, e-mail the update to (see #10 below).', { after: 6 });
  para('7) We will notify you if there are any changes to the contact information of the Payer.', { after: 6 });
  para('8) You will need a computer, printer and Adobe Acrobat software to access, print and retain your 1099.', { after: 6 });
  para('9) Your 1099 may be required to be printed and attached to a federal, state or local income tax return.', { after: 12 });
  para('10) Contact email: info@legacyyachtcharters.com', { after: 6 });
  para('11) Contact address: 888 Biscayne Blvd, unit 3909, Miami, FL, 33132', { after: 16 });

  para('Sincerely yours,', { after: 18 });
  signedLine('Recipient\u2019s signature:', v.signatureName);
  para('Date: ' + ndaShortDate(v.date), { after: 12 });

  return doc.save();
}

function createTimeClock({ pool, dataFile, requireAuth }) {
  const router = express.Router();
  let store;

  async function init() {
    if (pool) {
      await pool.query(`CREATE TABLE IF NOT EXISTS tc_people (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS tc_entries (
        id SERIAL PRIMARY KEY,
        person_id INTEGER NOT NULL REFERENCES tc_people(id),
        person_name TEXT NOT NULL,
        clock_in TIMESTAMPTZ NOT NULL DEFAULT now(),
        clock_out TIMESTAMPTZ
      )`);
      // Graceful additions for PINs, pay rates and module settings: safe
      // to run against the already-live tables.
      await pool.query('ALTER TABLE tc_people ADD COLUMN IF NOT EXISTS pin_hash TEXT');
      await pool.query('ALTER TABLE tc_people ADD COLUMN IF NOT EXISTS pay_rate NUMERIC(10,2)');
      // Email address on the employee profile (added 2026-12-15): the
      // payroll summary email from the hours report goes to this address.
      await pool.query('ALTER TABLE tc_people ADD COLUMN IF NOT EXISTS email TEXT');
      // W-9 tracking is only a year marker (the year a signed Form W-9
      // was received). The form itself and any tax ID numbers are never
      // stored in the hub.
      await pool.query('ALTER TABLE tc_people ADD COLUMN IF NOT EXISTS w9_year INTEGER');
      // NDA tracking is the same kind of year marker: the year a
      // signed Non-Disclosure Agreement was received. The agreement
      // itself is never stored in the hub.
      await pool.query('ALTER TABLE tc_people ADD COLUMN IF NOT EXISTS nda_year INTEGER');
      // 1099 consent tracking is the same kind of year marker: the
      // year a signed Consent to Electronic Delivery of Forms 1099
      // was received. The form itself is never stored in the hub.
      await pool.query('ALTER TABLE tc_people ADD COLUMN IF NOT EXISTS consent1099_year INTEGER');
      // Location captured at clock in and out, when the crew member's
      // phone shares it. Null columns mean the location was not shared.
      await pool.query('ALTER TABLE tc_entries ADD COLUMN IF NOT EXISTS in_lat DOUBLE PRECISION');
      await pool.query('ALTER TABLE tc_entries ADD COLUMN IF NOT EXISTS in_lng DOUBLE PRECISION');
      await pool.query('ALTER TABLE tc_entries ADD COLUMN IF NOT EXISTS in_acc DOUBLE PRECISION');
      await pool.query('ALTER TABLE tc_entries ADD COLUMN IF NOT EXISTS out_lat DOUBLE PRECISION');
      await pool.query('ALTER TABLE tc_entries ADD COLUMN IF NOT EXISTS out_lng DOUBLE PRECISION');
      await pool.query('ALTER TABLE tc_entries ADD COLUMN IF NOT EXISTS out_acc DOUBLE PRECISION');
      await pool.query(`CREATE TABLE IF NOT EXISTS tc_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`);
      // Employee page (added 2026-12-15 at Mark's direction): each crew
      // member gets a to-do list, a checklist, and a free-text notes
      // block, so that material lives on its own page instead of
      // cluttering the time clock page.
      await pool.query(`CREATE TABLE IF NOT EXISTS tc_tasks (
        id SERIAL PRIMARY KEY,
        person_id INTEGER NOT NULL REFERENCES tc_people(id),
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        done BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS tc_notes (
        person_id INTEGER PRIMARY KEY REFERENCES tc_people(id),
        notes TEXT NOT NULL DEFAULT '',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      // Streaming service credentials (added 2026-12-15 at Mark's
      // direction): a manager-only sub-page off the manager section.
      // Every API route for it sits behind the manager PIN unlock.
      await pool.query(`CREATE TABLE IF NOT EXISTS tc_streaming (
        id SERIAL PRIMARY KEY,
        service TEXT NOT NULL,
        username TEXT NOT NULL DEFAULT '',
        password TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      // Seed people are reconciled on every boot, not just into an
      // empty table: anyone named in seeds/timeclock.json who is not
      // on the list yet is added (no PIN, no rate; the manager sets
      // those). Existing people are never touched by this.
      for (const name of seed.people) {
        await pool.query('INSERT INTO tc_people (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [name]);
      }
      store = { mode: 'pg', pool };
    } else {
      let data;
      if (fs.existsSync(dataFile)) {
        data = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      } else {
        data = {
          nextPersonId: seed.people.length + 1,
          nextEntryId: 1,
          people: seed.people.map((name, i) => ({ id: i + 1, name })),
          entries: [],
        };
      }
      // Normalize older files: every person gains pinHash, payRate,
      // w9Year, ndaYear and consent1099Year slots and the data gains
      // a settings record, without losing data.
      data.settings = data.settings || {};
      data.people = (data.people || []).map(p => ({
        id: p.id,
        name: p.name,
        pinHash: p.pinHash || null,
        payRate: p.payRate === undefined || p.payRate === null || p.payRate === '' ? null : Number(p.payRate),
        email: p.email || null,
        w9Year: p.w9Year === undefined || p.w9Year === null || p.w9Year === '' ? null : Number(p.w9Year),
        ndaYear: p.ndaYear === undefined || p.ndaYear === null || p.ndaYear === '' ? null : Number(p.ndaYear),
        consent1099Year: p.consent1099Year === undefined || p.consent1099Year === null || p.consent1099Year === '' ? null : Number(p.consent1099Year),
      }));
      data.entries = (data.entries || []).map(e => ({ ...e, inLoc: e.inLoc || null, outLoc: e.outLoc || null }));
      data.tasks = (data.tasks || []).map(t => ({ id: t.id, personId: t.personId, kind: t.kind, text: t.text, done: !!t.done }));
      data.notes = data.notes || {};
      data.nextTaskId = data.nextTaskId || (data.tasks.reduce((m, t) => Math.max(m, t.id), 0) + 1);
      data.streaming = (data.streaming || []).map(x => ({ id: x.id, service: x.service, username: x.username || '', password: x.password || '', notes: x.notes || '' }));
      data.nextStreamingId = data.nextStreamingId || (data.streaming.reduce((m, x) => Math.max(m, x.id), 0) + 1);
      data.nextPersonId = data.nextPersonId || (data.people.reduce((m, p) => Math.max(m, p.id), 0) + 1);
      // Same seed reconcile as the Postgres path: add any seed person
      // who is missing (no PIN, no rate; the manager sets those).
      for (const name of seed.people) {
        if (!data.people.some(p => p.name === name)) {
          data.people.push({ id: data.nextPersonId++, name, pinHash: null, payRate: null, email: null, w9Year: null, ndaYear: null, consent1099Year: null });
        }
      }
      data.nextEntryId = data.nextEntryId || (data.entries.reduce((m, e) => Math.max(m, e.id), 0) + 1);
      store = { mode: 'file', file: dataFile, data };
      saveFile();
    }
    // Seed the geofence (center and radius) into settings when absent,
    // so it can be adjusted later without a code change.
    if (!(await getSetting('geofence'))) {
      await setSetting('geofence', JSON.stringify(GEOFENCE_DEFAULTS));
    }
  }

  function saveFile() {
    if (store.mode === 'file') fs.writeFileSync(store.file, JSON.stringify(store.data, null, 1));
  }

  function rowToPerson(r) {
    const rate = r.pay_rate !== undefined ? r.pay_rate : r.payRate;
    const w9 = r.w9_year !== undefined ? r.w9_year : r.w9Year;
    const nda = r.nda_year !== undefined ? r.nda_year : r.ndaYear;
    const c1099 = r.consent1099_year !== undefined ? r.consent1099_year : r.consent1099Year;
    return {
      id: r.id,
      name: r.name,
      pinHash: (r.pin_hash !== undefined ? r.pin_hash : r.pinHash) || null,
      payRate: rate === null || rate === undefined || rate === '' ? null : Number(rate),
      email: r.email || null,
      w9Year: w9 === null || w9 === undefined || w9 === '' ? null : Number(w9),
      ndaYear: nda === null || nda === undefined || nda === '' ? null : Number(nda),
      consent1099Year: c1099 === null || c1099 === undefined || c1099 === '' ? null : Number(c1099),
    };
  }
  function publicPerson(p) { return { id: p.id, name: p.name, hasPin: !!p.pinHash }; }
  function managerPerson(p) { return { id: p.id, name: p.name, hasPin: !!p.pinHash, payRate: p.payRate, email: p.email || null, w9Year: p.w9Year, ndaYear: p.ndaYear, consent1099Year: p.consent1099Year }; }
  // One captured location off a stored row, from either the Postgres
  // columns (in_lat / in_lng / in_acc) or the JSON field (inLoc).
  function entryLoc(r, pgPrefix, jsKey) {
    if (r[pgPrefix + '_lat'] !== undefined && r[pgPrefix + '_lat'] !== null) {
      return {
        lat: Number(r[pgPrefix + '_lat']),
        lng: Number(r[pgPrefix + '_lng']),
        acc: r[pgPrefix + '_acc'] === null || r[pgPrefix + '_acc'] === undefined ? null : Number(r[pgPrefix + '_acc']),
      };
    }
    const loc = r[jsKey];
    if (loc && isFinite(Number(loc.lat)) && isFinite(Number(loc.lng))) {
      return { lat: Number(loc.lat), lng: Number(loc.lng), acc: loc.acc === null || loc.acc === undefined ? null : Number(loc.acc) };
    }
    return null;
  }
  function rowToEntry(r) {
    const ci = r.clock_in !== undefined ? r.clock_in : r.clockIn;
    const co = r.clock_out !== undefined ? r.clock_out : r.clockOut;
    return {
      id: r.id,
      personId: r.person_id !== undefined ? r.person_id : r.personId,
      name: r.person_name !== undefined ? r.person_name : r.name,
      clockIn: ci instanceof Date ? ci.toISOString() : ci,
      clockOut: co ? (co instanceof Date ? co.toISOString() : co) : null,
      inLoc: entryLoc(r, 'in', 'inLoc'),
      outLoc: entryLoc(r, 'out', 'outLoc'),
    };
  }
  // Manager-facing view of one captured location: whether it was
  // shared, how far it sits from the geofence center, whether it is
  // inside the fence, and a Google Maps link for the point.
  function locView(loc, fence) {
    if (!loc) return { shared: false };
    const distanceM = fence ? Math.round(haversineM(loc.lat, loc.lng, fence.lat, fence.lng)) : null;
    return {
      shared: true,
      lat: loc.lat,
      lng: loc.lng,
      acc: loc.acc,
      distanceM,
      inside: distanceM === null ? null : distanceM <= fence.radiusM,
      mapsUrl: 'https://www.google.com/maps?q=' + loc.lat + ',' + loc.lng,
    };
  }
  function managerEntry(e, fence) {
    const inLoc = locView(e.inLoc, fence);
    const outLoc = locView(e.outLoc, fence);
    return {
      id: e.id,
      personId: e.personId,
      name: e.name,
      clockIn: e.clockIn,
      clockOut: e.clockOut,
      clockInEt: etWallInput(e.clockIn),
      clockOutEt: etWallInput(e.clockOut),
      hours: e.clockOut ? round2(hoursBetween(e.clockIn, e.clockOut)) : null,
      stillClockedIn: !e.clockOut,
      inLoc,
      outLoc,
      outsideFence: inLoc.inside === false || outLoc.inside === false,
    };
  }

  async function listPeople() {
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query('SELECT * FROM tc_people ORDER BY name ASC');
      return rows.map(rowToPerson);
    }
    return [...store.data.people].sort((a, b) => a.name.localeCompare(b.name)).map(rowToPerson);
  }

  async function listEntries() {
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query('SELECT * FROM tc_entries ORDER BY clock_in ASC, id ASC');
      return rows.map(rowToEntry);
    }
    return [...store.data.entries]
      .sort((a, b) => (a.clockIn < b.clockIn ? -1 : a.clockIn > b.clockIn ? 1 : a.id - b.id))
      .map(rowToEntry);
  }

  async function findPerson(name) {
    const people = await listPeople();
    return people.find(p => p.name.toLowerCase() === String(name || '').trim().toLowerCase()) || null;
  }
  async function findPersonById(id) {
    const people = await listPeople();
    return people.find(p => p.id === Number(id)) || null;
  }

  async function getSetting(key) {
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query('SELECT value FROM tc_meta WHERE key=$1', [key]);
      return rows.length ? rows[0].value : null;
    }
    return store.data.settings[key] || null;
  }
  async function setSetting(key, value) {
    if (store.mode === 'pg') {
      await store.pool.query(
        'INSERT INTO tc_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value',
        [key, value]);
    } else {
      store.data.settings[key] = value;
      saveFile();
    }
  }

  // The geofence from settings, falling back to the seed defaults if
  // the stored value is missing or unusable.
  async function getGeofence() {
    try {
      const raw = await getSetting('geofence');
      if (raw) {
        const g = JSON.parse(raw);
        const lat = Number(g.lat);
        const lng = Number(g.lng);
        const radiusM = Number(g.radiusM);
        if (isFinite(lat) && isFinite(lng) && isFinite(radiusM) && radiusM > 0) return { lat, lng, radiusM };
      }
    } catch (e) { /* fall through to the defaults */ }
    return { ...GEOFENCE_DEFAULTS };
  }

  async function getState() {
    const people = await listPeople();
    const entries = await listEntries();
    const open = entries.filter(e => !e.clockOut)
      .map(e => ({ id: e.id, name: e.name, clockIn: e.clockIn }));
    return { people: people.map(publicPerson), open, today: todayET() };
  }

  // A person's own PIN gates both clock actions. No PIN set yet means
  // the manager has to set one up first; a wrong PIN changes nothing.
  function checkPersonPin(person, pin) {
    if (!person.pinHash) {
      throw new Error(person.name + ' does not have a PIN yet. Please see the manager to get one set up.');
    }
    if (!/^\d{4}$/.test(String(pin || '')) || !verifySecret(String(pin), person.pinHash)) {
      throw new Error('That PIN does not match. Please try again.');
    }
  }

  async function clockIn(name, pin, rawLocation) {
    const person = await findPerson(name);
    if (!person) throw new Error('Pick a name from the list first.');
    checkPersonPin(person, pin);
    const entries = await listEntries();
    if (entries.some(e => e.personId === person.id && !e.clockOut)) {
      throw new Error(person.name + ' is already clocked in.');
    }
    const loc = cleanLocation(rawLocation);
    const now = new Date().toISOString();
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query(
        'INSERT INTO tc_entries (person_id, person_name, clock_in, in_lat, in_lng, in_acc) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
        [person.id, person.name, now, loc ? loc.lat : null, loc ? loc.lng : null, loc ? loc.acc : null]);
      return { id: rows[0].id, name: person.name, clockIn: now, locationShared: !!loc };
    }
    const entry = { id: store.data.nextEntryId++, personId: person.id, name: person.name, clockIn: now, clockOut: null, inLoc: loc, outLoc: null };
    store.data.entries.push(entry);
    saveFile();
    return { id: entry.id, name: entry.name, clockIn: entry.clockIn, locationShared: !!loc };
  }

  async function clockOut(name, pin, rawLocation) {
    const person = await findPerson(name);
    if (!person) throw new Error('Pick a name from the list first.');
    checkPersonPin(person, pin);
    const entries = await listEntries();
    const open = entries.find(e => e.personId === person.id && !e.clockOut);
    if (!open) throw new Error(person.name + ' is not clocked in right now.');
    const loc = cleanLocation(rawLocation);
    const now = new Date().toISOString();
    if (store.mode === 'pg') {
      await store.pool.query('UPDATE tc_entries SET clock_out=$1, out_lat=$2, out_lng=$3, out_acc=$4 WHERE id=$5',
        [now, loc ? loc.lat : null, loc ? loc.lng : null, loc ? loc.acc : null, open.id]);
    } else {
      const e = store.data.entries.find(x => x.id === open.id);
      if (e) { e.clockOut = now; e.outLoc = loc; }
      saveFile();
    }
    return { id: open.id, name: person.name, clockIn: open.clockIn, clockOut: now, hours: round2(hoursBetween(open.clockIn, now)), locationShared: !!loc };
  }

  async function addPerson(name) {
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Enter a name to add.');
    if (clean.length > 60) throw new Error('That name is too long.');
    if (await findPerson(clean)) throw new Error(clean + ' is already on the list.');
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query('INSERT INTO tc_people (name) VALUES ($1) RETURNING id', [clean]);
      return { id: rows[0].id, name: clean };
    }
    const person = { id: store.data.nextPersonId++, name: clean, pinHash: null, payRate: null, email: null, w9Year: null, ndaYear: null, consent1099Year: null };
    store.data.people.push(person);
    saveFile();
    return { id: person.id, name: person.name };
  }

  async function setPersonPin(id, pin) {
    const person = await findPersonById(id);
    if (!person) throw new Error('That person is not on the list.');
    if (!/^\d{4}$/.test(String(pin || ''))) throw new Error('A PIN is exactly 4 digits.');
    const hash = hashSecret(String(pin));
    if (store.mode === 'pg') {
      await store.pool.query('UPDATE tc_people SET pin_hash=$1 WHERE id=$2', [hash, person.id]);
    } else {
      const p = store.data.people.find(x => x.id === person.id);
      if (p) p.pinHash = hash;
      saveFile();
    }
    return managerPerson({ ...person, pinHash: hash });
  }

  async function setPersonRate(id, rateRaw) {
    const person = await findPersonById(id);
    if (!person) throw new Error('That person is not on the list.');
    let rate = null;
    if (rateRaw !== null && rateRaw !== undefined && String(rateRaw).trim() !== '') {
      rate = Number(rateRaw);
      if (!isFinite(rate) || rate < 0 || rate > 10000) throw new Error('Enter a pay rate in dollars, or leave it blank.');
      rate = round2(rate);
    }
    if (store.mode === 'pg') {
      await store.pool.query('UPDATE tc_people SET pay_rate=$1 WHERE id=$2', [rate, person.id]);
    } else {
      const p = store.data.people.find(x => x.id === person.id);
      if (p) p.payRate = rate;
      saveFile();
    }
    return managerPerson({ ...person, payRate: rate });
  }

  // Email address on the employee profile: the payroll summary from the
  // hours report is emailed to this address. A blank value clears it.
  async function setPersonEmail(id, emailRaw) {
    const person = await findPersonById(id);
    if (!person) throw new Error('No such person.');
    let email = null;
    if (emailRaw !== null && emailRaw !== undefined && String(emailRaw).trim() !== '') {
      email = String(emailRaw).trim().slice(0, 200);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Enter a valid email address, or leave it blank.');
    }
    if (store.mode === 'pg') {
      await store.pool.query('UPDATE tc_people SET email=$1 WHERE id=$2', [email, person.id]);
    } else {
      const p = store.data.people.find(x => x.id === person.id);
      if (p) p.email = email;
      saveFile();
    }
    return managerPerson({ ...person, email });
  }

  // ---------------- employee page: tasks and notes ----------------
  async function listTasks(personId) {
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query(
        'SELECT id, person_id, kind, text, done FROM tc_tasks WHERE person_id=$1 ORDER BY id', [personId]);
      return rows.map(r => ({ id: r.id, personId: r.person_id, kind: r.kind, text: r.text, done: !!r.done }));
    }
    return store.data.tasks.filter(t => t.personId === personId).sort((a, b) => a.id - b.id);
  }
  async function addTask(personId, kind, textRaw) {
    const person = await findPersonById(personId);
    if (!person) throw new Error('Pick an employee first.');
    if (kind !== 'todo' && kind !== 'check') throw new Error('Unknown list.');
    const text = String(textRaw || '').trim().slice(0, 300);
    if (!text) throw new Error('Type the item first.');
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query(
        'INSERT INTO tc_tasks (person_id, kind, text) VALUES ($1,$2,$3) RETURNING id, person_id, kind, text, done',
        [person.id, kind, text]);
      const r = rows[0];
      return { id: r.id, personId: r.person_id, kind: r.kind, text: r.text, done: !!r.done };
    }
    const task = { id: store.data.nextTaskId++, personId: person.id, kind, text, done: false };
    store.data.tasks.push(task);
    saveFile();
    return task;
  }
  async function setTaskDone(personId, taskId, doneRaw) {
    const done = !!doneRaw;
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query(
        'UPDATE tc_tasks SET done=$1 WHERE id=$2 AND person_id=$3 RETURNING id, person_id, kind, text, done',
        [done, taskId, personId]);
      if (!rows.length) throw new Error('That item is no longer there.');
      const r = rows[0];
      return { id: r.id, personId: r.person_id, kind: r.kind, text: r.text, done: !!r.done };
    }
    const t = store.data.tasks.find(x => x.id === Number(taskId) && x.personId === Number(personId));
    if (!t) throw new Error('That item is no longer there.');
    t.done = done;
    saveFile();
    return t;
  }
  async function deleteTask(personId, taskId) {
    if (store.mode === 'pg') {
      await store.pool.query('DELETE FROM tc_tasks WHERE id=$1 AND person_id=$2', [taskId, personId]);
    } else {
      store.data.tasks = store.data.tasks.filter(x => !(x.id === Number(taskId) && x.personId === Number(personId)));
      saveFile();
    }
    return { id: Number(taskId) };
  }
  async function getNotes(personId) {
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query('SELECT notes FROM tc_notes WHERE person_id=$1', [personId]);
      return rows.length ? rows[0].notes : '';
    }
    return store.data.notes[String(personId)] || '';
  }
  async function setNotes(personId, notesRaw) {
    const person = await findPersonById(personId);
    if (!person) throw new Error('Pick an employee first.');
    const notes = String(notesRaw || '').slice(0, 5000);
    if (store.mode === 'pg') {
      await store.pool.query(
        `INSERT INTO tc_notes (person_id, notes, updated_at) VALUES ($1,$2,now())
         ON CONFLICT (person_id) DO UPDATE SET notes=EXCLUDED.notes, updated_at=now()`,
        [person.id, notes]);
    } else {
      store.data.notes[String(person.id)] = notes;
      saveFile();
    }
    return { notes };
  }
  async function employeePage(personId) {
    const person = await findPersonById(personId);
    if (!person) throw new Error('Pick an employee first.');
    const tasks = await listTasks(person.id);
    return {
      person: publicPerson(person),
      todos: tasks.filter(t => t.kind === 'todo'),
      checklist: tasks.filter(t => t.kind === 'check'),
      notes: await getNotes(person.id),
    };
  }

  // ---------------- streaming credentials (manager only) ----------------
  function rowToStreaming(r) {
    return { id: r.id, service: r.service, username: r.username || '', password: r.password || '', notes: r.notes || '' };
  }
  async function listStreaming() {
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query('SELECT * FROM tc_streaming ORDER BY service, id');
      return rows.map(rowToStreaming);
    }
    return [...store.data.streaming].sort((a, b) => a.service.localeCompare(b.service) || a.id - b.id);
  }
  function cleanStreaming(body) {
    const service = String((body && body.service) || '').trim().slice(0, 80);
    if (!service) throw new Error('Name the service first.');
    return {
      service,
      username: String((body && body.username) || '').trim().slice(0, 200),
      password: String((body && body.password) || '').slice(0, 200),
      notes: String((body && body.notes) || '').trim().slice(0, 500),
    };
  }
  async function addStreaming(body) {
    const v = cleanStreaming(body);
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query(
        'INSERT INTO tc_streaming (service, username, password, notes) VALUES ($1,$2,$3,$4) RETURNING *',
        [v.service, v.username, v.password, v.notes]);
      return rowToStreaming(rows[0]);
    }
    const item = { id: store.data.nextStreamingId++, ...v };
    store.data.streaming.push(item);
    saveFile();
    return item;
  }
  async function updateStreaming(id, body) {
    const v = cleanStreaming(body);
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query(
        'UPDATE tc_streaming SET service=$1, username=$2, password=$3, notes=$4, updated_at=now() WHERE id=$5 RETURNING *',
        [v.service, v.username, v.password, v.notes, id]);
      if (!rows.length) throw new Error('That entry is no longer there.');
      return rowToStreaming(rows[0]);
    }
    const item = store.data.streaming.find(x => x.id === Number(id));
    if (!item) throw new Error('That entry is no longer there.');
    Object.assign(item, v);
    saveFile();
    return item;
  }
  async function deleteStreaming(id) {
    if (store.mode === 'pg') {
      await store.pool.query('DELETE FROM tc_streaming WHERE id=$1', [id]);
    } else {
      store.data.streaming = store.data.streaming.filter(x => x.id !== Number(id));
      saveFile();
    }
    return { id: Number(id) };
  }

  // ---------------- payroll summary email (manager only) ----------------
  // From the hours report: click an employee, hit Process, and that
  // employee is emailed a clean one-page PDF of their hours and pay for
  // the chosen period, CC Mark and Shahzain. The address comes from the
  // employee's profile (set on the manager page).
  async function processPayroll(personId, from, to) {
    const person = await findPersonById(personId);
    if (!person) throw new Error('No such person.');
    if (!validDate(from) || !validDate(to)) throw new Error('Pick the period first.');
    if (!person.email) throw new Error('No email address on file for ' + person.name + '. Add it on the Manager page first.');
    const rep = await buildReport(from, to, true);
    const entry = rep.people.find(p => p.id === person.id);
    if (!entry || !entry.totalHours) throw new Error('No hours recorded for ' + person.name + ' in that period.');
    if (entry.rate === null || entry.rate === undefined) throw new Error('No pay rate set for ' + person.name + '. Set it on the Manager page first.');
    const pdf = await buildPayrollPdf(person, { ...entry, from: rep.from, to: rep.to });
    const t = w9Mailer();
    if (!t) throw new Error('The hub mailer is not set up, so nothing was sent.');
    const money = n => '$' + Number(n).toFixed(2);
    const hrs = n => String(Math.round(Number(n) * 100) / 100);
    const fileName = 'Payroll-Summary-' + person.name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') +
      '-' + rep.from + '-to-' + rep.to + '.pdf';
    await t.sendMail({
      from: '"Starship V Time Clock" <' + t._fromUser + '>',
      to: person.email,
      cc: ['mark@spurling.net', 'shahzain@gmail.com'],
      subject: 'Payroll Summary, ' + person.name + ', ' + fmtDayShort(rep.from) + ' to ' + fmtDayShort(rep.to),
      text: [
        'Hello ' + person.name.split(' ')[0] + ',',
        '',
        'Your payroll summary for ' + fmtDayLong(rep.from) + ' to ' + fmtDayLong(rep.to) + ' is attached.',
        '',
        'Total: ' + hrs(entry.totalHours) + ' hrs x ' + money(entry.rate) + ' per hour = ' + money(entry.pay),
        '',
        'Captain Mark',
        'mark@spurling.net',
        '(843) 250-0865',
      ].join('\n'),
      attachments: [{ filename: fileName, content: Buffer.from(pdf) }],
    });
    return { emailedTo: person.email, name: person.name, totalHours: entry.totalHours, pay: entry.pay };
  }

  // W-9 on file marker: only the year the signed form was received is
  // kept here. A blank value clears the marker.
  async function setPersonW9(id, yearRaw) {
    const person = await findPersonById(id);
    if (!person) throw new Error('That person is not on the list.');
    let year = null;
    if (yearRaw !== null && yearRaw !== undefined && String(yearRaw).trim() !== '') {
      if (!/^\d{4}$/.test(String(yearRaw).trim())) throw new Error('Enter the W-9 year as four digits, or leave it blank to clear it.');
      year = Number(yearRaw);
      if (year < 2000 || year > 2100) throw new Error('Enter the W-9 year as four digits, or leave it blank to clear it.');
    }
    if (store.mode === 'pg') {
      await store.pool.query('UPDATE tc_people SET w9_year=$1 WHERE id=$2', [year, person.id]);
    } else {
      const p = store.data.people.find(x => x.id === person.id);
      if (p) p.w9Year = year;
      saveFile();
    }
    return managerPerson({ ...person, w9Year: year });
  }

  // NDA on file marker, the same shape as the W-9 marker: only the
  // year the signed Non-Disclosure Agreement was received is kept
  // here. A blank value clears the marker. Like the W-9 marker, it is
  // set by hand in manager mode; signing the agreement on the NDA page
  // emails the PDF to Mark and does not set this by itself.
  async function setPersonNda(id, yearRaw) {
    const person = await findPersonById(id);
    if (!person) throw new Error('That person is not on the list.');
    let year = null;
    if (yearRaw !== null && yearRaw !== undefined && String(yearRaw).trim() !== '') {
      if (!/^\d{4}$/.test(String(yearRaw).trim())) throw new Error('Enter the NDA year as four digits, or leave it blank to clear it.');
      year = Number(yearRaw);
      if (year < 2000 || year > 2100) throw new Error('Enter the NDA year as four digits, or leave it blank to clear it.');
    }
    if (store.mode === 'pg') {
      await store.pool.query('UPDATE tc_people SET nda_year=$1 WHERE id=$2', [year, person.id]);
    } else {
      const p = store.data.people.find(x => x.id === person.id);
      if (p) p.ndaYear = year;
      saveFile();
    }
    return managerPerson({ ...person, ndaYear: year });
  }

  // 1099 consent on file marker, the same shape as the W-9 and NDA
  // markers: only the year the signed Consent to Electronic Delivery
  // of Forms 1099 was received is kept here. A blank value clears
  // the marker. The manager can set it by hand in manager mode; it
  // is also set on its own when a crew member signs the consent on
  // the consent page under a name that is on the crew list.
  async function setPersonConsent1099(id, yearRaw) {
    const person = await findPersonById(id);
    if (!person) throw new Error('That person is not on the list.');
    let year = null;
    if (yearRaw !== null && yearRaw !== undefined && String(yearRaw).trim() !== '') {
      if (!/^\d{4}$/.test(String(yearRaw).trim())) throw new Error('Enter the 1099 consent year as four digits, or leave it blank to clear it.');
      year = Number(yearRaw);
      if (year < 2000 || year > 2100) throw new Error('Enter the 1099 consent year as four digits, or leave it blank to clear it.');
    }
    if (store.mode === 'pg') {
      await store.pool.query('UPDATE tc_people SET consent1099_year=$1 WHERE id=$2', [year, person.id]);
    } else {
      const p = store.data.people.find(x => x.id === person.id);
      if (p) p.consent1099Year = year;
      saveFile();
    }
    return managerPerson({ ...person, consent1099Year: year });
  }

  async function listEntriesRecent(limit) {
    const entries = await listEntries();
    const fence = await getGeofence();
    return entries.slice(-limit).reverse().map(e => managerEntry(e, fence));
  }

  function checkedTimes(clockInWall, clockOutWall, clockOutRequired) {
    const ci = etWallToUtcIso(clockInWall);
    if (!ci) throw new Error('Enter a valid clock in date and time.');
    let co = null;
    if (clockOutWall !== null && clockOutWall !== undefined && String(clockOutWall).trim() !== '') {
      co = etWallToUtcIso(clockOutWall);
      if (!co) throw new Error('Enter a valid clock out date and time.');
    } else if (clockOutRequired) {
      throw new Error('Enter a clock out date and time.');
    }
    if (co && new Date(co) <= new Date(ci)) throw new Error('Clock out must be after clock in.');
    return { ci, co };
  }

  async function updateEntry(id, clockInWall, clockOutWall) {
    const entries = await listEntries();
    const entry = entries.find(e => e.id === Number(id));
    if (!entry) throw new Error('That entry was not found.');
    const { ci, co } = checkedTimes(clockInWall, clockOutWall, false);
    if (store.mode === 'pg') {
      await store.pool.query('UPDATE tc_entries SET clock_in=$1, clock_out=$2 WHERE id=$3', [ci, co, entry.id]);
    } else {
      const e = store.data.entries.find(x => x.id === entry.id);
      if (e) { e.clockIn = ci; e.clockOut = co; }
      saveFile();
    }
    return managerEntry({ ...entry, clockIn: ci, clockOut: co }, await getGeofence());
  }

  async function addManualEntry(personId, clockInWall, clockOutWall) {
    const person = await findPersonById(personId);
    if (!person) throw new Error('Pick a name from the list first.');
    const { ci, co } = checkedTimes(clockInWall, clockOutWall, true);
    const fence = await getGeofence();
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query(
        'INSERT INTO tc_entries (person_id, person_name, clock_in, clock_out) VALUES ($1,$2,$3,$4) RETURNING id',
        [person.id, person.name, ci, co]);
      return managerEntry({ id: rows[0].id, personId: person.id, name: person.name, clockIn: ci, clockOut: co, inLoc: null, outLoc: null }, fence);
    }
    const entry = { id: store.data.nextEntryId++, personId: person.id, name: person.name, clockIn: ci, clockOut: co, inLoc: null, outLoc: null };
    store.data.entries.push(entry);
    saveFile();
    return managerEntry(entry, fence);
  }

  async function deleteEntry(id) {
    const entries = await listEntries();
    const entry = entries.find(e => e.id === Number(id));
    if (!entry) throw new Error('That entry was not found.');
    if (store.mode === 'pg') {
      await store.pool.query('DELETE FROM tc_entries WHERE id=$1', [entry.id]);
    } else {
      store.data.entries = store.data.entries.filter(x => x.id !== entry.id);
      saveFile();
    }
    return { id: entry.id };
  }

  // Report: per person, per day rows for entries whose clock-in day (ET)
  // falls in [from, to]. Open entries are counted up to now and flagged
  // stillClockedIn so the page can label them clearly. Pay figures are
  // only included when includePay is set (manager mode unlocked); people
  // with no rate get pay null so the page can show a dash.
  async function buildReport(from, to, includePay) {
    const f = validDate(from) ? from : todayET();
    const t = validDate(to) ? to : f;
    const nowIso = new Date().toISOString();
    const entries = await listEntries();
    const rates = new Map();
    const peopleByName = new Map();
    if (includePay) {
      for (const p of await listPeople()) { rates.set(p.name, p.payRate); peopleByName.set(p.name, p); }
    }
    const byPerson = new Map();
    for (const e of entries) {
      const day = etDateStr(e.clockIn);
      if (day < f || day > t) continue;
      const open = !e.clockOut;
      const hours = round2(hoursBetween(e.clockIn, open ? nowIso : e.clockOut));
      if (!byPerson.has(e.name)) byPerson.set(e.name, { name: e.name, days: [], totalHours: 0 });
      const p = byPerson.get(e.name);
      p.days.push({
        date: day, clockIn: e.clockIn, clockOut: e.clockOut,
        hours, stillClockedIn: open,
      });
      p.totalHours = round2(p.totalHours + hours);
    }
    const people = [...byPerson.values()].sort((a, b) => a.name.localeCompare(b.name));
    const grandTotal = round2(people.reduce((s, p) => s + p.totalHours, 0));
    const report = { from: f, to: t, people, grandTotalHours: grandTotal };
    if (includePay) {
      let grandPay = 0;
      let anyPay = false;
      for (const p of people) {
        p.rate = rates.has(p.name) ? rates.get(p.name) : null;
        const prof = peopleByName.get(p.name);
        p.id = prof ? prof.id : null;
        p.email = prof ? (prof.email || null) : null;
        p.pay = p.rate === null ? null : round2(p.totalHours * p.rate);
        for (const d of p.days) d.pay = p.rate === null ? null : round2(d.hours * p.rate);
        if (p.pay !== null) { grandPay = round2(grandPay + p.pay); anyPay = true; }
      }
      report.grandTotalPay = anyPay ? grandPay : null;
    }
    return report;
  }

  router.use(requireAuth);

  // ---------------- api: clock ----------------
  router.get('/api/state', async (req, res) => res.json(await getState()));
  router.post('/api/clock-in', async (req, res) => {
    try { res.json({ ok: true, entry: await clockIn(req.body.name, req.body.pin, req.body.location) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/clock-out', async (req, res) => {
    try { res.json({ ok: true, entry: await clockOut(req.body.name, req.body.pin, req.body.location) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/people', async (req, res) => {
    try { res.json({ ok: true, person: await addPerson(req.body.name) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.get('/api/report', async (req, res) => res.json(await buildReport(req.query.from, req.query.to, managerUnlocked(req))));

  // ---------------- api: employee page ----------------
  router.get('/api/employees/:id', async (req, res) => {
    try { res.json(await employeePage(Number(req.params.id))); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/employees/:id/tasks', async (req, res) => {
    try { res.json({ ok: true, task: await addTask(Number(req.params.id), req.body.kind, req.body.text) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/employees/:id/tasks/:taskId/done', async (req, res) => {
    try { res.json({ ok: true, task: await setTaskDone(Number(req.params.id), Number(req.params.taskId), req.body.done) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.delete('/api/employees/:id/tasks/:taskId', async (req, res) => {
    try { res.json({ ok: true, deleted: await deleteTask(Number(req.params.id), Number(req.params.taskId)) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/employees/:id/notes', async (req, res) => {
    try { res.json({ ok: true, ...(await setNotes(Number(req.params.id), req.body.notes)) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });

  // ---------------- api: streaming credentials (manager only) ----------------
  router.get('/api/manager/streaming', requireManager, async (req, res) => {
    res.json({ items: await listStreaming() });
  });
  router.post('/api/manager/streaming', requireManager, async (req, res) => {
    try { res.json({ ok: true, item: await addStreaming(req.body) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.put('/api/manager/streaming/:id', requireManager, async (req, res) => {
    try { res.json({ ok: true, item: await updateStreaming(Number(req.params.id), req.body) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.delete('/api/manager/streaming/:id', requireManager, async (req, res) => {
    try { res.json({ ok: true, deleted: await deleteStreaming(Number(req.params.id)) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });

  // ---------------- api: Form W-9 ----------------
  // Values are validated, filled into the official PDF in memory, and
  // emailed to Mark. Nothing is stored and nothing is logged.
  function validateW9(body) {
    const b = body || {};
    const clean = (s, max) => String(s || '').trim().slice(0, max);
    const v = {
      name: clean(b.name, 120),
      businessName: clean(b.businessName, 120),
      classification: clean(b.classification, 20),
      llcLetter: clean(b.llcLetter, 1).toUpperCase(),
      otherText: clean(b.otherText, 120),
      address: clean(b.address, 120),
      city: clean(b.city, 60),
      state: clean(b.state, 2).toUpperCase(),
      zip: clean(b.zip, 10),
      tinType: clean(b.tinType, 3),
      tin: String(b.tin || '').replace(/\D/g, ''),
      signatureName: clean(b.signatureName, 120),
      date: clean(b.date, 10),
    };
    if (!v.name) throw new Error('Enter your full legal name.');
    if (!W9_CLASS_BOXES[v.classification]) throw new Error('Pick your federal tax classification.');
    if (v.classification === 'llc' && !/^[CSP]$/.test(v.llcLetter)) throw new Error('For an LLC, enter the tax classification letter: C, S, or P.');
    if (v.classification === 'other' && !v.otherText) throw new Error('For Other, write in the classification.');
    if (!v.address) throw new Error('Enter your address.');
    if (!v.city) throw new Error('Enter your city.');
    if (!/^[A-Z]{2}$/.test(v.state)) throw new Error('Enter your state as two letters.');
    if (!/^\d{5}(-\d{4})?$/.test(v.zip)) throw new Error('Enter your ZIP code.');
    if (v.tinType !== 'ssn' && v.tinType !== 'ein') throw new Error('Pick SSN or EIN for your tax ID number.');
    if (!/^\d{9}$/.test(v.tin)) throw new Error('Your tax ID number needs to be 9 digits.');
    if (!v.signatureName) throw new Error('Type your name as your signature.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v.date)) throw new Error('Pick the date.');
    if (b.certify !== true) throw new Error('Please check the certification box to sign the form.');
    return v;
  }

  // Same Gmail SMTP setup the hub uses for Legacy inquiry mail. When
  // GMAIL_APP_PASSWORD is not set, the send is skipped (and only that
  // fact is logged), exactly like the inquiries module.
  let w9Transporter = null;
  function w9Mailer() {
    const pass = process.env.GMAIL_APP_PASSWORD || '';
    if (!pass) return null;
    if (!w9Transporter) {
      const user = process.env.GMAIL_USER || 'n4128r@gmail.com';
      const nodemailer = require('nodemailer');
      w9Transporter = nodemailer.createTransport({
        host: 'smtp.gmail.com', port: 465, secure: true,
        auth: { user, pass },
      });
      w9Transporter._fromUser = user;
    }
    return w9Transporter;
  }

  async function sendW9Mail(v, pdfBytes) {
    const t = w9Mailer();
    if (!t) { console.log('w9 prepared, mail skipped: GMAIL_APP_PASSWORD not set'); return false; }
    const fileName = 'Form-W9-' + v.name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') + '.pdf';
    await t.sendMail({
      from: '"Starship V Time Clock" <' + t._fromUser + '>',
      to: 'mark@spurling.net',
      cc: 'shahzain@gmail.com',
      subject: 'Completed Form W-9, ' + v.name,
      text: [
        'A completed Form W-9 for ' + v.name + ' is attached.',
        '',
        'It was filled out and signed on the Starship V time clock page and emailed straight to you.',
        'Nothing from the form is stored on the hub.',
      ].join('\n'),
      attachments: [{ filename: fileName, content: Buffer.from(pdfBytes) }],
    });
    return true;
  }

  // Tiny in-memory rate limit, same idea as the inquiries module.
  const w9Hits = new Map();
  function w9RateLimited(ip) {
    const now = Date.now();
    const arr = (w9Hits.get(ip) || []).filter(t => now - t < 10 * 60 * 1000);
    arr.push(now);
    w9Hits.set(ip, arr);
    return arr.length > 5;
  }

  router.post('/api/w9', async (req, res) => {
    try {
      if (w9RateLimited(req.ip || '')) throw new Error('Too many tries. Please wait a bit and try again.');
      const v = validateW9(req.body);
      const pdfBytes = await fillW9Pdf(v);
      let emailed = false;
      try {
        emailed = await sendW9Mail(v, pdfBytes);
      } catch (e) {
        console.error('w9 mail failed');
        return res.status(500).json({ error: 'Your form was filled out, but the email could not be sent. Please tell the captain.' });
      }
      res.json({ ok: true, emailed });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // ---------------- api: Non-Disclosure Agreement ----------------
  // Values are validated, the complete agreement is built as a PDF in
  // memory, and emailed to Mark (CC Shahzain) through the same mailer
  // the W-9 form uses. Nothing is stored and nothing is logged.
  function validateNda(body) {
    const b = body || {};
    const clean = (s, max) => String(s || '').trim().slice(0, max);
    const v = {
      name: clean(b.name, 120),
      signatureName: clean(b.signatureName, 120),
      date: clean(b.date, 10),
    };
    if (!v.name) throw new Error('Enter your full name.');
    if (!v.signatureName) throw new Error('Type your name as your signature.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v.date)) throw new Error('Pick the date.');
    if (b.certify !== true) throw new Error('Please check the box confirming you have read and agree to the agreement.');
    return v;
  }

  async function sendNdaMail(v, pdfBytes) {
    const t = w9Mailer();
    if (!t) { console.log('nda prepared, mail skipped: GMAIL_APP_PASSWORD not set'); return false; }
    const fileName = 'Non-Disclosure-Agreement-' + v.name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') + '.pdf';
    await t.sendMail({
      from: '"Starship V Time Clock" <' + t._fromUser + '>',
      to: 'mark@spurling.net',
      cc: 'shahzain@gmail.com',
      subject: 'Completed Non-Disclosure Agreement, ' + v.name,
      text: [
        'A completed Non-Disclosure and Non-Disparagement Agreement for ' + v.name + ' is attached.',
        '',
        'It was read and signed on the Starship V time clock page and emailed straight to you.',
        'The Disclosing Party signature and date lines are blank in the PDF for countersignature.',
        'Nothing from the form is stored on the hub.',
      ].join('\n'),
      attachments: [{ filename: fileName, content: Buffer.from(pdfBytes) }],
    });
    return true;
  }

  // Tiny in-memory rate limit, same idea as the W-9 form.
  const ndaHits = new Map();
  function ndaRateLimited(ip) {
    const now = Date.now();
    const arr = (ndaHits.get(ip) || []).filter(t => now - t < 10 * 60 * 1000);
    arr.push(now);
    ndaHits.set(ip, arr);
    return arr.length > 5;
  }

  router.post('/api/nda', async (req, res) => {
    try {
      if (ndaRateLimited(req.ip || '')) throw new Error('Too many tries. Please wait a bit and try again.');
      const v = validateNda(req.body);
      const pdfBytes = await buildNdaPdf(v);
      let emailed = false;
      try {
        emailed = await sendNdaMail(v, pdfBytes);
      } catch (e) {
        console.error('nda mail failed');
        return res.status(500).json({ error: 'Your agreement was filled out, but the email could not be sent. Please tell the captain.' });
      }
      res.json({ ok: true, emailed });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // ---------------- api: 1099 electronic delivery consent ----------------
  // Values are validated, the complete consent form is built as a PDF
  // in memory, and emailed to Mark (CC Shahzain) through the same
  // mailer the W-9 form uses. The form itself is never stored; the
  // only thing kept is the year it was received, noted on the
  // matching person's record (matched by name, the same lookup the
  // crew list uses) once the form has been emailed.
  function validateConsent1099(body) {
    const b = body || {};
    const clean = (s, max) => String(s || '').trim().slice(0, max);
    const v = {
      name: clean(b.name, 120),
      signatureName: clean(b.signatureName, 120),
      date: clean(b.date, 10),
    };
    if (!v.name) throw new Error('Enter your full name.');
    if (b.consent !== true) throw new Error('Please check the Yes box to consent to electronic delivery of your 1099.');
    if (!v.signatureName) throw new Error('Type your name as your signature.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v.date)) throw new Error('Pick the date.');
    return v;
  }

  async function sendConsent1099Mail(v, pdfBytes) {
    const t = w9Mailer();
    if (!t) { console.log('consent1099 prepared, mail skipped: GMAIL_APP_PASSWORD not set'); return false; }
    const fileName = 'Consent-1099-Electronic-Delivery-' + v.name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') + '.pdf';
    await t.sendMail({
      from: '"Starship V Time Clock" <' + t._fromUser + '>',
      to: 'mark@spurling.net',
      cc: 'shahzain@gmail.com',
      subject: 'Completed 1099 Electronic Delivery Consent, ' + v.name,
      text: [
        'A completed Consent to Electronic Delivery of Forms 1099 for ' + v.name + ' is attached.',
        '',
        'It was filled out and signed on the Starship V time clock page and emailed straight to you.',
        'The form itself is not stored on the hub; only the year it was received is noted on the crew list.',
      ].join('\n'),
      attachments: [{ filename: fileName, content: Buffer.from(pdfBytes) }],
    });
    return true;
  }

  // Tiny in-memory rate limit, same idea as the W-9 form.
  const consent1099Hits = new Map();
  function consent1099RateLimited(ip) {
    const now = Date.now();
    const arr = (consent1099Hits.get(ip) || []).filter(t => now - t < 10 * 60 * 1000);
    arr.push(now);
    consent1099Hits.set(ip, arr);
    return arr.length > 5;
  }

  router.post('/api/consent1099', async (req, res) => {
    try {
      if (consent1099RateLimited(req.ip || '')) throw new Error('Too many tries. Please wait a bit and try again.');
      const v = validateConsent1099(req.body);
      const pdfBytes = await buildConsent1099Pdf(v);
      let emailed = false;
      try {
        emailed = await sendConsent1099Mail(v, pdfBytes);
      } catch (e) {
        console.error('consent1099 mail failed');
        return res.status(500).json({ error: 'Your consent form was filled out, but the email could not be sent. Please tell the captain.' });
      }
      // Note the year on the matching crew member's record. A name
      // that is not on the crew list simply leaves no marker, and a
      // marker problem never fails a form that was already emailed.
      const person = await findPerson(v.name);
      if (person) {
        try { await setPersonConsent1099(person.id, v.date.slice(0, 4)); } catch (e) { /* the emailed PDF is the record */ }
      }
      res.json({ ok: true, emailed });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // ---------------- api: manager ----------------
  router.get('/api/manager/status', async (req, res) => {
    res.json({ pinSet: !!(await getSetting('manager_pin_hash')), unlocked: managerUnlocked(req) });
  });
  router.post('/api/manager/setup', async (req, res) => {
    try {
      if (await getSetting('manager_pin_hash')) throw new Error('A manager PIN is already set. Unlock with it instead.');
      const pin = String(req.body.pin || '');
      if (!/^\d{4,6}$/.test(pin)) throw new Error('Pick a manager PIN of 4 to 6 digits.');
      if (pin !== String(req.body.pinConfirm || '')) throw new Error('The two PINs do not match. Try again.');
      await setSetting('manager_pin_hash', hashSecret(pin));
      setManagerCookie(res);
      res.json({ ok: true });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/manager/unlock', async (req, res) => {
    try {
      const stored = await getSetting('manager_pin_hash');
      if (!stored) throw new Error('No manager PIN is set yet. Create one first.');
      if (!verifySecret(String(req.body.pin || ''), stored)) throw new Error('That PIN does not match. Please try again.');
      setManagerCookie(res);
      res.json({ ok: true });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/manager/lock', (req, res) => {
    clearManagerCookie(res);
    res.json({ ok: true });
  });
  router.get('/api/manager/people', requireManager, async (req, res) => {
    res.json({ people: (await listPeople()).map(managerPerson) });
  });
  router.post('/api/manager/people', requireManager, async (req, res) => {
    try { res.json({ ok: true, person: await addPerson(req.body.name) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/manager/people/:id/pin', requireManager, async (req, res) => {
    try { res.json({ ok: true, person: await setPersonPin(req.params.id, req.body.pin) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/manager/people/:id/rate', requireManager, async (req, res) => {
    try { res.json({ ok: true, person: await setPersonRate(req.params.id, req.body.rate) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/manager/people/:id/email', requireManager, async (req, res) => {
    try { res.json({ ok: true, person: await setPersonEmail(req.params.id, req.body.email) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/manager/payroll-email', requireManager, async (req, res) => {
    try { res.json({ ok: true, ...(await processPayroll(Number(req.body.personId), req.body.from, req.body.to)) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/manager/people/:id/w9', requireManager, async (req, res) => {
    try { res.json({ ok: true, person: await setPersonW9(req.params.id, req.body.year) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/manager/people/:id/nda', requireManager, async (req, res) => {
    try { res.json({ ok: true, person: await setPersonNda(req.params.id, req.body.year) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/manager/people/:id/consent1099', requireManager, async (req, res) => {
    try { res.json({ ok: true, person: await setPersonConsent1099(req.params.id, req.body.year) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.get('/api/manager/entries', requireManager, async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 200);
    res.json({ entries: await listEntriesRecent(limit) });
  });
  router.post('/api/manager/entries', requireManager, async (req, res) => {
    try { res.json({ ok: true, entry: await addManualEntry(req.body.personId, req.body.clockIn, req.body.clockOut) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.put('/api/manager/entries/:id', requireManager, async (req, res) => {
    try { res.json({ ok: true, entry: await updateEntry(req.params.id, req.body.clockIn, req.body.clockOut) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.delete('/api/manager/entries/:id', requireManager, async (req, res) => {
    try { res.json({ ok: true, deleted: await deleteEntry(req.params.id) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });

  // ---------------- app shell ----------------
  router.get('/report', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'timeclock', 'report.html')));
  router.get('/employees', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'timeclock', 'employees.html')));
  router.get('/streaming', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'timeclock', 'streaming.html')));
  router.get('/manager', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'timeclock', 'manager.html')));
  router.get('/w9', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'timeclock', 'w9.html')));
  router.get('/nda', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'timeclock', 'nda.html')));
  router.get('/consent1099', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'timeclock', 'consent1099.html')));
  router.get('/', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'timeclock', 'index.html')));
  router.use(express.static(path.join(__dirname, '..', 'public', 'timeclock')));

  // Shared PIN service for the other programs (added 2026-12-06 at Mark's
  // direction): petty cash opens with the manager PIN, and Par Inventory
  // count entry opens with an employee PIN so entries carry a name. The
  // hashes stay here, in the time clock's own store; other modules only
  // ever get a yes or no.
  const pins = {
    async managerPinSet() { return !!(await getSetting('manager_pin_hash')); },
    async verifyManagerPin(pin) {
      const stored = await getSetting('manager_pin_hash');
      return !!stored && verifySecret(String(pin || ''), stored);
    },
    async people() {
      return (await listPeople()).map(p => ({ id: p.id, name: p.name, pinSet: !!p.pinHash }));
    },
    async personById(id) {
      const p = await findPersonById(id);
      return p ? { id: p.id, name: p.name, pinSet: !!p.pinHash } : null;
    },
    async verifyPersonPin(id, pin) {
      const p = await findPersonById(id);
      if (!p || !p.pinHash) return null;
      return verifySecret(String(pin || ''), p.pinHash) ? { id: p.id, name: p.name } : null;
    },
  };

  return { router, ready: init(), pins };
}

module.exports = { createTimeClock, fillW9Pdf, buildNdaPdf, buildConsent1099Pdf };
