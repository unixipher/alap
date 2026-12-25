// Call links. Talks to our server about who is in a call and who wants to join.

import { token } from "./login.js";

const SERVER = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;

const LONG = 1000; // letters. Longer messages go smaller, as the description of a connection is long.
const canZip = "CompressionStream" in window && "DecompressionStream" in window;
const through = (data, change) => new Response(new Blob([data]).stream().pipeThrough(change));
const zip = (text) => through(text, new CompressionStream("gzip")).arrayBuffer();
const unzip = (data) => through(data, new DecompressionStream("gzip")).text();

const KEEP_SAID = 400; // messages that may not have arrived when the line breaks
const MOVING = 4000; // tells the server that we go on with another socket
const ONLY_NOW = ["chat", "react"]; // you see at once that these do not go out

// Opens a line to the server and says `first(relay)`. When the line breaks, a new one goes on at the same place, and
// both sides say again what did not arrive. After a long break, or `restart()`, it starts anew with `first()`.
function line(name, first, hear) {
  let socket = null;
  let closed = false;
  let ready = false; // the server hears us
  let begun = false; // it knows where we want to be
  let wait = 500;
  let timer = 0;
  let ticket = null; // to go on with a new socket
  let heard = 0; // how many messages we heard, and how many we said
  let said = 0;
  let last = []; // what we said last

  async function connect() {
    clearTimeout(timer);
    const old = socket;
    let proof;
    try {
      proof = await token();
    } catch {
      return again();
    }
    if (closed || socket !== old) return;
    const mine = (socket = new WebSocket(SERVER));
    mine.binaryType = "arraybuffer";
    let work = Promise.resolve();
    mine.onopen = () => mine.send(JSON.stringify({ token: proof ?? "", name, zip: canZip, resume: ticket ? { ticket, heard } : undefined }));
    mine.onclose = () => mine === socket && again();
    // Opening a message takes a moment, and the next one must not overtake it.
    mine.onmessage = ({ data }) => (work = work.then(() => take(mine, data)).catch((error) => console.warn(error)));
  }

  async function take(mine, data) {
    const message = JSON.parse(typeof data === "string" ? data : await unzip(data));
    if (closed || mine !== socket) return;
    if (message.type === "ready") {
      wait = 500;
      begun = false;
      ({ ticket } = message);
      heard = said = 0;
      last = [];
      // What comes first may take long, and then the line may be another one.
      return void Promise.resolve(first(message.relay)).then((ask) => {
        if (mine !== socket || closed) return;
        ready = begun = true;
        say(ask);
      }).catch((error) => console.warn(error));
    }
    if (message.type === "again") return restart();
    if (message.type === "resumed") {
      wait = 500;
      const missing = said - message.heard;
      if (missing > last.length || missing < 0) return restart();
      ready = true;
      if (missing) for (const text of last.slice(-missing)) bring(text);
      return hear.resumed?.();
    }
    heard += 1;
    hear[message.type]?.(message);
  }

  let bringing = Promise.resolve();
  function bring(text) {
    const mine = socket;
    bringing = bringing.then(async () => {
      const data = canZip && text.length > LONG ? await zip(text) : text;
      if (mine === socket && mine.readyState === WebSocket.OPEN) mine.send(data);
    }).catch((error) => console.warn(error));
  }
  function say(message) {
    const text = JSON.stringify(message);
    said += 1;
    last.push(text);
    if (last.length > KEEP_SAID) last.shift();
    if (ready) bring(text);
  }

  function again() {
    ready = false;
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(connect, wait);
    wait = Math.min(wait * 2, 10_000);
  }
  // Leaves this socket, also when the browser has not noticed yet that it is broken.
  function drop(code) {
    const old = socket;
    socket = null;
    ready = false;
    old?.close(code);
  }
  function restart() {
    ticket = null;
    begun = false;
    drop(1000);
    again();
  }
  function reconnect() {
    if (closed || !socket || socket.readyState === WebSocket.CONNECTING) return;
    drop(MOVING);
    connect();
  }
  const online = () => ready || closed || connect();
  addEventListener("online", online);

  connect();
  return {
    // Returns whether it is on its way. In a short break, it goes out right after that.
    send(message) {
      const now = ready && socket?.readyState === WebSocket.OPEN;
      if (!now && (!begun || !ticket || ONLY_NOW.includes(message.type))) return false;
      say(message);
      return true;
    },
    restart,
    reconnect,
    close() {
      closed = true;
      clearTimeout(timer);
      removeEventListener("online", online);
      socket?.close(1000);
    },
  };
}

// Calls `next` with the names of the people inside, a problem, and whether you made this link.
export function watchRoom(room, name, next) {
  return line(name, () => ({ type: "watch", room }), {
    inside: ({ names, mine }) => next(names, null, mine),
    busy: () => next([], "Too many tries. Please wait a minute."),
  }).close;
}

const NO = {
  full: "This call is full.",
  gone: "This call is over. Only the person who made the link can start it again.",
  declined: "They did not let you in.",
  busy: "Too many tries. Please wait a minute.",
};

// Goes into a room. `how` is "new" for a new link, "join" for someone's link, or "back" after a reload or for your own link.
// `hear` has: wait(), entered(room), knocks(people), answer(sdp, number), resumed(), people(people, main, breakout), breakouts(message), layers(names, sound), reaction(slot, emoji), chat(from, message), draw(from, message), code(text), out(reason)
export function enterRoom(room, name, how, call, hear) {
  return new Promise((done, fail) => {
    let inside = false;
    let place = 0; // our breakout room
    const stop = (text) => {
      clearTimeout(timer);
      mine.close();
      if (inside) hear.out(text);
      else fail(new Error(text));
    };
    const timer = setTimeout(() => stop("Could not reach the server. Please try again."), 30_000);
    const answers = {};
    for (const [type, text] of Object.entries(NO)) answers[type] = () => stop(text);
    const mine = line(name, async (relay) => ({ type: "enter", room, how, offer: await call.offer(relay), speed: Number.isFinite(call.speed) ? call.speed : undefined, state: call.state, key: call.lock.publicKey }), {
      ...answers,
      wait() {
        clearTimeout(timer);
        hear.wait();
      },
      entered(message) {
        room = message.room; // the server makes up new links
        clearTimeout(timer);
        inside = true;
        how = "back";
        done(mine);
        mine.send({ type: "state", state: call.state });
        hear.entered(room);
      },
      knocks: ({ people }) => hear.knocks(people),
      answer: ({ sdp, number }) => hear.answer(sdp, number),
      resumed: () => hear.resumed(),
      people({ people, main, breakout }) {
        place = breakout;
        call.lock.setPeople(people).then(() => hear.code(call.lock.code));
        hear.people(people, main, breakout);
      },
      breakouts: (message) => hear.breakouts(message),
      layers: ({ on, sound }) => hear.layers(on, sound),
      secret: ({ from, data }) => call.lock.receive(from, data),
      chat: ({ from, data }) => call.lock.openChat(from, data, (message) => hear.chat(from, message)),
      draw({ from, data }) {
        const at = place; // it takes a moment to open, and we may be in another room then
        call.lock.openDraw(from, data, (message) => at === place && hear.draw(from, message));
      },
      reaction: ({ slot, emoji }) => hear.reaction(slot, emoji),
    });
    // The person may leave before anyone let them in.
    call.stopAsking = () => {
      clearTimeout(timer);
      mine.close();
    };
  });
}
