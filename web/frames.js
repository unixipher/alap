// Locks every piece of video and sound before it leaves this browser, and unlocks what the others send.
// The keys come from lock.js. This runs in the page where that is possible, because it needs less memory.
// Other browsers run it in a worker (lock-worker.js).
//
// A locked frame is: a few open bytes, the locked rest, a counter (4 bytes) and the number of the key (1 byte).
// The server needs the open bytes to see where a whole picture starts. They say nothing about what is in it.

const TAG = 12;
const TAIL = 5;

export class Frames {
  mine = null; // { number, key } for what we send
  counter = 0;
  slots = []; // who is in each slot
  keys = new Map(); // for each person, the keys they used last: number -> key
  lines = new Map(); // the lines of the others that show video

  tell({ use, slots, people, key }) {
    if (use) this.mine = use;
    if (slots) {
      this.slots = slots;
      for (const person of this.keys.keys()) if (!people.includes(person)) this.keys.delete(person);
    }
    if (key) {
      const known = this.keys.get(key.person) ?? new Map();
      known.delete(key.number);
      known.set(key.number, key.key);
      if (known.size > 3) known.delete(known.keys().next().value);
      this.keys.set(key.person, known);
    }
    // What came before the key is lost, so ask for a whole picture.
    for (const [slot, line] of this.lines) {
      if (!line.missed || !this.keys.has(this.slots[slot])) continue;
      line.missed = false;
      line.askPicture?.().catch(() => {});
    }
  }

  // One line of video or sound. All its frames go through here.
  async run({ readable, writable }, { send, video, slot }, askPicture) {
    const line = { missed: false, askPicture };
    if (!send && video) this.lines.set(slot, line);
    const reader = readable.getReader();
    const writer = writable.getWriter();
    for (;;) {
      const { done, value: frame } = await reader.read();
      if (done) return;
      const data = new Uint8Array(frame.data);
      let result = null;
      try {
        result = send ? await lock(data, video, this.mine, ++this.counter) : await unlock(data, video, this.keys.get(this.slots[slot]));
      } catch {
        // changed on the way, or for another key
      }
      // Without a key, nothing goes out and nothing is shown.
      if (result) {
        frame.data = result.buffer;
        await writer.write(frame);
      } else {
        line.missed = true;
      }
      free(data);
      free(result);
    }
  }
}

// A video makes many MB of used frames in a second, and the browser cleans up late. So each one is freed at once.
const free = (data) => data?.buffer.byteLength && data.buffer.transfer?.(0);

// H.264 frames are made of parts, and each starts with 0 0 1. Finds the first part with a picture.
function findPicture(data) {
  for (let i = 2; i + 1 < data.length; i++) {
    if (data[i] !== 1 || data[i - 1] || data[i - 2]) continue;
    const type = data[i + 1] & 31;
    if (type === 1 || type === 5) return i + 1;
  }
  return -1;
}

// Which bytes stay open: up to `end`. Those from `start` are checked for changes.
function openPart(data, video) {
  if (!video) return { start: 0, end: 1 };
  const isH264 = !data[0] && !data[1] && (data[2] === 1 || (!data[2] && data[3] === 1));
  if (!isH264) return { start: 0, end: data[0] & 1 ? 3 : 10 }; // VP8
  const start = findPicture(data);
  return start < 0 ? null : { start, end: Math.min(start + 4, data.length), isH264 };
}

function settings(number, count, open) {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(8, count);
  iv[0] = number;
  return { name: "AES-GCM", iv, additionalData: open, tagLength: TAG * 8 };
}

export async function lock(data, video, mine, count) {
  const part = openPart(data, video);
  if (!mine || !part || data.length < part.end || count > 0xffffffff) return null;
  const { start, end, isH264 } = part;
  const open = data.subarray(start, end);
  const locked = new Uint8Array(await crypto.subtle.encrypt(settings(mine.number, count, open), mine.key, data.subarray(end)));
  const tail = [count >>> 24, (count >>> 16) & 255, (count >>> 8) & 255, count & 255, mine.number];
  if (isH264) tail.push(128); // a part may not end with 0
  const marks = isH264 ? putMarks(open, locked, tail) : 0;
  const result = new Uint8Array(end + locked.length + tail.length + marks);
  result.set(data.subarray(0, end));
  if (marks) {
    putMarks(open, locked, tail, result, end);
  } else {
    result.set(locked, end);
    result.set(tail, end + locked.length);
  }
  free(locked);
  return result;
}

export async function unlock(data, video, known) {
  const part = openPart(data, video);
  if (!known || !part) return null;
  const { start, end, isH264 } = part;
  const open = data.subarray(start, end);
  const rest = isH264 ? takeMarks(open, data.subarray(end)) : data.subarray(end);
  const tail = rest.length - TAIL;
  if (tail < TAG) return null;
  const count = new DataView(rest.buffer, rest.byteOffset).getUint32(tail);
  const number = rest[tail + 4];
  const key = known.get(number);
  if (!key) return null;
  const opened = new Uint8Array(await crypto.subtle.decrypt(settings(number, count, open), key, rest.subarray(0, tail)));
  const result = new Uint8Array(end + opened.length);
  result.set(data.subarray(0, end));
  result.set(opened, end);
  free(opened);
  return result;
}

// Locked bytes may look like the start of a new H.264 part. As the format asks, a 3 goes between two zeros
// and a number up to 3.
const zerosAtEnd = (data) => (data.at(-1) ? 0 : data.at(-2) ? 1 : 2);

// Counts the marks, and writes everything into `result` when there is one.
function putMarks(open, locked, tail, result, place) {
  let zeros = zerosAtEnd(open);
  let marks = 0;
  for (const part of [locked, tail]) {
    for (let i = 0; i < part.length; i++) {
      const byte = part[i];
      if (zeros >= 2 && byte <= 3) {
        if (result) result[place++] = 3;
        marks++;
        zeros = 0;
      }
      if (result) result[place++] = byte;
      zeros = byte ? 0 : zeros + 1;
    }
  }
  return marks;
}

// Works in the same memory. Returns what is left, without the last 128.
function takeMarks(open, data) {
  let zeros = zerosAtEnd(open);
  let end = data.length;
  while (end && !data[end - 1]) end--;
  let length = 0;
  for (let i = 0; i < end; i++) {
    const byte = data[i];
    if (zeros >= 2 && byte === 3) {
      zeros = 0;
      continue;
    }
    data[length++] = byte;
    zeros = byte ? 0 : zeros + 1;
  }
  return data.subarray(0, Math.max(length - 1, 0));
}
