// The whiteboard, and drawing on a shared screen. It loads only when someone in the call draws. When the call ends,
// or when you close the board, its picture goes out of memory. What was drawn is only a list of small things:
//
// { id, v, r, z, t, c, b, x, y, w, h }  v counts the changes. When two people change something at once, the higher v
//                                       wins, then the higher r (random), so everyone ends up with the same board.
//   t: rect, diamond, oval, line, arrow, pen, text   c: color   b: how thick   z: what is in front
//   g: the page, when it is not the first
//   f: filled   d: dashed   p: points of a pen [x, y, x, y, ...]   k: text   s: on whose screen it is   gone: erased

import { hueOf } from "./paint.js";

const COLORS = ["ink", "#e03131", "#f05a00", "#f0a800", "#2f9e44", "#1c7ed6", "#9c36b5"];
const RED = 1;
const THICK = [2, 4, 8];
const LETTERS = [20, 30, 48]; // the size of text
const SHAPES = ["rect", "diamond", "oval", "line", "arrow"];
const KINDS = new Set([...SHAPES, "pen", "text"]);
const KEYS = { v: "select", h: "hand", p: "pen", e: "eraser", r: "rect", d: "diamond", o: "oval", a: "arrow", l: "line", t: "text", k: "laser" };
const MOST = 4000; // things on a board
const POINTS = 1200; // in one stroke. A longer one goes on as a new stroke.
const MOST_PIXELS = 2_000_000; // 8 MB
const UNDO = 100;
const PAGES = 50;
const WIDE = 1000; // a shared screen is this wide for everyone, whatever the size of their window
const FAR = 1e6;
const FONT = '"DM Sans", system-ui, sans-serif';

const $ = (id) => document.getElementById(id) ?? window.documentPictureInPicture?.window?.document.getElementById(id);
const round = (n) => Math.round(n * 10) / 10;
const random = () => Math.floor(Math.random() * 2 ** 31);

// ---------- what is on the board ----------

const things = new Map();
let sorted = null;
let changed = () => {};

const isPage = (n) => Number.isInteger(n) && n >= 1 && n <= PAGES;
const isNumber = (n) => Number.isFinite(n) && Math.abs(n) <= FAR;

// Others may send anything, so take only what we know.
function clean(one) {
  if (typeof one?.id !== "string" || one.id.length > 20 || !Number.isSafeInteger(one.v) || !isNumber(one.r / 1e4)) return null;
  const { id, v, r } = one;
  if (one.gone) return { id, v, r, gone: true };
  if (!KINDS.has(one.t) || ![one.x, one.y, one.w, one.h].every(isNumber) || !Number.isFinite(one.z)) return null;
  const good = { id, v, r, z: one.z, t: one.t, x: one.x, y: one.y, w: one.w, h: one.h, c: COLORS[one.c] ? one.c : 0, b: THICK[one.b] ? one.b : 1 };
  if (one.f) good.f = 1;
  if (one.d) good.d = 1;
  if (isPage(one.g) && one.g > 1) good.g = one.g;
  if (typeof one.s === "string") good.s = one.s.slice(0, 20);
  if (one.t === "text") good.k = String(one.k ?? "").slice(0, 2000);
  if (one.t === "pen") {
    if (!Array.isArray(one.p) || one.p.length < 2 || one.p.length > POINTS * 2 || one.p.length % 2 || !one.p.every(isNumber)) return null;
    good.p = one.p;
  }
  return good;
}

function put(one) {
  things.set(one.id, one);
  sorted = null;
}

function list() {
  sorted ??= [...things.values()].filter(({ gone }) => !gone).sort((a, b) => a.z - b.z || (a.id < b.id ? -1 : 1));
  return sorted;
}
// What you see now: a page, or the notes on a screen
const here = () => list().filter(({ s, g }) => (s ?? "") === place && (place || (g ?? 1) === page));

export const isEmpty = () => !list().length;
export const hasBoard = () => pages > 1 || list().some(({ s }) => !s);
// Something to see on this screen, also when someone only points at it
export const hasNotes = (screen) => list().some(({ s }) => s === screen) || [...others.values()].some(({ s }) => s === screen);
export const everything = () => [...things.values()];

// Changes from someone else
export function receive(from, name, { e: changes = [], p: more = [], c: pointer, g: turned } = {}) {
  for (const raw of Array.isArray(changes) ? changes : []) {
    const one = clean(raw);
    const old = one && things.get(one.id);
    if (!one || (old && (old.v > one.v || (old.v === one.v && old.r >= one.r)))) continue;
    if (!old && things.size >= MOST * 10) continue; // erased things count too
    put(one);
    if (one.gone) chosen.delete(one.id);
  }
  // The next points of a stroke that is being drawn: [id, how many came before, points]
  for (const part of Array.isArray(more) ? more : []) {
    if (!Array.isArray(part)) continue;
    const [id, before, points] = part;
    const one = things.get(id);
    if (one?.t !== "pen" || one.gone || one.p.length !== before || !Array.isArray(points)) continue;
    if (points.length % 2 || before + points.length > POINTS * 2 || !points.every(isNumber)) continue;
    one.p.push(...points);
    fit(one);
    if (!one.s) lookAt(from, ...points.slice(-2), one.g);
  }
  if (Array.isArray(pointer) && isNumber(pointer[0]) && isNumber(pointer[1])) {
    point(from, name, pointer);
    if (!pointer[3]) lookAt(from, pointer[0], pointer[1], pointer[4]);
  }
  // While someone writes, their pointer rests, and the text grows.
  const text = changes?.length === 1 && things.get(changes[0]?.id);
  if (text?.t === "text" && !text.s) lookAt(from, text.x + text.w, text.y + text.h, text.g);
  if (Array.isArray(turned) && isPage(turned[0]) && isPage(turned[1])) {
    const [next, all, v, r] = turned;
    pages = Math.max(pages, all, next);
    // When two people turn the page at once, everyone takes the same one.
    if (v > turn.v || (v === turn.v && r > turn.r)) {
      turn = { v, r };
      goTo(next);
    }
  }
  for (const { g } of list()) if (g > pages) pages = g;
  changed();
  drawTools();
  if (changes?.length) follow();
  draw();
}

// ---------- telling the others ----------
//
// Everything waits a moment and goes out together, so we send at most 12 messages in a second. Someone new gets
// the whole board in parts, between the other messages.

const EVERY = 80; // milliseconds
const PART = 40_000; // bytes in one message
const bytesOf = (one) => new TextEncoder().encode(JSON.stringify(one)).length + 1;
let send = () => {};
let news = new Map(); // changed things
let points = []; // the next points of strokes
let pointer = null;
let turnedTo = null;
let parcels = []; // { to, left } whole boards
let last = 0;
let timer = 0;
let parcelNext = false;

function tell({ e = [], p = [], c, g }) {
  if (onlyLook) return;
  if (g) turnedTo = g;
  for (const one of e) news.set(one.id, one);
  points.push(...p);
  if (c) pointer = c;
  plan();
}

// `to` is one person, or nobody for everyone.
export function sendAll(to) {
  parcels.push({ to, left: everything(), g: to && [page, pages, turn.v, turn.r] });
  plan();
}

function plan() {
  timer ||= setTimeout(sendNext, Math.max(0, last + EVERY - Date.now()));
}

// Takes as many things as fit in one message.
function take(all) {
  const e = [];
  let size = 0;
  for (const one of all) {
    size += bytesOf(one);
    if (e.length && size > PART) break;
    e.push(one);
  }
  return e;
}

function sendNext() {
  timer = 0;
  last = Date.now();
  const hasNews = news.size || points.length || pointer || turnedTo;
  if (parcels.length && (parcelNext || !hasNews)) {
    const [parcel] = parcels;
    const e = take(parcel.left);
    parcel.left = parcel.left.slice(e.length);
    if (!parcel.left.length) parcels.shift();
    if (e.length || parcel.g) send({ e, ...(parcel.g && { g: parcel.g }) }, parcel.to);
    delete parcel.g;
    parcelNext = false;
  } else if (hasNews) {
    const message = { e: take(news.values()) };
    for (const { id } of message.e) news.delete(id);
    if (!news.size && points.length) { // points come after the start of their stroke
      message.p = points;
      points = [];
    }
    if (pointer) message.c = pointer;
    if (turnedTo) message.g = turnedTo;
    pointer = turnedTo = null;
    send(message);
    parcelNext = true;
  }
  if (news.size || points.length || pointer || parcels.length) plan();
}

// Notes on a screen go away when nobody shares it any more.
export function keepScreens(screens) {
  for (const [id, one] of things) if (one.s && !screens.includes(one.s)) things.delete(id);
  sorted = null;
}

// Each breakout room has its own whiteboard. This takes ours away and returns it, and `bringBack` shows it again.
export function putAway() {
  hide();
  hand = pinch = null;
  fingers.clear();
  const old = { things: everything().filter(({ s }) => !s), page, pages, turn };
  clear();
  return old;
}
export function bringBack(old) {
  for (const one of old.things) put(one);
  ({ page, pages, turn } = old);
}

export function clear() {
  things.clear();
  chosen.clear();
  others.clear();
  done = [];
  undone = [];
  sorted = null;
  news.clear();
  points = [];
  parcels = [];
  pointer = turnedTo = waitingTurn = null;
  view = board = { x: 0, y: 0, zoom: 1 };
  moves = zoomed = false;
  touched = 0;
  watched = { from: null, at: 0 };
  aim = null;
  page = pages = 1;
  turn = { v: 0, r: 0 };
  views.clear();
  hasPen = false;
}

// ---------- changing things, and undo ----------

let done = [];
let undone = [];
let step = null; // id -> how it was before this step

function change(one, now) {
  step ??= new Map();
  if (!step.has(one.id)) step.set(one.id, one.fresh ? null : { ...one, p: one.p?.slice() });
  const next = { ...one, ...now, v: one.v + 1, r: random() };
  delete next.fresh;
  put(next);
  return next;
}

function finish() {
  if (!step?.size) return (step = null);
  done.push(step);
  if (done.length > UNDO) done.shift();
  undone = [];
  tell({ e: [...step.keys()].map((id) => things.get(id)).filter(Boolean) });
  step = null;
  drawTools();
}

function goBack(from, to) {
  const last = from.pop();
  if (!last) return;
  const other = new Map();
  const [first] = [...last].map(([id, old]) => old ?? things.get(id)).filter((one) => one && !one.gone);
  if (first && !first.s && !place && (first.g ?? 1) !== page) turnTo(first.g ?? 1); // show what changes
  for (const [id, old] of last) {
    const now = things.get(id);
    if (!now) continue;
    other.set(id, now.gone ? null : { ...now });
    put(old ? { ...old, v: now.v + 1, r: random() } : { id, v: now.v + 1, r: random(), gone: true });
  }
  to.push(other);
  chosen.clear();
  tell({ e: [...last.keys()].map((id) => things.get(id)).filter(Boolean) });
  drawTools();
  draw();
}
const undo = () => goBack(done, undone);
const redo = () => goBack(undone, done);

const erase = (one) => change(one, { gone: true });

function add(now) {
  const top = list().at(-1)?.z ?? 0;
  const one = { id: random().toString(36) + random().toString(36), v: 0, r: 0, z: top + 1, c: style.c, b: style.b, x: 0, y: 0, w: 0, h: 0, fresh: true, ...now };
  if (style.f && ["rect", "diamond", "oval"].includes(one.t)) one.f = 1;
  if (style.d && one.t !== "text") one.d = 1;
  delete one.g;
  if (place) one.s = place;
  else if (page > 1) one.g = page;
  return change(one, {});
}

// ---------- shapes ----------

// The box around a stroke
function fit(one) {
  let [left, top, right, bottom] = [FAR, FAR, -FAR, -FAR];
  for (let n = 0; n < one.p.length; n += 2) {
    left = Math.min(left, one.p[n]); right = Math.max(right, one.p[n]);
    top = Math.min(top, one.p[n + 1]); bottom = Math.max(bottom, one.p[n + 1]);
  }
  Object.assign(one, { x: left, y: top, w: right - left, h: bottom - top });
}

// A line may go to the left or up, so its w and h can be below zero.
const box = ({ x, y, w, h }) => ({ left: Math.min(x, x + w), top: Math.min(y, y + h), right: Math.max(x, x + w), bottom: Math.max(y, y + h) });

function around(all) {
  const boxes = all.map(box);
  return {
    left: Math.min(...boxes.map(({ left }) => left)), top: Math.min(...boxes.map(({ top }) => top)),
    right: Math.max(...boxes.map(({ right }) => right)), bottom: Math.max(...boxes.map(({ bottom }) => bottom)),
  };
}

function toLine(x, y, ax, ay, bx, by) {
  const long = (bx - ax) ** 2 + (by - ay) ** 2;
  const at = long ? Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / long)) : 0;
  return Math.hypot(x - ax - at * (bx - ax), y - ay - at * (by - ay));
}

function corners(one) {
  const { x, y, w, h } = one;
  if (one.t === "diamond") return [[x + w / 2, y], [x + w, y + h / 2], [x + w / 2, y + h], [x, y + h / 2]];
  return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
}

function isAt(one, x, y, near) {
  near += THICK[one.b] / 2;
  const { left, top, right, bottom } = box(one);
  if (x < left - near || x > right + near || y < top - near || y > bottom + near) return false;
  if (one.t === "text" || one.f) return true;
  if (one.t === "line" || one.t === "arrow") return toLine(x, y, one.x, one.y, one.x + one.w, one.y + one.h) <= near;
  if (one.t === "pen") {
    if (one.p.length === 2) return true;
    for (let n = 2; n < one.p.length; n += 2) if (toLine(x, y, one.p[n - 2], one.p[n - 1], one.p[n], one.p[n + 1]) <= near) return true;
    return false;
  }
  if (one.t === "oval") {
    const [a, b] = [Math.abs(one.w / 2) || 1, Math.abs(one.h / 2) || 1];
    const far = Math.hypot((x - one.x - one.w / 2) / a, (y - one.y - one.h / 2) / b);
    return Math.abs(far - 1) * Math.min(a, b) <= near;
  }
  const all = corners(one);
  return all.some(([ax, ay], n) => toLine(x, y, ax, ay, ...all[(n + 1) % 4]) <= near);
}

// ---------- drawing ----------

const canvas = document.createElement("canvas");
canvas.id = "board-picture";
const pen = canvas.getContext("2d");
let view = { x: 0, y: 0, zoom: 1 }; // what is at the top left, and how big things are
let place = ""; // "" is the whiteboard, else the screen of someone
let host = null; // where the canvas is
let asked = 0;
let sharp = 1;

// Small lasting differences make shapes look drawn by hand. They are the same for everyone.
function shaky(id) {
  let seed = 7;
  for (const letter of id) seed = (seed * 31 + letter.charCodeAt(0)) % 2147483647;
  return () => ((seed = (seed * 48271) % 2147483647) / 2147483647 - 0.5) * 2;
}

function handLine(p, off, ax, ay, bx, by) {
  const shake = Math.min(2.2, Math.hypot(bx - ax, by - ay) / 40);
  const go = () => off() * shake;
  p.moveTo(ax + go(), ay + go());
  p.quadraticCurveTo((ax + bx) / 2 + go() * 1.6, (ay + by) / 2 + go() * 1.6, bx + go(), by + go());
}

function colorOf(c, ink) { return c ? COLORS[c] : ink; }

function paint(p, one, ink) {
  const thick = THICK[one.b];
  const { x, y, w, h } = one;
  p.strokeStyle = p.fillStyle = colorOf(one.c, ink);
  p.lineWidth = thick;
  p.setLineDash(one.d ? [thick * 3, thick * 3] : []);
  if (one.t === "text") {
    const size = LETTERS[one.b];
    p.font = `${size}px ${FONT}`;
    p.textBaseline = "top";
    one.k.split("\n").forEach((line, n) => p.fillText(line, x, y + n * size * 1.25 + size * 0.1));
    return;
  }
  p.beginPath();
  if (one.t === "pen") {
    const all = one.p;
    p.moveTo(all[0], all[1]);
    if (all.length === 2) p.lineTo(all[0] + 0.01, all[1]);
    for (let n = 2; n < all.length - 2; n += 2) p.quadraticCurveTo(all[n], all[n + 1], (all[n] + all[n + 2]) / 2, (all[n + 1] + all[n + 3]) / 2);
    if (all.length > 2) p.lineTo(all.at(-2), all.at(-1));
    p.stroke();
    return;
  }
  const off = shaky(one.id);
  if (one.f) {
    p.save();
    p.globalAlpha *= 0.22;
    if (one.t === "oval") p.ellipse(x + w / 2, y + h / 2, Math.abs(w / 2), Math.abs(h / 2), 0, 0, 7);
    else corners(one).forEach(([a, b], n) => (n ? p.lineTo(a, b) : p.moveTo(a, b)));
    p.fill();
    p.restore();
    p.beginPath();
  }
  for (let twice = 0; twice < (one.d ? 1 : 2); twice++) {
    if (one.t === "oval") {
      const [a, b] = [Math.abs(w / 2), Math.abs(h / 2)];
      const shake = Math.min(2, (a + b) / 60);
      const from = off() * 0.5;
      p.moveTo(x + w / 2 + (a + shake * off()) * Math.cos(from), y + h / 2 + b * Math.sin(from));
      p.ellipse(x + w / 2, y + h / 2, a + shake * off(), b + shake * off(), 0, from, from + 2 * Math.PI);
    } else if (one.t === "line" || one.t === "arrow") handLine(p, off, x, y, x + w, y + h);
    else {
      const all = corners(one);
      all.forEach(([a, b], n) => handLine(p, off, a, b, ...all[(n + 1) % 4]));
    }
  }
  p.stroke();
  if (one.t !== "arrow") return;
  const way = Math.atan2(h, w);
  const long = Math.min(10 + thick * 3, Math.hypot(w, h) / 2);
  p.setLineDash([]);
  p.beginPath();
  for (const side of [-0.5, 0.5]) {
    p.moveTo(x + w - long * Math.cos(way + side), y + h - long * Math.sin(way + side));
    p.lineTo(x + w, y + h);
  }
  p.stroke();
}

export function draw() {
  if (!host || asked) return;
  const now = () => { asked = 0; if (host) drawNow(); };
  // A page that is not visible gets no pictures, but a recording still needs them.
  asked = document.hidden ? setTimeout(now, 100) : host.ownerDocument.defaultView.requestAnimationFrame(now);
}

function drawNow() {
  const look = getComputedStyle(host);
  const ink = place ? "#111827" : look.getPropertyValue("--text");
  pen.setTransform(1, 0, 0, 1, 0, 0);
  if (place) pen.clearRect(0, 0, canvas.width, canvas.height);
  else {
    pen.fillStyle = look.getPropertyValue("--panel");
    pen.fillRect(0, 0, canvas.width, canvas.height);
  }
  pen.lineCap = pen.lineJoin = "round";
  const size = view.zoom * sharp;
  pen.setTransform(size, 0, 0, size, -view.x * size, -view.y * size);
  const [right, bottom] = [view.x + canvas.width / size, view.y + canvas.height / size];
  for (const one of here()) {
    const it = box(one);
    if (it.right < view.x - 40 || it.left > right + 40 || it.bottom < view.y - 40 || it.top > bottom + 40) continue;
    if (one.id !== writing?.id) paint(pen, one, ink);
  }
  pen.setLineDash([]);
  drawChosen();
  drawPointers();
}

function drawChosen() {
  const orange = "#f05a00";
  pen.lineWidth = 1.5 / view.zoom;
  pen.strokeStyle = orange;
  if (frame) {
    pen.fillStyle = "rgba(240, 90, 0, 0.08)";
    const { left, top, right, bottom } = box(frame);
    pen.fillRect(left, top, right - left, bottom - top);
    pen.strokeRect(left, top, right - left, bottom - top);
  }
  const all = chosenThings();
  if (!all.length || tool !== "select") return;
  const edge = 6 / view.zoom;
  const { left, top, right, bottom } = around(all);
  pen.strokeRect(left - edge, top - edge, right - left + edge * 2, bottom - top + edge * 2);
  pen.fillStyle = "#fff";
  for (const [x, y] of handles()) {
    pen.beginPath();
    pen.arc(x, y, 5 / view.zoom, 0, 7);
    pen.fill();
    pen.stroke();
  }
}

// ---------- where the others point ----------

const ARROW = new Path2D("M112 78C112 52 138 40 160 53Q310 150 434 274C454 295 438 325 411 323L299 311Q280 310 271 327L227 425C216 450 180 448 172 422Q125 250 112 78Z");
const others = new Map(); // id -> { name, x, y, s, laser, trail, at }
const STAY = 3000;
const TRAIL = 900;

function point(from, name, [x, y, laser, s, g]) {
  const old = others.get(from);
  const trail = laser ? [...(old?.trail ?? []), [x, y, Date.now()]].slice(-60) : [];
  others.set(from, { name, x, y, s: typeof s === "string" ? s : "", laser: Boolean(laser), trail, g: g ?? 1, at: Date.now() });
}

function drawPointers() {
  const now = Date.now();
  let again = false;
  for (const [id, one] of others) {
    if (now - one.at > STAY) { others.delete(id); setTimeout(changed); continue; }
    again = true;
    if (one.s !== place || (!place && one.g !== page)) continue;
    if (one.laser) {
      one.trail = one.trail.filter(([, , at]) => now - at < TRAIL);
      pen.strokeStyle = "#e03131";
      for (let n = 1; n < one.trail.length; n++) {
        const [[ax, ay], [bx, by, at]] = [one.trail[n - 1], one.trail[n]];
        pen.globalAlpha = 1 - (now - at) / TRAIL;
        pen.lineWidth = 5 / view.zoom;
        pen.beginPath();
        pen.moveTo(ax, ay);
        pen.lineTo(bx, by);
        pen.stroke();
      }
      pen.globalAlpha = 1;
    }
    if (id === "me") continue;
    // Everyone has their own color, the same as behind their initials.
    const unit = 1 / view.zoom;
    const hue = hueOf(one.name);
    pen.save();
    pen.translate(one.x, one.y);
    pen.scale(unit / 15, unit / 15);
    pen.translate(-118, -52); // the tip
    const colors = pen.createLinearGradient(0, 48, 0, 443);
    colors.addColorStop(0, `hsl(${hue} 85% 74%)`);
    colors.addColorStop(1, `hsl(${hue} 75% 42%)`);
    pen.fillStyle = colors;
    pen.strokeStyle = "#fff"; // so it is easy to see on every color
    pen.lineWidth = 36;
    pen.stroke(ARROW);
    pen.fill(ARROW);
    pen.restore();
    pen.fillStyle = `hsl(${hue} 62% 45%)`;
    pen.font = `500 ${12 * unit}px ${FONT}`;
    pen.textBaseline = "middle";
    const wide = pen.measureText(one.name).width;
    pen.beginPath();
    pen.roundRect(one.x + 16 * unit, one.y + 24 * unit, wide + 14 * unit, 20 * unit, 10 * unit);
    pen.fill();
    pen.fillStyle = "#fff";
    pen.fillText(one.name, one.x + 23 * unit, one.y + 34.5 * unit);
  }
  if (again) draw();
}

// ---------- the size of the picture ----------

const sized = new ResizeObserver(resize);

function resize() {
  if (!host) return;
  const { clientWidth: width, clientHeight: height } = host;
  if (!width || !height) return;
  // As sharp as the screen, but never so big that it needs much memory.
  sharp = Math.min(host.ownerDocument.defaultView.devicePixelRatio || 1, 2, Math.sqrt(MOST_PIXELS / (width * height)));
  canvas.width = Math.round(width * sharp);
  canvas.height = Math.round(height * sharp);
  if (place) view = { x: 0, y: 0, zoom: width / WIDE };
  moveWriting();
  follow();
  if (!host.ownerDocument.hidden) { cancelAnimationFrame(asked); asked = 0; drawNow(); } else draw(); // no empty picture in between
}

// Shows the whiteboard, or the notes on a screen, inside `element`. `may` says whether you can draw there.
export function show(element, screen, may) {
  if (host !== element || place !== screen) {
    stopWriting();
    chosen.clear();
    if (host) sized.unobserve(host);
    aim = null;
    if (!place) board = view;
    if (Boolean(place) !== Boolean(screen)) style.c = screen ? RED : 0; // black is hard to see on many screens
    host = element;
    place = screen;
    if (!screen) view = board;
    host.append(canvas);
    sized.observe(host);
    resize();
  }
  canvas.classList.toggle("off", !may);
  $("board-tools").hidden = !may;
  active = may;
  drawTools();
  draw();
}
let board = view; // where you were on the whiteboard
let active = false;

// The page moved to another window, or came back.
export function moved() {
  asked = 0;
  resize();
}

export function hide() {
  if (!host) return;
  aim = null;
  stopWriting();
  finish();
  if (host) sized.unobserve(host);
  if (!place) board = view;
  host = null;
  active = false;
  canvas.remove();
  canvas.width = canvas.height = 0; // frees the picture
  $("board-tools").hidden = true;
}
export const whereYouLook = () => view;
export const picture = () => (host && canvas.width ? canvas : null);

function zoomTo(zoom, x = canvas.clientWidth / 2, y = canvas.clientHeight / 2) {
  if (place) return;
  zoom = Math.max(0.1, Math.min(8, zoom));
  view = { zoom, x: view.x + x / view.zoom - x / zoom, y: view.y + y / view.zoom - y / zoom };
  moveWriting();
  drawTools();
  draw();
}

// Until you draw or move the board yourself, it shows everything that is on it, also on a small phone.
let moves = false;
function follow() {
  if (place || moves || !host || !canvas.width || !here().length) return;
  if (aim || Date.now() - watched.at < STAY) return; // we look at what someone does
  const { left, top, right, bottom } = around(here());
  const [width, height] = [canvas.clientWidth / view.zoom, canvas.clientHeight / view.zoom];
  if (left < view.x || top < view.y || right > view.x + width || bottom > view.y + height) showAll(1);
}

// The board goes to where someone else draws, writes or points. A phone shows only a small part of it, so there it always
// does, and near enough to read. On a computer, only until you draw or move the board yourself.
const REST = 4000; // after you moved the board, it stays
const ONE = 1500; // when several people draw, we stay with one of them
const BELOW = 130; // the buttons are there
const NEAR = 620; // this much of the board fits on a phone
let watched = { from: null, at: 0 };
let touched = 0;
let zoomed = false; // you chose how big things are
let aim = null; // where the view goes

function lookAt(from, x, y, on = 1) {
  if (place || !host || !canvas.width || on !== page || (moves && !onlyLook) || hand || writing || pinch) return;
  const now = Date.now();
  if (now - touched < REST || (watched.from !== from && now - watched.at < ONE)) return;
  watched = { from, at: now };
  const [width, height] = [canvas.clientWidth, Math.max(canvas.clientHeight - BELOW, 100)];
  const to = aim ?? view;
  const zoom = onlyLook && !zoomed ? Math.max(to.zoom, Math.min(1, width / NEAR)) : to.zoom;
  const [across, down] = [((x - to.x) * zoom) / width, ((y - to.y) * zoom) / height];
  // It moves only when they get near the edge, so it is calm while you read.
  if (zoom === to.zoom && across > 0.12 && across < 0.88 && down > 0.12 && down < 0.88) return;
  const isGoing = Boolean(aim);
  aim = { zoom, x: x - width / 2 / zoom, y: y - height / 2 / zoom };
  if (host.ownerDocument.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches) arrive();
  else if (!isGoing) glide(performance.now());
}
function arrive() {
  view = aim ?? view;
  aim = null;
  drawTools();
  draw();
}
function glide(before) {
  host?.ownerDocument.defaultView.requestAnimationFrame((now) => {
    if (!aim) return;
    const part = 1 - Math.exp(-Math.min(now - before, 100) / 110);
    const far = Math.max(Math.abs(aim.x - view.x), Math.abs(aim.y - view.y)) * aim.zoom;
    if (far < 0.5 && Math.abs(aim.zoom - view.zoom) < 0.002) return arrive();
    view = Object.fromEntries(["x", "y", "zoom"].map((one) => [one, view[one] + (aim[one] - view[one]) * part]));
    draw();
    glide(now);
  });
}
// You move the board yourself
function takeOver() {
  moves = true;
  touched = Date.now();
  aim = null;
}

function showAll(most = 1.5) {
  const all = here();
  if (place) return;
  aim = null;
  if (!all.length) view = { x: 0, y: 0, zoom: 1 };
  else {
    const { left, top, right, bottom } = around(all);
    const [width, height] = [canvas.clientWidth, canvas.clientHeight];
    const zoom = Math.max(0.1, Math.min(most, (width - 80) / (right - left || 1), (height - 160) / (bottom - top || 1)));
    view = { zoom, x: (left + right) / 2 - width / 2 / zoom, y: (top + bottom) / 2 - height / 2 / zoom };
  }
  drawTools();
  draw();
}

// ---------- pages ----------
//
// Everyone turns the page together. A phone only looks, and turns it just for itself.

let page = 1;
let pages = 1;
let turn = { v: 0, r: 0 }; // counts the turns
let waitingTurn = null; // someone turned the page while you draw or write
const views = new Map(); // page -> where you were on it

function goTo(next) {
  if (hand || writing) return (waitingTurn = next);
  waitingTurn = null;
  aim = null;
  pages = Math.max(pages, next);
  if (next === page) return drawTools();
  const now = place ? board : view;
  if (moves) views.set(page, now);
  page = next;
  const then = views.get(page) ?? { x: 0, y: 0, zoom: 1 };
  moves = views.has(page);
  if (place) board = then;
  else view = then;
  chosen.clear();
  follow();
  drawTools();
  draw();
}
const catchUp = () => waitingTurn && goTo(waitingTurn);

function turnTo(next) {
  if (!isPage(next) || place) return;
  stopWriting();
  goTo(next);
  if (onlyLook) return;
  turn = { v: turn.v + 1, r: random() };
  tell({ g: [page, pages, turn.v, turn.r] });
}

// An empty page at the end is as good as a new one.
const lastIsEmpty = () => !list().some(({ s, g }) => !s && (g ?? 1) === pages);
const addPage = () => turnTo(lastIsEmpty() ? pages : pages + 1);

// ---------- your hand ----------

let tool = "pen";
let onlyLook = false; // phones
const style = { c: 0, b: 1, f: false, d: false };
const chosen = new Set();
const chosenThings = () => here().filter(({ id }) => chosen.has(id));
let frame = null; // the box you pull around things
let hand = null; // what the pointer does now: { move(x, y), end() }
let owner = null; // the pointer that does it
let hasPen = false; // then only the pen draws, so your hand can rest on the glass, and fingers move the board
const fingers = new Map();
let pinch = null;
let space = false;

function at(event) {
  const { left, top } = canvas.getBoundingClientRect();
  return [view.x + (event.clientX - left) / view.zoom, view.y + (event.clientY - top) / view.zoom];
}
const near = () => 8 / view.zoom;
const find = (x, y) => here().findLast((one) => isAt(one, x, y, near()));

function handles() {
  const all = chosenThings();
  if (!all.length) return [];
  const edge = 6 / view.zoom;
  const { left, top, right, bottom } = around(all);
  return [[left - edge, top - edge], [right + edge, top - edge], [right + edge, bottom + edge], [left - edge, bottom + edge]];
}

const shifted = (one, dx, dy) => ({ x: round(one.x + dx), y: round(one.y + dy), ...(one.p && { p: one.p.map((n, i) => round(n + (i % 2 ? dy : dx))) }) });

// Shows a change to the others while you still move. The whole change goes out at the end.
let lastTold = 0;
function tellSoon(all) {
  if (Date.now() - lastTold < 60 || all.reduce((sum, one) => sum + (one.p?.length ?? 20), 0) > 2500) return;
  lastTold = Date.now();
  tell({ e: all.map(({ id }) => things.get(id)).filter(Boolean) });
}

const starts = {
  hand(x, y, event) {
    const from = { ...view, cx: event.clientX, cy: event.clientY };
    return { move(_, __, now) {
      if (place) return;
      view = { ...view, x: from.x - (now.clientX - from.cx) / view.zoom, y: from.y - (now.clientY - from.cy) / view.zoom };
    } };
  },
  pen(x, y) {
    let one = add({ t: "pen", p: [round(x), round(y)], x, y });
    tell({ e: [{ ...one, p: one.p.slice() }] });
    let sent = 2;
    const send = () => {
      if (one.p.length > sent) tell({ p: [[one.id, sent, one.p.slice(sent)]] });
      sent = one.p.length;
    };
    return {
      move(nx, ny) {
        const [lx, ly] = one.p.slice(-2);
        if (Math.hypot(nx - lx, ny - ly) < 1.2 / view.zoom) return;
        one.p.push(round(nx), round(ny));
        fit(one);
        if (one.p.length >= POINTS * 2) {
          send();
          one = add({ t: "pen", p: [round(nx), round(ny)], x: nx, y: ny });
          tell({ e: [{ ...one, p: one.p.slice() }] });
          sent = 2;
        }
      },
      tick: send,
      end() {
        send();
        change(one, {}); // a new version, for anyone who missed a part
      },
    };
  },
  eraser(x, y) {
    let [lx, ly] = [x, y];
    const rub = (nx, ny) => {
      const steps = Math.max(1, Math.ceil(Math.hypot(nx - lx, ny - ly) / near()));
      for (let n = 1; n <= steps; n++) {
        const [a, b] = [lx + ((nx - lx) * n) / steps, ly + ((ny - ly) * n) / steps];
        for (const one of here().filter((one) => isAt(one, a, b, near()))) { erase(one); tellSoon([one]); }
      }
      [lx, ly] = [nx, ny];
    };
    rub(x, y);
    return { move: rub };
  },
  laser(x, y) {
    const show = (nx, ny) => point("me", "", [nx, ny, 1, place, page]);
    show(x, y);
    return { move: show };
  },
  select(x, y, event) {
    const corner = handles().findIndex(([hx, hy]) => Math.hypot(hx - x, hy - y) < near() * 1.3);
    if (corner >= 0) return stretch(corner, x, y);
    const one = find(x, y);
    if (!one) {
      if (!event.shiftKey) chosen.clear();
      frame = { x, y, w: 0, h: 0 };
      return {
        move: (nx, ny) => Object.assign(frame, { w: nx - x, h: ny - y }),
        end() {
          const it = box(frame);
          for (const other of here()) {
            const { left, top, right, bottom } = box(other);
            if (left >= it.left && right <= it.right && top >= it.top && bottom <= it.bottom) chosen.add(other.id);
          }
          frame = null;
        },
      };
    }
    if (event.shiftKey && chosen.has(one.id)) { chosen.delete(one.id); return {}; }
    if (!chosen.has(one.id)) {
      if (!event.shiftKey) chosen.clear();
      chosen.add(one.id);
    }
    const all = chosenThings();
    let far = false;
    return { move(nx, ny) {
      if (!far && Math.hypot(nx - x, ny - y) < 3 / view.zoom) return;
      far = true;
      for (const old of all) change(things.get(old.id) ?? old, shifted(old, nx - x, ny - y));
      tellSoon(all);
    } };
  },
  text(x, y) {
    const one = find(x, y);
    return { end: () => write(one?.t === "text" ? one : null, x, y) };
  },
};
for (const t of SHAPES) {
  starts[t] = (x, y) => {
    let one = add({ t, x: round(x), y: round(y) });
    return {
      move(nx, ny, event) {
        let [w, h] = [nx - x, ny - y];
        if (event.shiftKey && (t === "line" || t === "arrow")) {
          const way = Math.round(Math.atan2(h, w) / (Math.PI / 12)) * (Math.PI / 12);
          const long = Math.hypot(w, h);
          [w, h] = [long * Math.cos(way), long * Math.sin(way)];
        } else if (event.shiftKey) h = Math.sign(h || 1) * Math.abs(w);
        one = change(one, { w: round(w), h: round(h) });
        tellSoon([one]);
      },
      end() {
        if (Math.hypot(one.w, one.h) < 4 / view.zoom) { things.delete(one.id); step = null; sorted = null; tell({ e: [{ id: one.id, v: one.v + 1, r: 0, gone: true }] }); return; }
        chosen.clear();
        chosen.add(one.id);
        setTool("select");
      },
    };
  };
}

function stretch(corner, x, y) {
  const all = chosenThings();
  const { left, top, right, bottom } = around(all);
  const [fx, fy] = [corner === 0 || corner === 3 ? right : left, corner < 2 ? bottom : top]; // the corner that stays
  const [width, height] = [x - fx || 1, y - fy || 1];
  return { move(nx, ny, event) {
    let [sx, sy] = [(nx - fx) / width, (ny - fy) / height];
    if (event.shiftKey || all.some(({ t }) => t === "text")) sx = sy = Math.max(sx, sy, 0.05);
    for (const old of all) {
      const now = { x: round(fx + (old.x - fx) * sx), y: round(fy + (old.y - fy) * sy) };
      if (old.t !== "text") Object.assign(now, { w: round(old.w * sx), h: round(old.h * sy) });
      if (old.p) now.p = old.p.map((n, i) => round(i % 2 ? fy + (n - fy) * sy : fx + (n - fx) * sx));
      const one = change(things.get(old.id) ?? old, now);
      if (one.p) fit(one);
    }
    tellSoon(all);
  } };
}

let pointAt = null; // where you are, for the others

canvas.onpointerdown = (event) => {
  if (!active || event.button === 2) return;
  event.preventDefault();
  takeOver();
  canvas.setPointerCapture(event.pointerId);
  if (event.pointerType === "pen") {
    hasPen = true;
    if (hand && fingers.has(owner)) drop(); // your hand was there first
    fingers.clear();
    pinch = null;
  } else if (event.pointerType === "touch" && hand && !fingers.has(owner)) return; // your hand, while the pen draws
  if (writing) return stopWriting();
  $("board-style").hidden = true;
  if (event.pointerType === "touch") {
    fingers.set(event.pointerId, [event.clientX, event.clientY]);
    if (fingers.size === 2 && !place) {
      drop();
      const [[ax, ay], [bx, by]] = [...fingers.values()];
      pinch = { far: Math.hypot(ax - bx, ay - by), zoom: view.zoom, x: (ax + bx) / 2, y: (ay + by) / 2 };
      return;
    }
    if (fingers.size > 1) return;
  }
  if (hand) return;
  if (list().length >= MOST && !["select", "hand", "eraser", "laser"].includes(tool)) return;
  const byFinger = event.pointerType === "touch" && hasPen && tool !== "select";
  const now = event.button === 1 || space || byFinger ? "hand" : tool;
  owner = event.pointerId;
  hand = starts[now](...at(event), event);
  draw();
};
canvas.onpointermove = (event) => {
  if (!active || (hand && event.pointerId !== owner && !pinch)) return;
  if (onlyLook && (hand || pinch)) takeOver(); // the time starts anew
  if (fingers.has(event.pointerId)) fingers.set(event.pointerId, [event.clientX, event.clientY]);
  if (pinch && fingers.size === 2) {
    const [[ax, ay], [bx, by]] = [...fingers.values()];
    const [x, y] = [(ax + bx) / 2, (ay + by) / 2];
    view = { ...view, x: view.x - (x - pinch.x) / view.zoom, y: view.y - (y - pinch.y) / view.zoom };
    Object.assign(pinch, { x, y });
    zoomed = true;
    const { left, top } = canvas.getBoundingClientRect();
    return zoomTo(pinch.zoom * (Math.hypot(ax - bx, ay - by) / pinch.far), x - left, y - top);
  }
  const all = hand?.move ? event.getCoalescedEvents?.() ?? [] : [];
  for (const one of all.length && tool === "pen" ? all : [event]) hand?.move?.(...at(one), one);
  const [x, y] = at(event);
  pointAt = [round(x), round(y), hand && tool === "laser" ? 1 : 0, place, page];
  tick();
  if (hand) draw();
  else canvas.style.cursor = tool === "select" ? (find(x, y) ? "move" : "default") : "";
};
let ticking = 0;
function tick() {
  ticking ||= setTimeout(() => {
    ticking = 0;
    hand?.tick?.();
    if (pointAt) tell({ c: pointAt });
    pointAt = null;
  }, 40);
}
canvas.onpointerup = canvas.onpointercancel = (event) => {
  fingers.delete(event.pointerId);
  if (pinch) { if (!fingers.size) pinch = null; return; }
  if (hand && event.pointerId !== owner) return;
  const old = hand;
  hand = null;
  old?.end?.();
  finish();
  catchUp();
  draw();
};
// A second finger came, so the first one did not want to draw.
function drop() {
  hand = null;
  frame = null;
  for (const [id, old] of step ?? []) {
    const now = things.get(id);
    if (now) put(old ? { ...old, v: now.v + 1, r: random() } : { id, v: now.v + 1, r: random(), gone: true });
  }
  if (step?.size) tell({ e: [...step.keys()].map((id) => things.get(id)).filter(Boolean) });
  step = null;
}
canvas.onwheel = (event) => {
  if (!active || place) return;
  event.preventDefault();
  takeOver();
  if (event.ctrlKey || event.metaKey) {
    const { left, top } = canvas.getBoundingClientRect();
    return zoomTo(view.zoom * Math.exp(-event.deltaY / 200), event.clientX - left, event.clientY - top);
  }
  const [dx, dy] = event.shiftKey && !event.deltaX ? [event.deltaY, 0] : [event.deltaX, event.deltaY];
  view = { ...view, x: view.x + dx / view.zoom, y: view.y + dy / view.zoom };
  moveWriting();
  draw();
};
canvas.ondblclick = (event) => {
  if (tool !== "select") return;
  const [x, y] = at(event);
  const one = find(x, y);
  if (!one || one.t === "text") write(one, x, y);
};

// ---------- text ----------

let writing = null; // { id, one, x, y, b, c, field }

function write(one, x, y) {
  stopWriting();
  const field = document.createElement("textarea");
  field.id = "board-words";
  field.maxLength = 2000;
  field.setAttribute("aria-label", "Text on the board");
  field.value = one?.k ?? "";
  writing = { id: one?.id, one, x: one?.x ?? x, y: one?.y ?? y - LETTERS[style.b] / 2, b: one?.b ?? style.b, c: one?.c ?? style.c, field };
  host.append(field);
  field.oninput = moveWriting;
  field.onkeydown = (event) => {
    event.stopPropagation();
    if (event.key === "Escape" || (event.key === "Enter" && (event.ctrlKey || event.metaKey))) stopWriting();
  };
  field.onblur = stopWriting;
  moveWriting();
  field.focus();
  draw();
}

function moveWriting() {
  if (!writing) return;
  const { field, x, y, b, c } = writing;
  const size = LETTERS[b] * view.zoom;
  Object.assign(field.style, {
    left: `${(x - view.x) * view.zoom}px`, top: `${(y - view.y) * view.zoom}px`, fontSize: `${size}px`,
    color: colorOf(c, place ? "#111827" : "var(--text)"),
  });
  const { w, h } = sizeOf(field.value || " ", b);
  Object.assign(field.style, { width: `${(w + 12) * view.zoom + 8}px`, height: `${h * view.zoom + 4}px` });
}

function sizeOf(text, b) {
  pen.save();
  pen.font = `${LETTERS[b]}px ${FONT}`;
  const lines = text.split("\n");
  const w = Math.max(...lines.map((line) => pen.measureText(line).width));
  pen.restore();
  return { w: round(w), h: round(lines.length * LETTERS[b] * 1.25) };
}

function stopWriting() {
  if (!writing) return;
  const { one, x, y, b, field } = writing;
  writing = null;
  const k = field.value.trimEnd();
  field.onblur = null;
  field.remove();
  const now = one && things.get(one.id);
  if (now && !now.gone) {
    if (!k) erase(now);
    else if (k !== now.k) change(now, { k, ...sizeOf(k, b) });
  } else if (k) {
    const made = add({ t: "text", k, x: round(x), y: round(y), b, ...sizeOf(k, b) });
    chosen.clear();
    chosen.add(made.id);
    setTool("select");
  }
  finish();
  catchUp();
  draw();
}

// ---------- the tools ----------

function setTool(next) {
  tool = next;
  if (tool !== "select") chosen.clear();
  canvas.style.cursor = "";
  canvas.dataset.tool = tool;
  drawTools();
  draw();
}

function setStyle(now) {
  Object.assign(style, now);
  const all = chosenThings();
  for (const one of all) {
    const next = {};
    if ("c" in now) next.c = now.c;
    if ("b" in now) Object.assign(next, { b: now.b }, one.t === "text" && sizeOf(one.k, now.b));
    if ("f" in now && ["rect", "diamond", "oval"].includes(one.t)) next.f = now.f ? 1 : undefined;
    if ("d" in now && one.t !== "text") next.d = now.d ? 1 : undefined;
    if (Object.keys(next).length) change(one, next);
  }
  finish();
  drawTools();
  draw();
}

function copyChosen() {
  const all = chosenThings();
  chosen.clear();
  let top = list().at(-1)?.z ?? 0;
  for (const { id, v, r, ...one } of all) chosen.add(add({ ...one, ...shifted(one, 16, 16), z: ++top }).id);
  finish();
}
function eraseChosen() {
  chosenThings().forEach(erase);
  chosen.clear();
  finish();
}
function order(front) {
  const all = list();
  let z = front ? all.at(-1)?.z : all[0]?.z - chosen.size - 1;
  for (const one of chosenThings()) change(one, { z: ++z });
  finish();
}

// A picture of everything, on white
function save() {
  const all = here();
  if (!all.length) return;
  const { left, top, right, bottom } = around(all);
  const [w, h] = [right - left + 60, bottom - top + 60];
  const size = Math.min(2, 6000 / Math.max(w, h));
  const paper = Object.assign(document.createElement("canvas"), { width: Math.ceil(w * size), height: Math.ceil(h * size) });
  const p = paper.getContext("2d");
  p.fillStyle = "#fff";
  p.fillRect(0, 0, paper.width, paper.height);
  p.setTransform(size, 0, 0, size, (30 - left) * size, (30 - top) * size);
  p.lineCap = p.lineJoin = "round";
  for (const one of all) paint(p, one, "#1f2629");
  paper.toBlob((blob) => {
    const href = URL.createObjectURL(blob);
    Object.assign(document.createElement("a"), { href, download: `Alap whiteboard ${page}.png` }).click();
    setTimeout(() => URL.revokeObjectURL(href), 10_000);
    paper.width = paper.height = 0;
  });
}

function drawTools() {
  const tools = $("board-tools");
  if (!tools) return;
  for (const button of tools.querySelectorAll("[data-tool]")) button.setAttribute("aria-pressed", button.dataset.tool === tool);
  for (const button of tools.querySelectorAll("[data-color]")) button.setAttribute("aria-pressed", Number(button.dataset.color) === style.c);
  for (const button of tools.querySelectorAll("[data-thick]")) button.setAttribute("aria-pressed", Number(button.dataset.thick) === style.b);
  $("board-fill").setAttribute("aria-pressed", style.f);
  $("board-dash").setAttribute("aria-pressed", style.d);
  $("board-color").style.setProperty("--color", style.c ? COLORS[style.c] : "var(--text)");
  $("board-undo").disabled = !done.length;
  $("board-redo").disabled = !undone.length;
  $("board-chosen").hidden = tool !== "select" || !chosen.size;
  // A shared screen stays where it is.
  for (const name of ["board-zoom", "board-save", "board-hand"]) $(name).hidden = Boolean(place);
  $("board-row").hidden = onlyLook;
  $("board-pages").textContent = `${page} / ${pages}`;
  $("board-before").disabled = page <= 1;
  $("board-next").disabled = page >= pages;
  $("board-new").hidden = onlyLook;
  $("board-new").disabled = page === pages && (lastIsEmpty() || pages >= PAGES);
  $("board-percent").textContent = `${Math.round(view.zoom * 100)}%`;
}

const onKey = (event) => {
  if (!active || onlyLook || event.target.closest?.("input, textarea, select, [role=combobox], #menu, #chat")) return;
  const key = event.key.toLowerCase();
  const does = () => { event.preventDefault(); draw(); };
  if (event.ctrlKey || event.metaKey) {
    if (key === "z") (event.shiftKey ? redo : undo)();
    else if (key === "y") redo();
    else if (key === "a") { setTool("select"); for (const { id } of here()) chosen.add(id); drawTools(); }
    else if (key === "d" && chosen.size) copyChosen();
    else if (key === "]" || key === "[") order(key === "]");
    else return;
    return does();
  }
  if (event.altKey) return;
  if (key === "pageup" || key === "pagedown") {
    const next = page + (key === "pageup" ? -1 : 1);
    if (next <= pages) turnTo(next);
    return does();
  }
  if (key === " " && !event.target.closest?.("button, a")) { space = true; canvas.style.cursor = "grab"; return does(); }
  if (key === "delete" || key === "backspace") { eraseChosen(); return does(); }
  if (key === "escape") { chosen.clear(); $("board-style").hidden = true; drawTools(); return draw(); }
  if (key.startsWith("arrow") && chosen.size) {
    const far = event.shiftKey ? 10 : 1;
    const [dx, dy] = { arrowleft: [-far, 0], arrowright: [far, 0], arrowup: [0, -far], arrowdown: [0, far] }[key];
    for (const one of chosenThings()) change(one, shifted(one, dx, dy));
    finish();
    return does();
  }
  if (KEYS[key] && !event.repeat) { setTool(KEYS[key]); does(); }
};
document.addEventListener("keydown", onKey);
document.addEventListener("keyup", ({ key }) => key === " " && ((space = false), (canvas.style.cursor = "")));

// `sendIt(message, to)` brings something to the others. `onChange` hears when they change something.
// With `look`, you see everything and can move around, but not draw.
export function start(sendIt, onChange, look) {
  onlyLook = look;
  send = sendIt;
  changed = onChange;
  const tools = $("board-tools");
  tools.onclick = ({ target }) => {
    const button = target.closest("button");
    if (!button) return;
    const { tool: next, color, thick } = button.dataset;
    if (next) { $("board-style").hidden = true; setTool(next); }
    if (color) setStyle({ c: Number(color) });
    if (thick) setStyle({ b: Number(thick) });
  };
  $("board-color").onclick = () => ($("board-style").hidden = !$("board-style").hidden);
  $("board-fill").onclick = () => setStyle({ f: !style.f });
  $("board-dash").onclick = () => setStyle({ d: !style.d });
  $("board-undo").onclick = undo;
  $("board-redo").onclick = redo;
  $("board-copy").onclick = copyChosen;
  $("board-front").onclick = () => { order(true); draw(); };
  $("board-behind").onclick = () => { order(false); draw(); };
  $("board-delete").onclick = () => { eraseChosen(); draw(); };
  $("board-clear").onclick = () => { here().forEach(erase); chosen.clear(); finish(); draw(); }; // undo brings it back
  $("board-save").onclick = save;
  const zoomBy = (size) => () => { takeOver(); zoomed = true; zoomTo(view.zoom * size); };
  $("board-in").onclick = zoomBy(1.25);
  $("board-out").onclick = zoomBy(1 / 1.25);
  $("board-before").onclick = () => turnTo(page - 1);
  $("board-next").onclick = () => turnTo(page + 1);
  $("board-new").onclick = addPage;
  $("board-all").onclick = () => { touched = Date.now(); zoomed = true; showAll(); };
  setTool(look ? "hand" : "pen");
}
