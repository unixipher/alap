// Keeps time for a recording. Browsers slow down the clock of a page that is not visible, but not this one.
onmessage = ({ data }) => setInterval(() => postMessage(0), data);
