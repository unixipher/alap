// A backup of your calls, transcripts, summaries and notes in your own Google Drive, and of the videos if you want.
//
// Everything is locked here, before it leaves this browser. The key is random, and made on your device. In the Drive
// there is a copy of it that only your password opens, and another that only your recovery code opens. Google sees
// locked files, and our server sees nothing. So when both the password and the code are lost, nobody can help.

import * as drive from "./drive.js";
import { notesFor, bringNotes } from "./my-notes.js";
import * as recordings from "./recordings.js";

const KEYS = "keys.json"; // the locked copies of the key
const ROUNDS = 600_000; // makes guessing a password slow
const PART = 4 * 1024 * 1024; // of a video, locked
const EXTRA = 28; // bytes that locking adds
const LETTERS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // none that look like others
export const SHORTEST = 10; // letters of a password

const words = new TextEncoder();
const toText = (data) => btoa(Array.from(new Uint8Array(data), (byte) => String.fromCharCode(byte)).join(""));
const toBytes = (text) => Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0));
const toHex = (data) => Array.from(new Uint8Array(data), (byte) => byte.toString(16).padStart(2, "0")).join("");
const parse = (data) => JSON.parse(new TextDecoder().decode(data));

// ---------- locking ----------

async function seal(key, place, data) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const locked = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: words.encode(place) }, key, data));
  const all = new Uint8Array(12 + locked.length);
  all.set(iv);
  all.set(locked, 12);
  return all;
}
const unseal = async (key, place, all) =>
  new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.subarray(0, 12), additionalData: words.encode(place) }, key, all.subarray(12)));

const AES = { name: "AES-GCM", length: 256 };
const from = (info) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: words.encode(`alap backup ${info}`) });

// What we need of the random key: one part locks, and the other makes names that say nothing.
async function tools(raw) {
  const base = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
  const names = await crypto.subtle.deriveKey(from("names"), base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
  return {
    key: await crypto.subtle.deriveKey(from("lock"), base, AES, false, ["encrypt", "decrypt"]),
    name: async (kind, id = "") => (kind === "video" ? "v" : "a") + toHex(await crypto.subtle.sign("HMAC", names, words.encode(`${kind} ${id}`))),
  };
}

async function keyOfPassword(password, salt, rounds) {
  const base = await crypto.subtle.importKey("raw", words.encode(password.normalize("NFKC")), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations: rounds }, base, AES, false, ["encrypt", "decrypt"]);
}
async function keyOfCode(code) {
  const base = await crypto.subtle.importKey("raw", words.encode(code), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(from("code"), base, AES, false, ["encrypt", "decrypt"]);
}

// 32 letters are 160 bits, so nobody can guess them.
const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => LETTERS[byte % 32]).join("");
const cleanCode = (text) => text.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
export const inGroups = (code) => code.match(/.{4}/g).join("-");

async function lockedCopies(id, raw, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const code = newCode();
  const copies = {
    version: 1, id, salt: toText(salt), rounds: ROUNDS,
    password: toText(await seal(await keyOfPassword(password, salt, ROUNDS), `password ${id}`, raw)),
    code: toText(await seal(await keyOfCode(code), `code ${id}`, raw)),
  };
  return { code, data: words.encode(JSON.stringify(copies)) };
}

async function openCopy(copies, secret) {
  const code = cleanCode(secret);
  if (code.length === 32) {
    const raw = await unseal(await keyOfCode(code), `code ${copies.id}`, toBytes(copies.code)).catch(() => null);
    if (raw) return raw;
  }
  const rounds = Math.min(copies.rounds, 10_000_000);
  return unseal(await keyOfPassword(secret, toBytes(copies.salt), rounds), `password ${copies.id}`, toBytes(copies.password))
    .catch(() => { throw new Error("This password or code is not right."); });
}

// ---------- what this device knows ----------
//
// { id, key, last, daily, calls, notes, videos, left, marks }. It is locked with the key of your account, like your recordings.
// `marks` has what we last saved for each file: { name: { hash, md5 } }.

let state = null;
export const isOn = () => Boolean(state);
export const last = () => state?.last ?? 0;
export const videosLeft = () => state?.left ?? 0; // that are not in the last backup
// What goes into the backup: "calls", "notes" and "videos". Only videos are off in the beginning, as they are big.
export const wants = (what) => (what === "videos" ? state?.videos === true : state?.[what] !== false);
const keep = () => recordings.writeMine("backup", state);

const DAY = 24 * 60 * 60 * 1000;
export const isDaily = () => state?.daily !== false;
export function setDaily(yes) {
  if (!state) return;
  state.daily = yes;
  return keep();
}
// Not before the first one, which someone starts by hand
export const isDue = () => isOn() && isDaily() && last() > 0 && Math.abs(Date.now() - last()) >= DAY;

export async function load() {
  state = null;
  await drive.load();
  state = await recordings.readMine("backup");
  return isOn();
}
export function forget() {
  state = null;
  drive.forget();
}
export function setWants(what, yes) {
  if (!state) return;
  state[what] = yes;
  // Nobody can find a video again without its call.
  if (what === "calls" && !yes) state.videos = false;
  if (what === "videos" && yes) state.calls = true;
  return keep();
}

// ---------- starting ----------

async function copiesInDrive(files) {
  const file = files.get(KEYS);
  return file && parse(await drive.read(file));
}

// "new" when there is no backup yet, "locked" when it needs the password, or "ready"
export async function look() {
  const copies = await copiesInDrive(await drive.list());
  if (state && state.id === copies?.id) return "ready";
  if (state) {
    state = null; // it was deleted, or made again on another device
    await recordings.writeMine("backup", null);
  }
  return copies ? "locked" : "new";
}

const start = async (id, raw) => {
  state = { id, key: toText(raw), last: 0, videos: false, marks: {} };
  await keep();
};

// Returns the recovery code. This is the only time that we have it.
export async function create(password) {
  const files = await drive.list();
  if (files.has(KEYS)) throw new Error("There is a backup already. Please go back and open it.");
  for (const file of files.values()) await drive.remove(file); // left over from one that was deleted halfway
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const id = crypto.randomUUID();
  const { code, data } = await lockedCopies(id, raw, password);
  await drive.save(KEYS, data);
  await start(id, raw);
  return code;
}

export async function unlock(secret) {
  const copies = await copiesInDrive(await drive.list());
  if (!copies) throw new Error("There is no backup in this Google Drive.");
  await start(copies.id, await openCopy(copies, secret));
}

// Both change, so an old code that someone found is worth nothing. The files stay as they are.
export async function changePassword(password) {
  const { code, data } = await lockedCopies(state.id, toBytes(state.key), password);
  const files = await drive.list();
  if ((await copiesInDrive(files))?.id !== state.id) throw new Error("This backup is gone. Please go back and start again.");
  await drive.save(KEYS, data, files.get(KEYS));
  return code;
}

export async function removeAll() {
  const files = await drive.list();
  // The keys go first. Without them, nobody can open what is left if this breaks.
  for (const file of [files.get(KEYS), ...files.values()]) if (file) await drive.remove(file);
  state = null;
  await recordings.writeMine("backup", null);
  await drive.disconnect();
}

// ---------- one at a time ----------

let working = false;
export const isWorking = () => working;

// `step(text, part)` tells how far it is, and `free()` waits while a call needs the internet.
async function alone(work) {
  if (working) throw new Error("A backup is going on already.");
  working = true;
  const mine = recordings.owner();
  const check = () => {
    if (!state || !mine || mine !== recordings.owner()) throw new Error("Someone else logged in, so the backup stopped.");
  };
  try {
    return await navigator.locks.request("alap backup", { ifAvailable: true }, async (lock) => {
      if (!lock) throw new Error("A backup is going on in another tab.");
      check();
      const files = await drive.list();
      if ((await copiesInDrive(files))?.id !== state.id) throw Object.assign(new Error("This backup was deleted or made again on another device. Press the button to go on."), { isGone: true });
      return work(files, await tools(toBytes(state.key)), check);
    });
  } finally {
    working = false;
  }
}

async function readItem(tool, file) {
  return parse(await unseal(tool.key, file.name, await drive.read(file)));
}

// ---------- saving ----------

const sameCall = (a, b) => a.id === b.id && Math.abs(a.at - b.at) < 1000;
const joined = (one, two) => [...one, ...two.filter((past) => !one.some((known) => sameCall(known, past)))].sort((a, b) => b.at - a.at).slice(0, 20);

export const backUp = (step, free) => alone(async (files, tool, check) => {
  const { marks } = state;
  // Saves it if it changed. When another device saved the same thing meanwhile, `isBetter(theirs)` decides.
  const put = async (name, item, isBetter) => {
    check();
    const file = files.get(name);
    const mark = marks[name];
    const data = words.encode(JSON.stringify(item));
    const hash = toHex(await crypto.subtle.digest("SHA-256", data));
    if (!file && mark) return; // deleted on another device
    if (file && mark?.hash === hash && mark.md5 === file.md5Checksum) return;
    if (file && mark?.md5 !== file.md5Checksum && isBetter?.(await readItem(tool, file))) return;
    await free();
    const { md5Checksum } = await drive.save(name, await seal(tool.key, name, data), file);
    marks[name] = { hash, md5: md5Checksum };
  };
  const drop = async (name) => {
    check();
    if (files.has(name)) await drive.remove(files.get(name));
    files.delete(name);
    delete marks[name];
  };

  // What you leave out now stays in the backup as it was. Only what you deleted goes, also then.
  const { calls: gone, cleared } = recordings.deleted();
  step("Saving...", 0);
  const history = await tool.name("history");
  const old = files.has(history) ? (await readItem(tool, files.get(history))).calls : [];
  const recent = wants("calls") ? (await recordings.changeRecent()) ?? [] : [];
  delete marks[history]; // it is put together each time
  const calls = joined(recent, old.filter(({ at }) => at > cleared));
  if (JSON.stringify(calls) !== JSON.stringify(old)) await put(history, { kind: "history", calls });

  const all = wants("calls") ? await recordings.list() : [];
  for (const [n, { summary, noVideo, ...info }] of all.entries()) {
    step("Saving your calls...", n / all.length);
    await put(await tool.name("call", info.id), { kind: "call", info, summary: summary ?? null }, (theirs) => !summary && theirs.summary);
  }
  for (const id of gone) for (const kind of ["call", "video"]) await drop(await tool.name(kind, id));

  if (wants("notes")) step("Saving your notes...", 0);
  const mine = wants("notes") ? await notesFor() : { notes: [], gone: [] };
  for (const [n, note] of (mine?.notes ?? []).entries()) {
    step("Saving your notes...", n / mine.notes.length);
    await put(await tool.name("note", note.id), { kind: "note", note }, (theirs) => theirs.note.changed > note.changed);
  }
  for (const id of mine?.gone ?? []) await drop(await tool.name("note", id));
  await keep();

  const left = [];
  for (const one of all) {
    const name = await tool.name("video", one.id);
    const isGoingOn = Date.now() - one.at - one.seconds * 1000 < 60_000; // in another tab
    if (!one.noVideo && !isGoingOn && !files.has(name) && !marks[name]) left.push([name, one]);
  }
  state.left = state.videos ? 0 : left.length;
  if (state.videos) {
    const size = left.reduce((sum, [, one]) => sum + one.size, 0) || 1;
    let done = 0;
    for (const [name, { id }] of left) {
      const parts = lockedParts(tool, name, recordings.pieces(id), async () => { check(); await free(); });
      const file = await drive.saveBig(name, parts, (more) => step("Saving your videos...", Math.min((done += more) / size, 1)));
      check();
      if (!file) continue;
      marks[name] = { md5: file.md5Checksum };
      await keep();
    }
  }
  check();
  state.last = Date.now();
  await keep();
  recordings.forgetDeleted(gone, cleared);
  return { notesMissing: !mine };
});

// Puts the pieces of a video into parts of the same size. The last one says that it is the last, so nothing can be cut off.
async function* lockedParts(tool, name, pieces, wait) {
  let waiting = [];
  let size = 0;
  let n = 0;
  const part = async (isLast) => {
    await wait();
    const whole = new Uint8Array(await new Blob(waiting).arrayBuffer());
    waiting = [];
    size = 0;
    return { data: await seal(tool.key, `${name} ${n++}${isLast ? " last" : ""}`, whole), isLast };
  };
  for await (const piece of pieces) {
    for (let at = 0; at < piece.length;) {
      if (size === PART - EXTRA) yield await part(false);
      const some = piece.subarray(at, at + PART - EXTRA - size);
      waiting.push(some);
      size += some.length;
      at += some.length;
    }
  }
  yield await part(true);
}

// ---------- bringing it back ----------

export const restore = (step, free, withVideos) => alone(async (files, tool, check) => {
  const small = [...files.values()].filter(({ name }) => name.startsWith("a"));
  const found = { past: 0, calls: 0, notes: 0, allNotes: [], videos: 0, broken: 0, notesMissing: false };
  const notes = [];
  const have = new Map((await recordings.list()).map((one) => [one.id, one]));
  let n = 0;
  const one = async (file) => {
    let item;
    const data = await drive.read(file);
    check();
    try {
      item = parse(await unseal(tool.key, file.name, data));
    } catch (error) {
      console.warn("A file of the backup is broken", error);
      found.broken++;
      return;
    }
    if (item.kind === "history") await recordings.changeRecent((calls) => {
      const all = joined(calls, item.calls);
      found.past = all.length - calls.length;
      return all;
    });
    else if (item.kind === "note") notes.push(item.note);
    else if (item.kind === "call") {
      const known = have.get(item.info.id);
      if (!known) {
        await recordings.bringBack({ ...item.info, noVideo: true }, item.summary);
        have.set(item.info.id, { ...item.info, noVideo: true });
        found.calls++;
      } else if (item.summary && !known.summary) await recordings.saveSummary(known.id, item.summary);
    }
    const hash = item.kind === "history" ? null : toHex(await crypto.subtle.digest("SHA-256", words.encode(JSON.stringify(item))));
    if (hash) state.marks[file.name] = { hash, md5: file.md5Checksum };
    step("Restoring your calls and notes...", ++n / small.length);
  };
  step("Restoring your calls and notes...", 0);
  const queue = [...small];
  await Promise.all([1, 2, 3, 4].map(async () => { for (let file; (file = queue.shift());) await one(file); }));
  found.allNotes = notes;
  if (notes.length) {
    const count = await bringNotes(notes);
    found.notesMissing = count === null;
    found.notes = count ?? 0;
  }
  if (found.notesMissing) for (const note of notes) delete state.marks[await tool.name("note", note.id)];
  await keep();

  const missing = [];
  found.lost = 0; // their videos never came into the backup
  for (const call of have.values()) {
    const file = call.noVideo && files.get(await tool.name("video", call.id));
    if (file) missing.push([call, file]);
    else if (call.noVideo) found.lost++;
  }
  const size = missing.reduce((sum, [, file]) => sum + Number(file.size), 0);
  if (!withVideos) return { ...found, left: missing.length, size };
  let done = 0;
  for (const [{ noVideo, summary, ...info }, file] of missing) {
    const count = Math.ceil(file.size / PART);
    const pieces = async function* () {
      for (let n = 0; n < count; n++) {
        await free();
        const data = await drive.read(file, n * PART, Math.min((n + 1) * PART, Number(file.size)));
        check();
        yield await unseal(tool.key, `${file.name} ${n}${n === count - 1 ? " last" : ""}`, data);
        step("Restoring your videos...", (done += data.length) / size);
      }
    };
    await recordings.bringVideo(info, pieces());
    state.marks[file.name] = { md5: file.md5Checksum };
    found.videos++;
  }
  await keep();
  return { ...found, left: 0, size: 0 };
});
