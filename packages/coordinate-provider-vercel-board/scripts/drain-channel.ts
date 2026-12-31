// Drain a channel: claim every ready task and complete it, so a smoke run
// leaves the board as it found it.
//
// This lives in the adapter's package because the SDK is its dependency.

import { board } from "@vercel/board";

const url = process.env["BOARD_URL"];
if (url === undefined || url.trim() === "") {
  process.stderr.write("drain-channel: BOARD_URL is not set\n");
  process.exit(1);
}
const channel = process.env["BOARD_CHANNEL"] ?? "work/";

const b = board();
let drained = 0;
// A claim only answers once per call, and the board's list is a snapshot, so
// the drain asks for a claim until it gets nothing.
for (;;) {
  const claimed = await b.tasks.claim({ channel, lease: 60, wait: 0 });
  if (claimed === null) {
    break;
  }
  await claimed.complete("drained by the coordinate real-board smoke");
  drained += 1;
  if (drained > 50) {
    break;
  }
}
process.stdout.write("drained " + String(drained) + "\n");
