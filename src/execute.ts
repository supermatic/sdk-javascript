import process, { env } from "node:process";
import { z } from "zod";

import packageJson from "../package.json" with { type: "json" };

const userAgent = `supermatic-sdk-javascript/${packageJson.version}`;

export type SignalName = "HUP" | "INT" | "KILL" | "TERM" | "USR1" | "USR2";

export type InputStream =
  | string
  | ArrayBuffer
  | ArrayBufferView
  | AsyncIterable<InputStream>
  | Iterable<InputStream>;

export class APIKeyError extends Error {
  constructor() {
    super();
    this.name = "APIKeyError";
  }
}

export class CommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandError";
  }
}

export class ConnectionCloseError extends Error {
  constructor(
    public readonly code: number,
    public readonly reason: string,
  ) {
    super();
    this.name = "ConnectionCloseError";
  }
}

export class ConnectionOpenError extends Error {
  constructor() {
    super();
    this.name = "ConnectionOpenError";
  }
}

export class MessageError extends Error {
  constructor() {
    super();
    this.name = "MessageError";
  }
}

export class ProjectIDError extends Error {
  constructor() {
    super();
    this.name = "ProjectIDError";
  }
}

export class StdinError extends Error {
  constructor(cause: unknown) {
    super(undefined, { cause });
    this.name = "StdinError";
  }
}

export class OutputStream {
  readonly content: ReadableStream<Uint8Array>;
  #used = false;

  constructor(source: ReadableStream<Uint8Array>) {
    const reader = source.getReader();
    this.content = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          this.#used = true;
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
          } else {
            controller.enqueue(value);
          }
        },
        cancel: (reason) => {
          this.#used = true;
          return reader.cancel(reason);
        },
      },
      { highWaterMark: 0 },
    );
  }

  async bytes() {
    if (this.#used || this.content.locked) {
      throw new TypeError("Output stream has already been read");
    }
    const chunks = await Array.fromAsync(this.content);
    const array = new Uint8Array(chunks.reduce((l, c) => l + c.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      array.set(chunk, offset);
      offset += chunk.length;
    }
    return array;
  }

  async json() {
    return JSON.parse(await this.text());
  }

  async text() {
    return new TextDecoder().decode(await this.bytes());
  }
}

export type Command<Detached extends boolean = false> = Detached extends true
  ? {
      id: string;
      result: Promise<{ code?: undefined }>;
      sessionId: string;
    }
  : {
      id: string;
      result: Promise<{ code: number }>;
      sessionId: string;
      signal: (name?: SignalName) => void;
      stderr: OutputStream;
      stdout: OutputStream;
    };

async function* readInputStream(stream: InputStream): AsyncGenerator<Uint8Array> {
  if (typeof stream === "string") {
    yield new TextEncoder().encode(stream);
  } else if (ArrayBuffer.isView(stream)) {
    yield new Uint8Array(stream.buffer, stream.byteOffset, stream.byteLength);
  } else if (Object.prototype.toString.call(stream) === "[object ArrayBuffer]") {
    yield new Uint8Array(stream as ArrayBuffer);
  } else if (typeof stream !== "object" || stream === null) {
    throw new TypeError(`Invalid stdin value: ${stream === null ? "null" : typeof stream}`);
  } else if (Symbol.asyncIterator in stream) {
    for await (const chunk of stream) {
      yield* readInputStream(chunk);
    }
  } else if (Symbol.iterator in stream) {
    for (const chunk of stream) {
      yield* readInputStream(chunk);
    }
  } else {
    throw new TypeError(`Invalid stdin value: ${(stream as object).constructor?.name || "object"}`);
  }
}

const pipeInputStream = async (stream: InputStream, ws: WebSocket) => {
  for await (const chunk of readInputStream(stream)) {
    if (ws.readyState !== ws.OPEN) {
      break;
    }
    if (chunk.length > 0) {
      const array = new Uint8Array(chunk.length + 1);
      array.set(chunk, 1);
      ws.send(array);
    }
  }
};

export const execute = async <Detached extends boolean = false>(
  argv: string[],
  {
    apiKey,
    baseUrl,
    commandTimeout,
    detached,
    openTimeout = 5,
    projectId,
    sessionId,
    stdin,
  }: {
    apiKey?: string | undefined;
    baseUrl?: string | undefined;
    commandTimeout?: number | undefined;
    detached?: Detached | undefined;
    openTimeout?: number | undefined;
    projectId?: string | undefined;
    sessionId?: string | undefined;
    stdin?: InputStream | undefined;
  } = {},
): Promise<Command<Detached>> => {
  apiKey = apiKey || env.SUPERMATIC_API_KEY;
  if (!apiKey || !/^[a-f0-9]{64}$/.test(apiKey)) {
    throw new APIKeyError();
  }
  projectId = projectId || env.SUPERMATIC_PROJECT_ID;
  if (!projectId) {
    throw new ProjectIDError();
  }
  if (commandTimeout !== undefined) {
    if (!Number.isInteger(commandTimeout) || commandTimeout < 1 || commandTimeout > 900) {
      throw new RangeError(`commandTimeout must be an integer from 1 to 900`);
    }
  }
  baseUrl = baseUrl || env.SUPERMATIC_WEBSOCKET_BASE_URL || "wss://api.supermatic.io";
  let startParamsResolve: (value: { command_id: string; session_id: string }) => void,
    startParamsReject: (error: Error) => void;
  const startParamsPromise = new Promise<{ command_id: string; session_id: string }>(
    (resolve, reject) => {
      startParamsResolve = resolve;
      startParamsReject = reject;
    },
  );
  let resultResolve: (value: { code?: number }) => void, resultReject: (error: Error) => void;
  const resultPromise = new Promise<Parameters<typeof resultResolve>[0]>((resolve, reject) => {
    resultResolve = resolve;
    resultReject = reject;
  });
  resultPromise.catch(() => {});
  let outputError: Error | undefined;
  let stdoutController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      stdoutController = controller;
    },
    pull(controller) {
      if (outputError) {
        controller.error(outputError);
      }
    },
    cancel() {
      stdoutController = undefined;
    },
  });
  let stderrController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stderr = new ReadableStream<Uint8Array>({
    start(controller) {
      stderrController = controller;
    },
    pull(controller) {
      if (outputError) {
        controller.error(outputError);
      }
    },
    cancel() {
      stderrController = undefined;
    },
  });
  const requestId = crypto.randomUUID();
  // Serialize before connecting, so that unserializable data throws here
  // instead of inside the `open` listener.
  const executeMessage = JSON.stringify({
    jsonrpc: "2.0",
    id: requestId,
    method: "command/execute",
    params: {
      argv,
      detached: !!detached,
      project_id: projectId,
      session_id: sessionId,
      timeout: commandTimeout,
    },
  });
  const startedSchema = z.object({
    jsonrpc: z.literal("2.0"),
    method: z.literal("command/started"),
    params: z.object({
      command_id: z.string(),
      session_id: z.string(),
    }),
  });
  const resultSchema = z.object({
    jsonrpc: z.literal("2.0"),
    id: z.literal(requestId),
    result: detached
      ? z.object({})
      : z.object({
          code: z.number(),
        }),
  });
  const errorSchema = z.object({
    jsonrpc: z.literal("2.0"),
    id: z.literal(requestId),
    error: z.object({
      message: z.string(),
    }),
  });
  let opened = false;
  let started = false;
  let done = false;
  const ws = new WebSocket(`${baseUrl}/session/connect/1`, {
    headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": userAgent },
    protocols: ["supermatic-1"],
  });
  ws.binaryType = "arraybuffer";
  const openTimeoutHandler = setTimeout(() => {
    finalize(new ConnectionOpenError());
  }, openTimeout * 1000);
  const finalize = (
    result: Parameters<typeof resultResolve>[0] | Parameters<typeof resultReject>[0],
  ) => {
    if (!done) {
      done = true;
      if (result instanceof Error) {
        if (started) {
          resultReject(result);
        } else {
          startParamsReject(result);
        }
        outputError = result;
        for (const controller of [stdoutController, stderrController]) {
          if (controller && controller.desiredSize! > 0) {
            controller.error(result);
          }
        }
      } else {
        resultResolve(result);
        stderrController?.close();
        stdoutController?.close();
      }
      ws.close();
      if ("terminate" in ws && typeof ws.terminate === "function") {
        ws.terminate();
      } else {
        process.unref?.(ws);
      }
      clearTimeout(openTimeoutHandler);
    }
  };
  ws.addEventListener("close", (event) => {
    finalize(new ConnectionCloseError(event.code, event.reason));
  });
  ws.addEventListener("error", () => {
    if (!opened) {
      finalize(new ConnectionOpenError());
    }
  });
  ws.addEventListener("open", () => {
    opened = true;
    clearTimeout(openTimeoutHandler);
    ws.send(executeMessage);
  });
  ws.addEventListener("message", async (event) => {
    if (done) {
      return;
    }
    if (event.data instanceof ArrayBuffer) {
      if (event.data.byteLength === 0) {
        finalize(new MessageError());
        return;
      }
      const indicator = new Uint8Array(event.data, 0, 1)[0];
      const array = new Uint8Array(event.data, 1);
      if (indicator === 1) {
        stdoutController?.enqueue(array);
      } else if (indicator === 2) {
        stderrController?.enqueue(array);
      }
    } else {
      let data: unknown;
      try {
        data = JSON.parse(event.data);
      } catch {
        finalize(new MessageError());
        return;
      }
      const error = errorSchema.safeParse(data);
      if (error.success) {
        finalize(new CommandError(error.data.error.message));
        return;
      }
      const result = (started ? resultSchema : startedSchema).safeParse(data);
      if (!result.success) {
        finalize(new MessageError());
        return;
      }
      const message = result.data;
      if ("params" in message) {
        started = true;
        startParamsResolve(message.params);
        if (stdin) {
          try {
            await pipeInputStream(stdin, ws);
          } catch (error) {
            finalize(new StdinError(error));
            return;
          }
        }
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ jsonrpc: "2.0", method: "command/close-stdin" }));
        }
      } else {
        finalize(message.result);
      }
    }
  });
  const params = await startParamsPromise;
  const command = {
    id: params.command_id,
    result: resultPromise,
    sessionId: params.session_id,
  };
  if (detached) {
    return command as Command<Detached>;
  }
  return {
    ...command,
    signal: (name: SignalName = "TERM") => {
      if (opened && !done) {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "command/signal",
            params: {
              name,
            },
          }),
        );
      }
    },
    stderr: new OutputStream(stderr),
    stdout: new OutputStream(stdout),
  } as Command<Detached>;
};
