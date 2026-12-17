/**
 * Prints the room and scribe links for the exam room interpreter
 * (src/runtime/examRoom/examRoomInterpreter.ts).
 *
 *   EXAM_ROOM_INTERPRETER_SECRET=... npx tsx scripts/interpreter-links.ts https://<published-host> encinitas-1 encinitas-2
 *
 * Room names: lowercase letters, digits and hyphens, up to 40 characters.
 * Open the room link on the exam room computer; give the scribe link to the
 * scribe for that room. Anyone with a link can use that room, so treat links
 * like a key; changing the secret retires every link at once.
 */
import { EXAM_ROOM_PATH, examRoomToken } from "../src/runtime/examRoom/examRoomInterpreter";

const [base, ...rooms] = process.argv.slice(2);
if (!base || !rooms.length) {
  console.error("usage: npx tsx scripts/interpreter-links.ts https://<host> <room> [<room> ...]");
  process.exit(2);
}
const host = base.replace(/\/+$/, "");
for (const room of rooms) {
  const r = examRoomToken(process.env, "room", room);
  const s = examRoomToken(process.env, "scribe", room);
  if (!r || !s) {
    console.error(`${room}: no link (set EXAM_ROOM_INTERPRETER_SECRET to 32+ characters; room names are a-z, 0-9 and -)`);
    process.exitCode = 1;
    continue;
  }
  console.log(`${room}\n  room:   ${host}${EXAM_ROOM_PATH}/room/${r}\n  scribe: ${host}${EXAM_ROOM_PATH}/scribe/${s}`);
}
