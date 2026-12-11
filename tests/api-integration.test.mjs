import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { streamTurn } from "../extension/sidepanel/js/api.js";

test("a replacement turn aborts the real HTTP stream and the next turn completes", async (t) => {
  let firstConnectionClosed;
  const firstClosed = new Promise((resolve) => {
    firstConnectionClosed = resolve;
  });

  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw || "{}");

    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });

    if (body.turnId === "first") {
      response.on("close", firstConnectionClosed);
      response.write('event: delta\ndata: {"text":"partial first answer"}\n\n');
      const timer = setInterval(() => response.write(": ping\n\n"), 25);
      response.on("close", () => clearInterval(timer));
      return;
    }

    response.write('event: meta\ndata: {"model":"integration-test"}\n\n');
    response.write('event: delta\ndata: {"text":"replacement answer"}\n\n');
    response.end('event: done\ndata: {"turnId":"second"}\n\n');
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  const backendUrl = `http://127.0.0.1:${address.port}`;

  const controller = new AbortController();
  await assert.rejects(
    streamTurn(
      { backendUrl, sessionToken: "", body: { turnId: "first" } },
      {
        signal: controller.signal,
        onDelta: () => controller.abort(),
      },
    ),
    (error) => error?.name === "AbortError",
  );
  await Promise.race([
    firstClosed,
    new Promise((_, reject) => setTimeout(() => reject(new Error("server did not observe abort")), 1000)),
  ]);

  const deltas = [];
  await streamTurn(
    { backendUrl, sessionToken: "", body: { turnId: "second" } },
    { onDelta: (text) => deltas.push(text) },
  );
  assert.deepEqual(deltas, ["replacement answer"]);
});
