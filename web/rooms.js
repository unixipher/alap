// Call links. Talks to our server about who is in a call and who wants to join.

import { token } from "./login.js";

const SERVER = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;

// Opens a line to the server and says `first()`. When the line breaks, it connects and says that again.
function line(name, first, hear) {
  let socket;
  let closed = false;
  let ready = false; // the server knows who we are, and where we want to be
  let wait = 500;

  async function connect() {
    let proof;
    try {
      proof = await token();
    } catch {
      return again();
    }
    if (closed) return;
    const mine = (socket = new WebSocket(SERVER));
    const send = (message) => mine.readyState === WebSocket.OPEN && mine.send(JSON.stringify(message));
    mine.onopen = () => send({ token: proof ?? "", name });
    mine.onclose = () => {
      ready = false;
      again();
    };
    mine.onmessage = async ({ data }) => {
      const message = JSON.parse(data);
      if (closed) return;
      if (message.type !== "ready") return hear[message.type]?.(message);
      wait = 500;
      send(await first());
      ready = mine.readyState === WebSocket.OPEN;
    };
  }
  function again() {
    if (closed) return;
    setTimeout(() => closed || connect(), wait);
    wait = Math.min(wait * 2, 10_000);
  }

  connect();
  return {
    // Returns whether it is on its way.
    send(message) {
      if (!ready || socket.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(message));
      return true;
    },
    restart: () => socket?.close(),
    close() { closed = true; socket?.close(); },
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
// `hear` has: wait(), entered(room), knocks(people), answer(sdp), people(people, main, breakout), breakouts(message), layers(names), reaction(slot, emoji), chat(from, message), draw(from, message), code(text), out(reason)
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
    const timer = setTimeout(() => stop("Could not reach the server. Please try again."), 12_000);
    const answers = {};
    for (const [type, text] of Object.entries(NO)) answers[type] = () => stop(text);
    const mine = line(name, async () => ({ type: "enter", room, how, offer: await call.offer(), state: call.state, key: call.lock.publicKey }), {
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
      answer: ({ sdp }) => hear.answer(sdp),
      people({ people, main, breakout }) {
        place = breakout;
        call.lock.setPeople(people).then(() => hear.code(call.lock.code));
        hear.people(people, main, breakout);
      },
      breakouts: (message) => hear.breakouts(message),
      layers: ({ on }) => hear.layers(on),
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
