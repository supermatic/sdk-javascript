# Supermatic JavaScript SDK

Supermatic lets you shell out to remote machines. Whether you need to run untrusted code, scale parts of your app independently, or use tools outside your app's runtime, Supermatic handles the infrastructure so you don't have to.

Use this SDK to integrate with Supermatic in your TypeScript or JavaScript app.

## Getting started

> [!NOTE]
> Before setting up the SDK, you need a Supermatic account, a project and an API key. Use the CLI to get started with Supermatic and head back here once you're all set.

Install the SDK:

```sh
npm install supermatic
```

The SDK only exports a single function: `execute`. It takes an array where the first item is the command and the rest are the arguments (for example `["echo", "hello world"]`). For authentication, you can either provide the options `apiKey` and `projectId`, or you can also set up these globally using the environment variables `SUPERMATIC_API_KEY` and `SUPERMATIC_PROJECT_ID`.

Here's a minimal example of using the SDK:

```typescript
import { execute } from "supermatic";

const { stdout } = await execute(["echo", "hello world"]);

console.log(await stdout.text());
```

## Usage

### The `execute` function

`execute` takes a command and an optional input stream, runs the command on a remote machine, and returns the exit code and the stdout and stderr streams.

```typescript
function execute(
  argv: string[],
  options?: {
    // API key. Defaults to SUPERMATIC_API_KEY.
    apiKey?: string | undefined;

    // WebSocket base URL of the Supermatic API. Defaults to SUPERMATIC_WEBSOCKET_BASE_URL, or
    // "wss://api.supermatic.io" if that isn't set.
    baseUrl?: string | undefined;

    // Maximum command runtime in seconds (an integer from 1 to 900). Defaults to 30.
    commandTimeout?: number | undefined;

    // Run in the background without output streams or an exit code. Defaults to false.
    detached?: boolean | undefined;

    // Maximum time to open the connection, in seconds. Defaults to 5.
    openTimeout?: number | undefined;

    // Project to run the command in. Defaults to SUPERMATIC_PROJECT_ID.
    projectId?: string | undefined;

    // Existing session to run the command in. Omit to let Supermatic choose a session.
    sessionId?: string | undefined;

    // Input: a string, an ArrayBuffer or view, or a sync/async iterable of these.
    stdin?: InputStream | undefined;
  },
): Promise<Command>;
```

`argv` contains the command followed by its arguments, for example `["echo", "hello world"]`. To use shell features such as pipes or redirection, run a shell explicitly: `["sh", "-c", "ls /tmp | wc -l"]`.

### Reading output

As your command is running, you can read the output streams `stdout` and `stderr`, and when it has finished you can read the exit code.

An `OutputStream` object is similar to a [`Response`](https://developer.mozilla.org/en-US/docs/Web/API/Response) object. It supports `bytes()`, `json()` and `text()`, and `content` is a `ReadableStream<Uint8Array>`.

Here's an example of fetching London's weather:

```typescript
import { execute } from "supermatic";

const { stdout, stderr, result } = await execute([
  "curl",
  "--fail",
  "https://wttr.in/London?format=3",
]);

const [weather, diagnostics, { code }] = await Promise.all([stdout.text(), stderr.text(), result]);

console.log(weather);
if (diagnostics) console.error(diagnostics);
console.log("Exit code:", code);
```

### Writing input

You can pipe stdin to a command using the `stdin` option. The input can for example be a string or an `ArrayBuffer` (see the `InputStream` type).

Here's an example of using a file as input:

```typescript
import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { execute } from "supermatic";

const { result } = await execute(["tar", "-xzf", "-", "-C", "/tmp"], {
  stdin: createReadStream("./logs.tar.gz"),
});

const { code } = await result;

assert.equal(code, 0);
```

### Reusing a session

Every command is executed in a "session", which is an isolated machine in your project. Sessions in your project can be shared if you've set `command_concurrency` in your project configuration to higher than `1` (the default is `10`) or if you explicitly provide a `sessionId` when executing a command.

Here's an example of explicitly reusing a session:

```typescript
import { execute } from "supermatic";

const { result, sessionId } = await execute(["sh", "-c", "echo 'hello world' > /tmp/hello.txt"]);

await result;

const { stdout } = await execute(["cat", "/tmp/hello.txt"], { sessionId });

console.log(await stdout.text());
```

Remember that the `session_timeout` in your project configuration also needs to be set to more than `0` to be able to reuse a session (the default is `10` seconds).

### Sending signals

Use `signal()` to send a signal to a running command.

Here's an example of following a log file for 30 seconds and then stopping `tail` with `"TERM"`:

```typescript
import { execute } from "supermatic";

const command = await execute(["tail", "-f", "/tmp/build.log"]);
setTimeout(() => command.signal("TERM"), 30_000);

for await (const chunk of command.stdout.content) {
  process.stdout.write(chunk);
}
```

### Using detached mode

Set `detached: true` to return immediately and let the command keep running in the background. Detached commands have no `stdout`, `stderr`, `signal()` or exit code.

Here's an example of starting a web server in the background and then requesting a page from it in the same session:

```typescript
import { execute } from "supermatic";

const server = await execute(["python3", "-m", "http.server", "8000"], { detached: true });

const { stdout } = await execute(
  ["curl", "--silent", "--retry", "5", "--retry-connrefused", "http://localhost:8000"],
  { sessionId: server.sessionId },
);

console.log(await stdout.text());
```

Detached commands don't keep a session alive. Set your project's `session_timeout` long enough for the commands you run against it, or keep the session alive with further commands.
