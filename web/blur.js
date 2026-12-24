// Blurs what is behind you, before your video leaves this device. The work happens in blur-worker.js, which loads
// only when you turn it on. When you turn it off, the worker goes, and its memory with it.

export const LEVELS = ["off", "low", "medium", "high"];
export const wantedBlur = () => (LEVELS.includes(localStorage.blur) ? localStorage.blur : "off");
export const setWantedBlur = (level) => (localStorage.blur = level);

const START_LIMIT = 30_000;
const IN_PAGE = "MediaStreamTrackGenerator" in window && "MediaStreamTrackProcessor" in window; // Chrome, Edge, Brave
const newWorker = () => new Worker("/blur-worker.js");

// Safari can do it too, but only its workers know that. Firefox cannot.
let answer = null;
export const canBlur = () => (answer ??= IN_PAGE ? Promise.resolve(true) : new Promise((done) => {
  if (!("OffscreenCanvas" in window)) return done(false);
  const worker = newWorker();
  worker.onmessage = ({ data }) => { done(data.canSwap); worker.terminate(); };
  worker.onerror = () => { done(false); worker.terminate(); };
  worker.postMessage({ ask: true });
}));

// Gives a new track with the blurred picture. `broken()` is called when it stops working later.
export async function blurBackground(camera, level, broken, signal) {
  const worker = newWorker();
  let track = null;
  let copy = null;
  let over = false;
  let works = false;
  const stop = () => {
    over = true;
    worker.terminate();
    track?.stop();
    copy?.stop();
  };
  const ready = new Promise((done, fail) => {
    const lose = (reason) => {
      console.warn("Background blur:", reason);
      fail(new Error("Could not blur the background"));
      if (works && !over) broken();
    };
    worker.onerror = ({ message }) => lose(message);
    worker.onmessage = ({ data }) => {
      if (data.track) track = data.track;
      if (data.ready) done();
      if (data.broken) lose(data.broken);
    };
    signal.addEventListener("abort", () => fail(new Error("The call is over")), { once: true });
    setTimeout(() => fail(new Error("Could not blur the background")), START_LIMIT);
  });
  worker.postMessage({ level });
  copy = camera.clone();
  if (IN_PAGE) {
    track = new MediaStreamTrackGenerator({ kind: "video" });
    const { readable } = new MediaStreamTrackProcessor({ track: copy, maxBufferSize: 1 });
    const { writable } = track;
    worker.postMessage({ readable, writable }, [readable, writable]);
  } else {
    worker.postMessage({ track: copy }, [copy]);
  }
  try {
    await ready;
  } catch (error) {
    stop();
    throw error;
  }
  works = true;
  return { get track() { return track; }, setLevel: (level) => worker.postMessage({ level }), stop };
}
