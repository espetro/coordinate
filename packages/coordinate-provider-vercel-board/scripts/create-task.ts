// Create a task on a Board for smoke verification. Prints the task's id.
//
// This lives in the adapter's package because the SDK is its dependency. The
// core never imports the SDK, so a smoke that creates a task has to run from
// the package that has it.

import { board } from "@vercel/board";

const url = process.env["BOARD_URL"];
if (url === undefined || url.trim() === "") {
  process.stderr.write("create-task: BOARD_URL is not set\n");
  process.exit(1);
}
const channel = process.env["BOARD_CHANNEL"] ?? "work/";

const b = board();
const created = await b.tasks.create(channel, {
  text: process.env["BOARD_TASK_TEXT"] ?? "echo hello from real board",
  claim: false,
});
process.stdout.write(created.task.id + "\n");
