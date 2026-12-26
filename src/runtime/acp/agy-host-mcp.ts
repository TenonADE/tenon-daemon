import { connect } from "node:net";

const socketPath = process.argv[2];
if (!socketPath) process.exit(1);

const socket = connect(socketPath);
process.stdin.pipe(socket);
socket.pipe(process.stdout);

const stop = (code = 0) => {
  socket.destroy();
  process.exit(code);
};

socket.on("error", () => stop(1));
socket.on("close", () => process.exit(0));
process.stdin.on("error", () => stop(0));
process.stdout.on("error", () => stop(0));
process.stdin.on("end", () => socket.end());
