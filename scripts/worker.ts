/* Feed and watcher without the web server, for running the watcher on its own box. */
process.env.RUN_FEED ??= "1";
process.env.RUN_WATCHER ??= "1";
const { startLoops } = await import("../src/server.ts");
startLoops();
console.log("worker running: graduated feed and round settlement watcher");
