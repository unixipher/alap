// Runs with the sound of the call. It cuts the sound of each person into pieces and gives them to worker.js,
// but only while they speak. Silence costs nothing.

const LOUD = 0.004; // quieter than this is not speech
const PIECE = 0.1; // seconds
const GO_ON = 12; // pieces after the last loud one, so the end of a word is not lost
const BEFORE = 3; // pieces before the first loud one

class Listen extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = Math.round(sampleRate * PIECE);
    this.people = [];
    this.port.onmessage = ({ data }) => (this.out = data); // the line to worker.js
  }

  process(inputs) {
    if (this.out) inputs.forEach((channels, id) => this.hear(id, channels));
    return true;
  }

  hear(id, [channel]) {
    const person = (this.people[id] ??= { piece: new Float32Array(this.size), length: 0, left: 0, old: [] });
    if (!channel) return person.left && this.stop(id, person); // nobody is there any more
    for (let from = 0; from < channel.length;) {
      const part = channel.subarray(from, from + this.size - person.length);
      person.piece.set(part, person.length);
      person.length += part.length;
      from += part.length;
      if (person.length === this.size) this.next(id, person);
    }
  }

  next(id, person) {
    const { piece } = person;
    person.piece = new Float32Array(this.size);
    person.length = 0;
    const isLoud = Math.sqrt(piece.reduce((sum, x) => sum + x * x, 0) / piece.length) > LOUD;
    if (isLoud) {
      for (const old of person.old) this.send(id, old);
      person.old = [];
      person.left = GO_ON;
    } else if (!person.left) {
      person.old.push(piece);
      if (person.old.length > BEFORE) person.old.shift();
      return;
    }
    this.send(id, piece);
    if (!isLoud && --person.left === 0) this.stop(id, person);
  }

  send(id, sound) {
    this.out.postMessage({ id, sound, rate: sampleRate, at: Date.now() }, [sound.buffer]);
  }

  stop(id, person) {
    person.left = 0;
    this.out.postMessage({ id, end: true });
  }
}
registerProcessor("listen", Listen);
