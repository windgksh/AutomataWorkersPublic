import { once } from "node:events";
import { chmod, rm } from "node:fs/promises";
export const uuid = (value) =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
const maxFrame = 8 * 1024 * 1024;
export async function* frames(socket) {
  let buffer = Buffer.alloc(0);
  for await (const part of socket) {
    buffer = Buffer.concat([buffer, part]);
    let index;
    while ((index = buffer.indexOf(10)) >= 0) {
      if (index > maxFrame) throw Error("frame_limit");
      const packet = JSON.parse(buffer.subarray(0, index).toString("utf8"));
      buffer = buffer.subarray(index + 1);
      yield packet;
    }
    if (buffer.length > maxFrame) throw Error("frame_limit");
  }
  if (buffer.length) throw Error("short_frame");
}
export function send(stream, data) {
  const frame = JSON.stringify(data);
  if (Buffer.byteLength(frame) > maxFrame) throw Error("frame_limit");
  stream.write(frame + "\n");
}
export const localWorkerDirectory = "/run/aw-local-queue";
export async function localSocket(
  server,
  name,
  directory = process.env.RUNTIME_DIRECTORY || "/run/aw-main",
) {
  const path = directory + "/" + name + ".sock";
  await rm(path, { force: true });
  server.listen(path);
  await once(server, "listening");
  await chmod(path, 0o660);
}
