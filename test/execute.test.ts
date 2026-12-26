import assert from "node:assert/strict";
import { env } from "node:process";
import { test } from "node:test";
import { inspect } from "node:util";
import { runInNewContext } from "node:vm";

import packageJson from "../package.json" with { type: "json" };
import {
  APIKeyError,
  CommandError,
  ConnectionCloseError,
  ConnectionOpenError,
  type InputStream,
  MessageError,
  type OutputStream,
  ProjectIDError,
  StdinError,
  execute,
} from "../src/main.js";

const apiKey = "a".repeat(64);
const projectId = "00000000-0000-4000-8000-000000000001";
const sessionId = "00000000-0000-4000-8000-000000000002";
const commandId = "00000000-0000-4000-8000-000000000003";
const executeId = "00000000-0000-4000-8000-000000000004";

const dispatchEvent = (ws: EventTarget, event: Event) => {
  setImmediate(() => {
    ws.dispatchEvent(event);
  });
};

const binaryFrame = (indicator: number, chunk: Uint8Array) => {
  const array = new Uint8Array(chunk.length + 1);
  array.set([indicator], 0);
  array.set(chunk, 1);
  return array;
};

const textFrame = (indicator: number, text: string) => {
  return binaryFrame(indicator, new TextEncoder().encode(text));
};

const dispatchBinaryFrame = (ws: EventTarget, indicator: number, chunk: Uint8Array) => {
  dispatchEvent(ws, new MessageEvent("message", { data: binaryFrame(indicator, chunk).buffer }));
};

const dispatchTextFrame = (ws: EventTarget, indicator: number, text: string) => {
  dispatchBinaryFrame(ws, indicator, new TextEncoder().encode(text));
};

const dispatchStart = (ws: EventTarget) => {
  dispatchEvent(
    ws,
    new MessageEvent("message", {
      data: JSON.stringify({
        jsonrpc: "2.0",
        method: "command/started",
        params: {
          command_id: commandId,
          session_id: sessionId,
        },
      }),
    }),
  );
};

const dispatchResult = (ws: EventTarget, result: object = { code: 0 }) => {
  dispatchEvent(
    ws,
    new MessageEvent("message", {
      data: JSON.stringify({ jsonrpc: "2.0", id: executeId, result }),
    }),
  );
};

const dispatchError = (ws: EventTarget, error: object, id = executeId) => {
  dispatchEvent(
    ws,
    new MessageEvent("message", {
      data: JSON.stringify({ jsonrpc: "2.0", id, error }),
    }),
  );
};

const dispatchClose = (ws: EventTarget, code: number, reason: string) => {
  // `CloseEvent` can be used here when Node 22 support is dropped.
  dispatchEvent(ws, Object.assign(new Event("close"), { code, reason }));
};

const executeMessage = ({ argv, detached = false }: { argv: string[]; detached?: boolean }) => {
  return {
    id: executeId,
    jsonrpc: "2.0",
    method: "command/execute",
    params: {
      argv,
      detached,
      project_id: projectId,
    },
  };
};

const closeStdinMessage = { jsonrpc: "2.0", method: "command/close-stdin" };

const mockWebSocket = (
  t: test.TestContext,
  options?: {
    connect?: () => void;
    send?: (message: { method?: string; params?: { name?: string } }) => void;
  },
) => {
  const messages: unknown[] = [];
  const ws = Object.assign(new EventTarget(), {
    OPEN: WebSocket.OPEN,
    readyState: WebSocket.OPEN as number,
    close() {
      this.readyState = WebSocket.CLOSING;
    },
    send(data: string | ArrayBufferView) {
      const message = typeof data === "string" ? JSON.parse(data) : data;
      messages.push(message);
      (
        options?.send ||
        function ({ method }) {
          if (method === "command/execute") {
            dispatchStart(ws);
          } else if (method === "command/close-stdin") {
            dispatchResult(ws);
          }
        }
      )(message);
    },
  });
  // This can be replaced with `t.mock.method(globalThis, "WebSocket", ...` when
  // Node 22 support is dropped.
  const constructor = t.mock.fn(function (_url: string, _init?: WebSocketInit) {
    (
      options?.connect ||
      function () {
        dispatchEvent(ws, new Event("open"));
      }
    )();
    return ws;
  });
  const original = globalThis.WebSocket;
  globalThis.WebSocket = constructor as unknown as typeof WebSocket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  return { constructor, messages, ws };
};

test("text stdout and stderr", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  const { messages, ws } = mockWebSocket(t, {
    send: ({ method }) => {
      if (method === "command/execute") {
        dispatchStart(ws);
      } else if (method === "command/close-stdin") {
        dispatchTextFrame(ws, 1, "hello stdout");
        dispatchTextFrame(ws, 2, "hello stderr");
        dispatchResult(ws);
      }
    },
  });
  const { result, stdout, stderr } = await execute(
    ["sh", "-c", "printf 'hello stdout'; printf 'hello stderr' >&2"],
    { apiKey, commandTimeout: 10, projectId },
  );
  assert.deepEqual(await result, { code: 0 });
  assert.equal(await stdout.text(), "hello stdout");
  assert.equal(await stderr.text(), "hello stderr");
  assert.deepEqual(messages, [
    {
      jsonrpc: "2.0",
      id: executeId,
      method: "command/execute",
      params: {
        argv: ["sh", "-c", "printf 'hello stdout'; printf 'hello stderr' >&2"],
        detached: false,
        project_id: projectId,
        timeout: 10,
      },
    },
    closeStdinMessage,
  ]);
});

test("binary stdout and stderr", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  const { messages, ws } = mockWebSocket(t, {
    send: ({ method }) => {
      if (method === "command/execute") {
        dispatchStart(ws);
      } else if (method === "command/close-stdin") {
        dispatchBinaryFrame(ws, 1, new Uint8Array([0x00, 0xff]));
        dispatchBinaryFrame(ws, 1, new Uint8Array([0x80]));
        dispatchBinaryFrame(ws, 2, new Uint8Array([0xfe, 0x00, 0xc0]));
        dispatchResult(ws);
      }
    },
  });
  const { result, stdout, stderr } = await execute(
    ["sh", "-c", "printf '\\000\\377\\200'; printf '\\376\\000\\300' >&2"],
    { apiKey, projectId },
  );
  assert.deepEqual(await result, { code: 0 });
  assert.deepEqual(await stdout.bytes(), new Uint8Array([0x00, 0xff, 0x80]));
  assert.deepEqual(await stderr.bytes(), new Uint8Array([0xfe, 0x00, 0xc0]));
  assert.deepEqual(messages, [
    {
      jsonrpc: "2.0",
      id: executeId,
      method: "command/execute",
      params: {
        argv: ["sh", "-c", "printf '\\000\\377\\200'; printf '\\376\\000\\300' >&2"],
        detached: false,
        project_id: projectId,
      },
    },
    closeStdinMessage,
  ]);
});

test("string stdin", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  const { messages } = mockWebSocket(t);
  const { result } = await execute(["cat"], { apiKey, projectId, stdin: "foo bar" });
  assert.deepEqual(await result, { code: 0 });
  assert.deepEqual(messages, [
    executeMessage({ argv: ["cat"] }),
    textFrame(0, "foo bar"),
    closeStdinMessage,
  ]);
});

test("typed array view stdin", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  const buffer = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]).buffer;
  const { messages } = mockWebSocket(t);
  const { result } = await execute(["cat"], {
    apiKey,
    projectId,
    stdin: new Uint16Array(buffer, 2, 2),
  });
  assert.deepEqual(await result, { code: 0 });
  assert.deepEqual(messages, [
    executeMessage({ argv: ["cat"] }),
    binaryFrame(0, new Uint8Array([0x02, 0x03, 0x04, 0x05])),
    closeStdinMessage,
  ]);
});

test("ArrayBuffer stdin", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  const { messages } = mockWebSocket(t);
  const { result } = await execute(["cat"], {
    apiKey,
    projectId,
    stdin: [
      new Uint8Array([0x00, 0xff]).buffer,
      runInNewContext("new Uint8Array([0x01, 0x02]).buffer"),
    ],
  });
  assert.deepEqual(await result, { code: 0 });
  assert.deepEqual(messages, [
    executeMessage({ argv: ["cat"] }),
    binaryFrame(0, new Uint8Array([0x00, 0xff])),
    binaryFrame(0, new Uint8Array([0x01, 0x02])),
    closeStdinMessage,
  ]);
});

test("nested iterable stdin", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  const { messages } = mockWebSocket(t);
  const { result } = await execute(["cat"], {
    apiKey,
    projectId,
    stdin: ["foo", ["bar", new Set([new Uint8Array([0x00, 0xff])])], []],
  });
  assert.deepEqual(await result, { code: 0 });
  assert.deepEqual(messages, [
    executeMessage({ argv: ["cat"] }),
    textFrame(0, "foo"),
    textFrame(0, "bar"),
    binaryFrame(0, new Uint8Array([0x00, 0xff])),
    closeStdinMessage,
  ]);
});

test("async iterable stdin", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  const { messages } = mockWebSocket(t);
  const { result } = await execute(["cat"], {
    apiKey,
    projectId,
    stdin: (async function* () {
      yield "foo";
      await new Promise(setImmediate);
      yield new Uint8Array([0x00, 0xff]);
      yield ["bar", "baz"];
      yield (async function* () {
        await new Promise(setImmediate);
        yield "qux";
      })();
    })(),
  });
  assert.deepEqual(await result, { code: 0 });
  assert.deepEqual(messages, [
    executeMessage({ argv: ["cat"] }),
    textFrame(0, "foo"),
    binaryFrame(0, new Uint8Array([0x00, 0xff])),
    textFrame(0, "bar"),
    textFrame(0, "baz"),
    textFrame(0, "qux"),
    closeStdinMessage,
  ]);
});

test("stdin error", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  const { messages } = mockWebSocket(t);
  const error = new Error("stdin error");
  const { result, stdout } = await execute(["cat"], {
    apiKey,
    projectId,
    stdin: (async function* () {
      yield "foo";
      throw error;
    })(),
  });
  await assert.rejects(result, (e) => e instanceof StdinError && e.cause === error);
  await assert.rejects(stdout.text(), StdinError);
  assert.deepEqual(messages, [executeMessage({ argv: ["cat"] }), textFrame(0, "foo")]);
});

for (const [name, stdin] of [
  ["Blob", new Blob(["foo"])],
  ["null", [null]],
  ["number", 5],
  ["object", Object.create(null)],
] as const) {
  test(`unsupported stdin object: ${name}`, async (t) => {
    t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
    const { messages } = mockWebSocket(t);
    const { result } = await execute(["cat"], {
      apiKey,
      projectId,
      stdin: stdin as unknown as InputStream,
    });
    await assert.rejects(
      result,
      (e) =>
        e instanceof StdinError &&
        e.cause instanceof TypeError &&
        e.cause.message === `Invalid stdin value: ${name}`,
    );
    assert.deepEqual(messages, [executeMessage({ argv: ["cat"] })]);
  });
}

test("empty stdin chunks", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  const { messages } = mockWebSocket(t);
  const { result } = await execute(["cat"], {
    apiKey,
    projectId,
    stdin: ["foo", "", new Uint8Array(0), new ArrayBuffer(0), "bar"],
  });
  assert.deepEqual(await result, { code: 0 });
  assert.deepEqual(messages, [
    executeMessage({ argv: ["cat"] }),
    textFrame(0, "foo"),
    textFrame(0, "bar"),
    closeStdinMessage,
  ]);
});

test("stdin after the result", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  const { messages, ws } = mockWebSocket(t, {
    send: ({ method }) => {
      if (method === "command/execute") {
        dispatchStart(ws);
      } else if (method === undefined) {
        dispatchResult(ws);
      }
    },
  });
  const { promise: returned, resolve } = Promise.withResolvers<void>();
  const { result } = await execute(["head", "-c", "3"], {
    apiKey,
    projectId,
    stdin: (async function* () {
      try {
        while (true) {
          yield "foo";
          await new Promise(setImmediate);
        }
      } finally {
        resolve();
      }
    })(),
  });
  assert.deepEqual(await result, { code: 0 });
  await returned;
  assert.deepEqual(messages, [executeMessage({ argv: ["head", "-c", "3"] }), textFrame(0, "foo")]);
});

test("stdin after the connection closes", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  const { messages, ws } = mockWebSocket(t, {
    send: ({ method }) => {
      if (method === "command/execute") {
        dispatchStart(ws);
      } else if (method === undefined) {
        dispatchClose(ws, 1009, "Content limit exceeded from client");
      }
    },
  });
  const { promise: returned, resolve } = Promise.withResolvers<void>();
  const { result } = await execute(["cat"], {
    apiKey,
    projectId,
    stdin: (async function* () {
      try {
        while (true) {
          yield "foo";
          await new Promise(setImmediate);
        }
      } finally {
        resolve();
      }
    })(),
  });
  await assert.rejects(
    result,
    new ConnectionCloseError(1009, "Content limit exceeded from client"),
  );
  await returned;
  assert.deepEqual(messages, [executeMessage({ argv: ["cat"] }), textFrame(0, "foo")]);
});

test("signal", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  const { messages, ws } = mockWebSocket(t, {
    send: ({ method, params }) => {
      if (method === "command/execute") {
        dispatchStart(ws);
      } else if (method === "command/signal" && params?.name === "TERM") {
        dispatchResult(ws, { code: 143 });
      }
    },
  });
  const command = await execute(["sleep", "infinity"], { apiKey, projectId });
  command.signal("USR1");
  command.signal();
  assert.deepEqual(await command.result, { code: 143 });
  command.signal("KILL");
  assert.deepEqual(messages, [
    executeMessage({ argv: ["sleep", "infinity"] }),
    closeStdinMessage,
    { jsonrpc: "2.0", method: "command/signal", params: { name: "USR1" } },
    { jsonrpc: "2.0", method: "command/signal", params: { name: "TERM" } },
  ]);
});

test("detached", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  const { messages, ws } = mockWebSocket(t, {
    send: ({ method }) => {
      if (method === "command/execute") {
        dispatchStart(ws);
      } else if (method === "command/close-stdin") {
        dispatchResult(ws, {});
      }
    },
  });
  const command = await execute(["sleep", "infinity"], { apiKey, detached: true, projectId });
  assert.deepEqual(command, { id: commandId, result: command.result, sessionId });
  assert.deepEqual(await command.result, {});
  assert.deepEqual(messages, [
    executeMessage({ argv: ["sleep", "infinity"], detached: true }),
    closeStdinMessage,
  ]);
});

test("headers and protocol", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  const { constructor } = mockWebSocket(t);
  const { result } = await execute(["test"], { apiKey, projectId });
  assert.deepEqual(await result, { code: 0 });
  assert.equal(constructor.mock.callCount(), 1);
  assert.deepEqual(constructor.mock.calls[0]!.arguments[1], {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "User-Agent": `supermatic-sdk-javascript/${packageJson.version}`,
    },
    protocols: ["supermatic-1"],
  });
});

test("missing apiKey", async (t) => {
  const { constructor, messages } = mockWebSocket(t);
  await assert.rejects(execute(["test"], { projectId }), APIKeyError);
  assert.equal(constructor.mock.callCount(), 0);
  assert.deepEqual(messages, []);
});

for (const invalidApiKey of [
  "a".repeat(63),
  "a".repeat(65),
  "A".repeat(64),
  "g".repeat(64),
  `${"a".repeat(63)}&`,
  ` ${"a".repeat(64)}`,
  `${"a".repeat(64)}\n`,
]) {
  test(`invalid apiKey: ${inspect(invalidApiKey)}`, async (t) => {
    const { constructor } = mockWebSocket(t);
    await assert.rejects(execute(["test"], { apiKey: invalidApiKey, projectId }), APIKeyError);
    assert.equal(constructor.mock.callCount(), 0);
  });
}

test("invalid apiKey environment variable", async (t) => {
  env.SUPERMATIC_API_KEY = "A".repeat(64);
  t.after(() => {
    delete env.SUPERMATIC_API_KEY;
  });
  const { constructor } = mockWebSocket(t);
  await assert.rejects(execute(["test"], { projectId }), APIKeyError);
  assert.equal(constructor.mock.callCount(), 0);
});

test("missing projectId", async (t) => {
  const { constructor, messages } = mockWebSocket(t);
  await assert.rejects(execute(["test"], { apiKey }), ProjectIDError);
  assert.equal(constructor.mock.callCount(), 0);
  assert.deepEqual(messages, []);
});

test("default baseUrl", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  const { constructor } = mockWebSocket(t);
  const { result } = await execute(["test"], { apiKey, projectId });
  assert.deepEqual(await result, { code: 0 });
  assert.equal(
    constructor.mock.calls[0]!.arguments[0],
    "wss://api.supermatic.io/session/connect/1",
  );
});

test("baseUrl option", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  env.SUPERMATIC_WEBSOCKET_BASE_URL = "wss://env.example.com";
  t.after(() => {
    delete env.SUPERMATIC_WEBSOCKET_BASE_URL;
  });
  const { constructor } = mockWebSocket(t);
  const { result } = await execute(["test"], {
    apiKey,
    baseUrl: "ws://localhost:8080",
    projectId,
  });
  assert.deepEqual(await result, { code: 0 });
  assert.equal(constructor.mock.calls[0]!.arguments[0], "ws://localhost:8080/session/connect/1");
});

test("apiKey environment variable fallback", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  env.SUPERMATIC_API_KEY = apiKey;
  t.after(() => {
    delete env.SUPERMATIC_API_KEY;
  });
  mockWebSocket(t);
  const { result } = await execute(["test"], { projectId });
  assert.deepEqual(await result, { code: 0 });
});

test("baseUrl environment variable fallback", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  env.SUPERMATIC_WEBSOCKET_BASE_URL = "wss://env.example.com";
  t.after(() => {
    delete env.SUPERMATIC_WEBSOCKET_BASE_URL;
  });
  const { constructor } = mockWebSocket(t);
  const { result } = await execute(["test"], { apiKey, projectId });
  assert.deepEqual(await result, { code: 0 });
  assert.equal(constructor.mock.calls[0]!.arguments[0], "wss://env.example.com/session/connect/1");
});

test("projectId environment variable fallback", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  env.SUPERMATIC_PROJECT_ID = projectId;
  t.after(() => {
    delete env.SUPERMATIC_PROJECT_ID;
  });
  mockWebSocket(t);
  const { result } = await execute(["test"], { apiKey });
  assert.deepEqual(await result, { code: 0 });
});

test("open timeout", async (t) => {
  const { messages } = mockWebSocket(t, {
    connect: () => {},
  });
  await assert.rejects(
    execute(["test"], { apiKey, openTimeout: 0.1, projectId }),
    ConnectionOpenError,
  );
  assert.deepEqual(messages, []);
});

test("stdout cancelation on open connection", async (t) => {
  const { ws } = mockWebSocket(t, {
    send: ({ method }) => {
      if (method === "command/execute") {
        dispatchStart(ws);
      }
    },
  });
  const command = await execute(["test"], { apiKey, projectId });
  await command.stdout.content.cancel();
  dispatchTextFrame(ws, 1, "foo");
  dispatchClose(ws, 1006, "");
  await assert.rejects(command.result, ConnectionCloseError);
});

test("output before a failure", async (t) => {
  const { ws } = mockWebSocket(t, {
    send: ({ method }) => {
      if (method === "command/execute") {
        dispatchStart(ws);
      } else if (method === "command/close-stdin") {
        dispatchTextFrame(ws, 1, "foo");
        dispatchTextFrame(ws, 1, "bar");
        dispatchClose(ws, 3008, "Command timeout");
      }
    },
  });
  const { result, stdout, stderr } = await execute(["test"], { apiKey, projectId });
  await assert.rejects(result, new ConnectionCloseError(3008, "Command timeout"));
  const chunks: string[] = [];
  await assert.rejects(async () => {
    for await (const chunk of stdout.content) {
      chunks.push(new TextDecoder().decode(chunk));
    }
  }, ConnectionCloseError);
  assert.deepEqual(chunks, ["foo", "bar"]);
  await assert.rejects(stderr.text(), ConnectionCloseError);
});

test("failure without awaiting result", async (t) => {
  const { ws } = mockWebSocket(t, {
    send: ({ method }) => {
      if (method === "command/execute") {
        dispatchStart(ws);
      } else if (method === "command/close-stdin") {
        dispatchClose(ws, 3008, "Command timeout");
      }
    },
  });
  const { stdout } = await execute(["test"], { apiKey, projectId });
  await assert.rejects(stdout.text(), ConnectionCloseError);
});

test("server error", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  const { ws } = mockWebSocket(t, {
    send: ({ method }) => {
      if (method === "command/execute") {
        dispatchStart(ws);
        dispatchError(ws, { code: -32000, message: "Could not execute: test" });
      }
    },
  });
  const { result, stdout, stderr } = await execute(["test"], { apiKey, projectId });
  await assert.rejects(result, new CommandError("Could not execute: test"));
  await assert.rejects(stdout.text(), CommandError);
  await assert.rejects(stderr.text(), CommandError);
});

test("invalid server message", async (t) => {
  const { ws } = mockWebSocket(t, {
    send: ({ method }) => {
      if (method === "command/execute") {
        dispatchEvent(
          ws,
          new MessageEvent("message", {
            data: JSON.stringify({ jsonrpc: "2.0", method: "unknown" }),
          }),
        );
      }
    },
  });
  await assert.rejects(execute(["test"], { apiKey, projectId }), MessageError);
});

test("unparsable server message", async (t) => {
  const { ws } = mockWebSocket(t, {
    send: ({ method }) => {
      if (method === "command/execute") {
        dispatchEvent(ws, new MessageEvent("message", { data: "{" }));
      }
    },
  });
  await assert.rejects(execute(["test"], { apiKey, projectId }), MessageError);
});

test("empty server frame", async (t) => {
  const { ws } = mockWebSocket(t, {
    send: ({ method }) => {
      if (method === "command/execute") {
        dispatchStart(ws);
        dispatchEvent(ws, new MessageEvent("message", { data: new ArrayBuffer(0) }));
      }
    },
  });
  const { result } = await execute(["test"], { apiKey, projectId });
  await assert.rejects(result, MessageError);
});

test("server messages after the result", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  const { ws } = mockWebSocket(t, {
    send: ({ method }) => {
      if (method === "command/execute") {
        dispatchStart(ws);
      } else if (method === "command/close-stdin") {
        dispatchTextFrame(ws, 1, "foo");
        dispatchResult(ws);
        dispatchTextFrame(ws, 1, "bar");
      }
    },
  });
  const { result, stdout } = await execute(["test"], { apiKey, projectId });
  assert.deepEqual(await result, { code: 0 });
  assert.equal(await stdout.text(), "foo");
  await new Promise(setImmediate);
});

for (const [description, consume] of [
  ["bytes()", (stdout) => stdout.bytes()],
  ["json()", (stdout) => stdout.json()],
  ["text()", (stdout) => stdout.text()],
  ["reading content", (stdout) => Array.fromAsync(stdout.content)],
  ["canceling content", (stdout) => stdout.content.cancel()],
  ["locking content", (stdout) => stdout.content.getReader()],
] as [string, (stdout: OutputStream) => unknown][]) {
  test(`stdout reuse after ${description}`, async (t) => {
    t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
    const { ws } = mockWebSocket(t, {
      send: ({ method }) => {
        if (method === "command/execute") {
          dispatchStart(ws);
        } else if (method === "command/close-stdin") {
          dispatchTextFrame(ws, 1, '"foo"');
          dispatchResult(ws);
        }
      },
    });
    const { result, stdout } = await execute(["test"], { apiKey, projectId });
    assert.deepEqual(await result, { code: 0 });
    await consume(stdout);
    await assert.rejects(stdout.bytes(), new TypeError("Output stream has already been read"));
    await assert.rejects(stdout.json(), new TypeError("Output stream has already been read"));
    await assert.rejects(stdout.text(), new TypeError("Output stream has already been read"));
  });
}

test("concurrent stdout reads", async (t) => {
  t.mock.method(globalThis.crypto, "randomUUID", () => executeId);
  const { ws } = mockWebSocket(t, {
    send: ({ method }) => {
      if (method === "command/execute") {
        dispatchStart(ws);
      } else if (method === "command/close-stdin") {
        dispatchTextFrame(ws, 1, "foo");
        dispatchResult(ws);
      }
    },
  });
  const { result, stdout } = await execute(["test"], { apiKey, projectId });
  assert.deepEqual(await result, { code: 0 });
  const first = stdout.text();
  await assert.rejects(stdout.text(), new TypeError("Output stream has already been read"));
  assert.equal(await first, "foo");
});

for (const [commandTimeout, error] of [
  [0, new RangeError("commandTimeout must be an integer from 1 to 900")],
  [901, new RangeError("commandTimeout must be an integer from 1 to 900")],
  [1.5, new RangeError("commandTimeout must be an integer from 1 to 900")],
  [NaN, new RangeError("commandTimeout must be an integer from 1 to 900")],
  [Infinity, new RangeError("commandTimeout must be an integer from 1 to 900")],
] as const) {
  test(`invalid commandTimeout: ${inspect(commandTimeout)}`, async (t) => {
    const { constructor } = mockWebSocket(t);
    await assert.rejects(execute(["test"], { apiKey, commandTimeout, projectId }), error);
    assert.equal(constructor.mock.callCount(), 0);
  });
}

test("unserializable execute params", async (t) => {
  const { constructor } = mockWebSocket(t);
  await assert.rejects(
    execute(["test"], { apiKey, projectId, sessionId: 1n as unknown as string }),
    TypeError,
  );
  assert.equal(constructor.mock.callCount(), 0);
});
