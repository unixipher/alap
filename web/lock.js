// End-to-end encryption: the keys. Only the people in a call can see and hear it, and our server cannot.
//
// Everyone has a pair of keys, made new for each call. The public one goes to the others. With it, they lock
// the key of their video and sound, so that only you can open it. The server passes on what it cannot read.
// A server that cheats would have to give out wrong public keys, and then the security codes differ.

import { Frames } from "./frames.js";

const text = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const bytes = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const PAIR = { name: "ECDH", namedCurve: "P-256" };

// The others need a moment to get a new key before we use it.
const HANDOVER = 500;

// Marks a chat message, so the server cannot pass one off as a key, or a key as a message.
const CHAT = new TextEncoder().encode("alap chat");

const IN_PAGE = "createEncodedStreams" in (window.RTCRtpSender?.prototype ?? {});
export const canLock = () => (IN_PAGE || "RTCRtpScriptTransform" in window) && Boolean(crypto.subtle);
export const CONNECTION = IN_PAGE ? { encodedInsertableStreams: true } : {};

export class Lock {
  // `send(to, data)` brings a locked key to someone.
  constructor(send) {
    this.send = send;
    if (IN_PAGE) this.frames = new Frames();
    else this.worker = new Worker("/lock-worker.js", { type: "module" });
    this.people = new Map(); // id -> { key, shared }
    this.early = new Map(); // keys from people we have not heard of yet
    this.earlyChats = []; // and their chat messages, such as just after our line broke
    this.number = 0;
    this.used = false; // somebody has our key
    this.code = "";
    this.seen = new Set(); // chat messages that came, so the server cannot bring one twice
    this.work = this.start();
  }

  async start() {
    this.pair = await crypto.subtle.generateKey(PAIR, false, ["deriveBits"]);
    this.publicKey = text(await crypto.subtle.exportKey("raw", this.pair.publicKey));
    await this.newKey();
    this.tell({ use: this.mine });
  }

  // One thing after another, in the order the server says it.
  next(work) {
    return (this.work = this.work.then(work).catch((error) => console.warn(error)));
  }

  async newKey() {
    this.number = (this.number + 1) % 256;
    this.raw = crypto.getRandomValues(new Uint8Array(32));
    this.mine = { number: this.number, key: await crypto.subtle.importKey("raw", this.raw, "AES-GCM", false, ["encrypt"]) };
  }

  tell(message) {
    if (IN_PAGE) this.frames.tell(message);
    else this.worker.postMessage(message);
  }

  // Everything that a line sends or receives gets locked or unlocked. This must happen before the connection starts.
  onSender(sender, video) {
    this.watch(sender, { send: true, video });
  }
  onReceiver(receiver, video, slot) {
    this.watch(receiver, { send: false, video, slot });
  }
  watch(line, options) {
    if (IN_PAGE) this.frames.run(line.createEncodedStreams(), options).catch(() => {});
    else line.transform = new RTCRtpScriptTransform(this.worker, options);
  }

  // After a new connection, we are someone new for the others.
  reset() {
    return this.next(() => {
      this.people.clear();
      this.early.clear();
    });
  }

  // The server says who is in the call. When that changes, a new key makes sure that nobody can open
  // what was said before they came or after they left.
  setPeople(list) {
    return this.next(async () => {
      const slots = [];
      for (const { slot, id } of list) slots[slot] = id;
      this.tell({ slots, people: list.map(({ id }) => id) });
      const before = this.people;
      if (before.size === list.length && list.every(({ id, key }) => before.get(id)?.key === key)) return;
      this.people = new Map();
      for (const { id, key } of list) {
        const old = before.get(id);
        try {
          this.people.set(id, old?.key === key ? old : { key, shared: await this.sharedWith(key) });
        } catch (error) {
          console.warn("Someone has a broken key", error);
        }
      }
      this.code = await this.makeCode();
      if (!this.people.size) return;
      if (this.used) await this.newKey();
      this.used = true;
      for (const [id, { shared }] of this.people) this.send(id, await this.pack(shared));
      const someoneStays = [...this.people.keys()].some((id) => before.has(id));
      clearTimeout(this.timer);
      const { mine } = this;
      this.timer = setTimeout(() => this.tell({ use: mine }), someoneStays ? HANDOVER : 0);
      for (const [id, person] of this.people) {
        const data = this.early.get(id);
        this.early.delete(id);
        if (data) await this.unpack(id, person, data);
      }
      const chats = this.earlyChats;
      this.earlyChats = [];
      for (const { from, data, next } of chats) this.openChat(from, data, next);
    });
  }

  // Two people make the same secret from their own private key and the public key of the other. There is one
  // key for each direction, so the server cannot send our own message back to us.
  async sharedWith(publicKey) {
    const theirs = await crypto.subtle.importKey("raw", bytes(publicKey), PAIR, false, []);
    const secret = await crypto.subtle.deriveBits({ name: "ECDH", public: theirs }, this.pair.privateKey, 256);
    const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
    const keyFor = (from, to, use) => crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode(`alap ${from} ${to}`) },
      base, { name: "AES-GCM", length: 256 }, false, [use]);
    return {
      out: await keyFor(this.publicKey, publicKey, "encrypt"),
      in: await keyFor(publicKey, this.publicKey, "decrypt"),
    };
  }

  async pack(shared) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const locked = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, shared.out, new Uint8Array([this.number, ...this.raw]));
    return text(new Uint8Array([...iv, ...new Uint8Array(locked)]));
  }

  // Someone sent us the key of their video and sound. It may come just before the server says who they are.
  receive(from, data) {
    return this.next(() => {
      const person = this.people.get(from);
      if (person) return this.unpack(from, person, data);
      if (this.early.size < 20) this.early.set(from, data);
    });
  }

  async unpack(from, { shared }, data) {
    const all = bytes(data);
    const opened = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.subarray(0, 12) }, shared.in, all.subarray(12)));
    const key = await crypto.subtle.importKey("raw", opened.subarray(1), "AES-GCM", false, ["decrypt"]);
    this.tell({ key: { person: from, number: opened[0], key } });
  }

  // Locks a chat message for each of these people, given by their public keys. It goes to all of them, or fails.
  chat(keys, message, send) {
    const work = async () => {
      const plain = new TextEncoder().encode(JSON.stringify(message));
      const found = [...this.people].filter(([, { key }]) => keys.includes(key));
      if (!found.length || found.length !== keys.length) throw new Error("Someone is not connected");
      const all = await Promise.all(found.map(async ([id, { shared }]) => {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const locked = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: CHAT }, shared.out, plain);
        return [id, btoa(Array.from(new Uint8Array([...iv, ...new Uint8Array(locked)]), (b) => String.fromCharCode(b)).join(""))];
      }));
      for (const [id, data] of all) send(id, data);
    };
    return new Promise((done, fail) => this.next(() => work().then(done, fail)));
  }

  // Calls `next` with a chat message that someone sent us.
  openChat(from, data, next) {
    return this.next(async () => {
      const person = this.people.get(from);
      if (!person) {
        if (this.earlyChats.length < 20) this.earlyChats.push({ from, data, next });
        return;
      }
      const all = bytes(data);
      const iv = all.subarray(0, 12);
      const opened = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: CHAT }, person.shared.in, all.subarray(12));
      if (this.seen.has(text(iv))) return;
      this.seen.add(text(iv));
      next(JSON.parse(new TextDecoder().decode(opened)));
    });
  }

  // The same 30 digits for everyone, when nobody has changed the keys on the way.
  async makeCode() {
    if (!this.people.size) return "";
    const all = [this.publicKey, ...[...this.people.values()].map(({ key }) => key)].sort().join(" ");
    const hash = new DataView(await crypto.subtle.digest("SHA-512", new TextEncoder().encode(`alap code ${all}`)));
    return Array.from({ length: 6 }, (_, n) => String(hash.getBigUint64(n * 8) % 100_000n).padStart(5, "0")).join(" ");
  }

  close() {
    clearTimeout(this.timer);
    this.worker?.terminate();
  }
}
