import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { CommandError, execute } from "../src/main.js";

test("text stdout and stderr", async () => {
  const { result, stdout, stderr } = await execute([
    "sh",
    "-c",
    "printf 'hello stdout'; printf 'hello stderr' >&2",
  ]);
  assert.deepEqual(await result, { code: 0 });
  assert.equal(await stdout.text(), "hello stdout");
  assert.equal(await stderr.text(), "hello stderr");
});

test("binary stdout and stderr", async () => {
  const { result, stdout, stderr } = await execute([
    "sh",
    "-c",
    "printf '\\000\\200\\377'; printf '\\377\\200\\000' >&2",
  ]);
  assert.deepEqual(await result, { code: 0 });
  assert.deepEqual(await stdout.bytes(), new Uint8Array([0, 128, 255]));
  assert.deepEqual(await stderr.bytes(), new Uint8Array([255, 128, 0]));
});

test("nonzero exit code", async () => {
  const { result } = await execute(["sh", "-c", "exit 7"]);
  assert.deepEqual(await result, { code: 7 });
});

test("stdin roundtrip", async () => {
  const stdin = "hello 🌍\n";
  const { result, stdout } = await execute(["cat"], { stdin });
  assert.deepEqual(await result, { code: 0 });
  assert.equal(await stdout.text(), stdin);
});

test("arguments", async () => {
  const args = ["two words", "'\"", "$HOME", "$(printf oops)", "; exit 7", "*", "\\", "a\nb", "🌍"];
  const { result, stdout } = await execute(["printf", "%s\\0", ...args]);
  assert.deepEqual(await result, { code: 0 });
  assert.equal(await stdout.text(), `${args.join("\0")}\0`);
});

test("live streaming", async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const { result, stdout } = await execute(["sh", "-c", "printf ready; cat"], {
    stdin: (async function* () {
      await promise;
      yield "hello";
    })(),
  });
  let output = "";
  for await (const chunk of stdout.content) {
    output += new TextDecoder().decode(chunk);
    if (output === "ready") resolve();
  }
  assert.deepEqual(await result, { code: 0 });
  assert.equal(output, "readyhello");
});

test("session reuse", async () => {
  const path = `/tmp/${randomUUID()}`;
  const first = await execute(["sh", "-c", `printf hello > ${path}`]);
  assert.deepEqual(await first.result, { code: 0 });
  const second = await execute(["sh", "-c", `cat ${path}; rm ${path}`], {
    sessionId: first.sessionId,
  });
  assert.deepEqual(await second.result, { code: 0 });
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(await second.stdout.text(), "hello");
});

test("signal", async () => {
  const command = await execute([
    "sh",
    "-c",
    "trap 'exit 42' USR1; printf ready; while :; do sleep 1; done",
  ]);
  let output = "";
  for await (const chunk of command.stdout.content) {
    output += new TextDecoder().decode(chunk);
    if (output === "ready") command.signal("USR1");
  }
  assert.deepEqual(await command.result, { code: 42 });
  assert.equal(output, "ready");
});

test("detached", async () => {
  const path = `/tmp/${randomUUID()}`;
  const job = await execute(
    ["sh", "-c", `until test -e ${path}; do sleep 0.1; done; printf hello > ${path}`],
    { detached: true },
  );
  assert.deepEqual(await job.result, {});
  const before = await execute(["sh", "-c", `test ! -e ${path} && touch ${path}`], {
    sessionId: job.sessionId,
  });
  assert.deepEqual(await before.result, { code: 0 });
  const after = await execute(
    ["sh", "-c", `until test -s ${path}; do sleep 0.1; done; cat ${path}; rm ${path}`],
    { sessionId: job.sessionId },
  );
  assert.deepEqual(await after.result, { code: 0 });
  assert.equal(await after.stdout.text(), "hello");
});

test("non-existent command", async () => {
  const { result } = await execute(["foo"]);
  await assert.rejects(result, CommandError);
});
