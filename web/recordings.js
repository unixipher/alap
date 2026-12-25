// Recorded calls with their transcripts. They stay in this browser, in its own database, and never go to our server.
//
// Everything is locked with a key that belongs to one account. Our server gives that key only to someone who is
// logged in with that account, and this page never saves it. So after a login with another account, the
// recordings are still on the disk, but nobody can open them, or see whose they are.

import { token } from "./login.js";

const NAME = "alap";
const BATCH = 8; // pieces to read at once
const words = new TextEncoder();

let account = null; // { owner, key } of the person who is logged in
let turn = 0; // goes up when someone logs in or out
let opened = null;

function database() {
  return (opened ??= new Promise((done, fail) => {
    const asked = indexedDB.open(NAME, 1);
    asked.onupgradeneeded = () => {
      asked.result.createObjectStore("calls", { keyPath: "id" }).createIndex("owner", "owner");
      asked.result.createObjectStore("pieces"); // [id of the call, number] -> a locked piece of the video
    };
    asked.onsuccess = () => {
      asked.result.onversionchange = () => { asked.result.close(); opened = null; };
      done(asked.result);
    };
    asked.onerror = () => { opened = null; fail(asked.error); };
  }));
}

const answer = (asked) => new Promise((done, fail) => {
  asked.onsuccess = () => done(asked.result);
  asked.onerror = () => fail(asked.error);
});

// Runs `work` with both parts of the database, and returns when everything is on the disk.
async function change(work) {
  const all = (await database()).transaction(["calls", "pieces"], "readwrite");
  await new Promise((done, fail) => {
    all.oncomplete = done;
    all.onerror = all.onabort = () => fail(all.error ?? new Error("Could not save"));
    work(all.objectStore("calls"), all.objectStore("pieces"));
  });
}

// ---------- the key ----------

// Returns whether this person can record.
export async function unlock() {
  const mine = ++turn;
  account = null;
  const response = await fetch("/recording-key", { method: "POST", headers: { authorization: `Bearer ${await token()}` } });
  if (!response.ok) return false;
  const base = await crypto.subtle.importKey("raw", await response.arrayBuffer(), "HKDF", false, ["deriveKey", "deriveBits"]);
  const use = (info) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: words.encode(`alap ${info}`) });
  const key = await crypto.subtle.deriveKey(use("lock"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  // Tells which recordings are ours, without telling who we are
  const mark = new Uint8Array(await crypto.subtle.deriveBits(use("owner"), base, 128));
  if (mine !== turn) return false;
  account = { key, owner: Array.from(mark, (byte) => byte.toString(16).padStart(2, "0")).join("") };
  return true;
}

export function forget() {
  turn++;
  account = null;
}

// `place` says what this is, so nobody can put a piece in the place of another one.
async function lock({ key }, place, data) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { iv, data: await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: words.encode(place) }, key, data) };
}
const open = ({ key }, place, { iv, data }) =>
  crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: words.encode(place) }, key, data);

// ---------- saving ----------

// Saves a call while it goes on, so a crash loses only the last seconds.
// `info` is { room, names, at, seconds, type, size, lines: [{ at, name, text }] }
export function newRecording(info) {
  const mine = account;
  if (!mine) throw new Error("Log in again to record");
  const id = crypto.randomUUID();
  let count = 0;
  return {
    id,
    async save(piece) {
      const place = count;
      if (piece) count++;
      const video = piece && (await lock(mine, `${id} ${place}`, piece));
      const about = await lock(mine, `${id} about`, words.encode(JSON.stringify(info)));
      await change((calls, pieces) => {
        if (video) pieces.put(video, [id, place]);
        calls.put({ id, owner: mine.owner, about });
      });
    },
  };
}

// A summary has its own place, so making one never writes the rest again.
export async function saveSummary(id, summary) {
  const mine = account;
  if (!mine) throw new Error("Log in with the account that recorded this");
  const locked = await lock(mine, `${id} summary`, words.encode(JSON.stringify(summary)));
  await change((calls) => {
    // It may be deleted by now, or belong to someone else who logged in meanwhile
    calls.get(id).onsuccess = ({ target }) => target.result?.owner === mine.owner && calls.put({ ...target.result, summary: locked });
  });
}

export const remove = (id) => change((calls, pieces) => {
  calls.delete(id);
  pieces.delete(IDBKeyRange.bound([id], [id, []]));
});

// ---------- reading ----------

// All recordings of this account, the newest first.
export async function list() {
  const mine = account;
  if (!mine) return [];
  const calls = (await database()).transaction("calls").objectStore("calls");
  const found = await Promise.all((await answer(calls.index("owner").getAll(mine.owner))).map(async ({ id, about, summary }) => {
    const read = async (place, locked) => JSON.parse(new TextDecoder().decode(await open(mine, `${id} ${place}`, locked)));
    try {
      return { ...(await read("about", about)), id, summary: summary && (await read("summary", summary).catch(() => null)) };
    } catch (error) {
      console.warn("Could not open a recording", error);
    }
  }));
  return mine === account ? found.filter(Boolean).sort((a, b) => b.at - a.at) : [];
}

// The whole video. The browser puts big ones on the disk, so this reads and opens only a few pieces at once.
export async function video({ id, type }) {
  const mine = account;
  const parts = [];
  for (let from = 0; ; from += BATCH) {
    const pieces = (await database()).transaction("pieces").objectStore("pieces");
    const locked = await answer(pieces.getAll(IDBKeyRange.bound([id, from], [id, from + BATCH - 1])));
    if (mine !== account || !mine) throw new Error("Log in with the account that recorded this");
    parts.push(new Blob(await Promise.all(locked.map((piece, n) => open(mine, `${id} ${from + n}`, piece)))));
    if (locked.length < BATCH) return new Blob(parts, { type });
  }
}
