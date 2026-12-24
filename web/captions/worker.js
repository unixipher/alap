// Turns speech into text. It runs only while captions are on. Stopping this worker frees all of its memory.

importScripts("engine.js", "recognizer.js");

const FILES = ["engine.wasm", "encoder.onnx", "decoder.onnx", "joiner.onnx", "tokens.txt"];
const ALL = 87.6e6; // bytes, to show how much has come
const STORE = "captions-1"; // change this together with the files
const LATE = 4000; // milliseconds. A slow computer leaves something out, instead of falling behind more and more.

let engine = null;
let recognizer = null;
const people = new Map(); // id -> { stream, rate, text }

// The first time, a file goes to the disk of this device. After that it comes from there.
let come = 0;
let told = -1;
async function load(name) {
  const url = new URL(`english/${name}`, location).href;
  const store = await self.caches?.open(STORE).catch(() => null); // a private window may not have it
  const kept = await store?.match(url);
  if (kept) return kept;
  const response = await fetch(url);
  // For a file that is not there, our server gives the first page.
  if (!response.ok || response.headers.get("content-type")?.includes("html")) throw new Error(`${name} is missing on the server`);
  const counted = new Response(response.body.pipeThrough(new TransformStream({
    transform(part, next) {
      come += part.length;
      const percent = Math.min(Math.floor((come / ALL) * 100), 99);
      if (percent !== told) postMessage({ percent });
      told = percent;
      next.enqueue(part);
    },
  })), { headers: { "content-type": response.headers.get("content-type") ?? "" } });
  if (!store) return counted;
  try {
    await store.put(url, counted);
    return await store.match(url);
  } catch (error) {
    console.warn("Could not keep the captions on this device", error); // the disk may be full
    return fetch(url);
  }
}

// Gives the engine a file that stays on the disk, and is read in small pieces. A copy in memory would double what
// the captions need.
const PIECE = 1 << 20;
function addFile(name, blob) {
  const reader = new FileReaderSync();
  const file = engine.FS.create(`/${name}`);
  file.usedBytes = blob.size;
  file.stream_ops = {
    ...file.stream_ops,
    read(_, memory, at, length, from) {
      const end = Math.min(from + length, blob.size);
      for (let here = from; here < end; here += PIECE) {
        const piece = reader.readAsArrayBuffer(blob.slice(here, Math.min(here + PIECE, end)));
        memory.set(new Uint8Array(piece), at + here - from);
      }
      return Math.max(end - from, 0);
    },
  };
}

async function start() {
  const program = await WebAssembly.compileStreaming(load(FILES[0]));
  engine = await Module({ print() {}, printErr() {}, program });
  for (const name of FILES.slice(1)) addFile(name, await (await load(name)).blob());
  recognizer = createOnlineRecognizer(engine, {
    featConfig: { sampleRate: 16_000, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: "/encoder.onnx", decoder: "/decoder.onnx", joiner: "/joiner.onnx" },
      tokens: "/tokens.txt", numThreads: 1, provider: "cpu", debug: 0,
    },
    decodingMethod: "greedy_search",
    maxActivePaths: 4,
    // A sentence ends after a pause, or when it gets very long.
    enableEndpoint: 1, rule1MinTrailingSilence: 2.4, rule2MinTrailingSilence: 0.8, rule3MinUtteranceLength: 20,
  });
  for (const name of FILES.slice(1)) engine.FS.unlink(`/${name}`); // the engine has what it needs now
}

function read(person, id, isOver) {
  while (recognizer.isReady(person.stream)) recognizer.decode(person.stream);
  const text = recognizer.getResult(person.stream).text.trim();
  const isEnd = isOver || recognizer.isEndpoint(person.stream);
  if (text && (text !== person.text || isEnd)) postMessage({ id, text, isEnd });
  person.text = isEnd ? "" : text;
  if (isEnd) recognizer.reset(person.stream);
}

function hear({ id, sound, rate, at, end }) {
  let person = people.get(id);
  if (end) {
    if (!person) return;
    // Half a second of silence brings the last word out. The engine stops when the rate changes, so keep it.
    person.stream.acceptWaveform(person.rate, new Float32Array(person.rate / 2));
    read(person, id, true);
    person.stream.free();
    people.delete(id);
    return;
  }
  if (Date.now() - at > LATE) return;
  if (!person) people.set(id, (person = { stream: recognizer.createStream(), rate, text: "" }));
  person.stream.acceptWaveform(rate, sound);
  read(person, id, false);
}

onmessage = async ({ data: line }) => {
  try {
    await start();
    line.onmessage = ({ data }) => {
      try {
        hear(data);
      } catch (error) {
        postMessage({ broken: error?.message ?? String(error) });
      }
    };
    postMessage({ ready: true });
  } catch (error) {
    postMessage({ broken: error?.message ?? String(error) });
  }
};
