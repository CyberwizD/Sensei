import test from "node:test";
import assert from "node:assert/strict";

import {
  BackendError,
  SSEParser,
  provisionSession,
  streamTurn,
} from "../extension/sidepanel/js/api.js";

function withFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return () => {
    globalThis.fetch = original;
  };
}

test("SSEParser splits events and parses JSON payloads", () => {
  const parser = new SSEParser();
  const events = parser.push(
    'event: meta\ndata: {"model":"mock"}\n\n' +
      'event: delta\ndata: {"text":"Hello "}\n\n' +
      "event: delta\ndata: world\n\n",
  );

  assert.equal(events.length, 3);
  assert.equal(events[0].event, "meta");
  assert.deepEqual(events[0].data, { model: "mock" });
  assert.deepEqual(events[1].data, { text: "Hello " });
  assert.equal(events[2].data, "world");
});

test("SSEParser handles CRLF, comments, and multi-line data", () => {
  const parser = new SSEParser();
  const events = parser.push(
    ": keep-alive\r\nevent: note\r\ndata: line one\r\ndata: line two\r\n\r\n",
  );

  assert.equal(events.length, 1);
  assert.equal(events[0].event, "note");
  assert.equal(events[0].data, "line one\nline two");
});

test("SSEParser treats [DONE] as a done event and flushes trailing blocks", () => {
  const parser = new SSEParser();
  assert.deepEqual(parser.push("data: [DONE]\n\n"), [{ event: "done", data: {} }]);

  const pending = parser.push('event: delta\ndata: {"text":"tail"}');
  assert.equal(pending.length, 0);
  const flushed = parser.flush();
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].event, "delta");
  assert.deepEqual(flushed[0].data, { text: "tail" });
});

test("streamTurn streams meta, deltas, and done", async () => {
  const encoder = new TextEncoder();
  const frames = [
    'event: meta\ndata: {"model":"mock","mock":true}\n\n',
    'event: delta\ndata: {"text":"Hello "}\n\n',
    'event: delta\ndata: {"text":"there."}\n\n',
    'event: done\ndata: {"turnId":"t1","usage":{"outputTokens":2}}\n\n',
  ];
  let index = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (index < frames.length) {
        controller.enqueue(encoder.encode(frames[index]));
        index += 1;
      } else {
        controller.close();
      }
    },
  });

  const restore = withFetch(async (url, init) => {
    assert.equal(url, "http://backend.test/v1/turn");
    assert.equal(init.method, "POST");
    assert.equal(init.headers["Content-Type"], "application/json");
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  });

  const deltas = [];
  let meta = null;
  let done = null;

  try {
    await streamTurn(
      { backendUrl: "http://backend.test", sessionToken: "", body: { utterance: "hi" } },
      {
        onMeta: (value) => {
          meta = value;
        },
        onDelta: (value) => deltas.push(value),
        onDone: (value) => {
          done = value;
        },
      },
    );
  } finally {
    restore();
  }

  assert.equal(meta.model, "mock");
  assert.equal(deltas.join(""), "Hello there.");
  assert.equal(done.turnId, "t1");
});

test("streamTurn supports a one-shot JSON reply", async () => {
  const restore = withFetch(async () =>
    new Response(JSON.stringify({ text: "One piece." }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );

  const deltas = [];
  let done = null;
  try {
    await streamTurn(
      { backendUrl: "http://backend.test", sessionToken: "", body: {} },
      {
        onDelta: (value) => deltas.push(value),
        onDone: (value) => {
          done = value;
        },
      },
    );
  } finally {
    restore();
  }

  assert.deepEqual(deltas, ["One piece."]);
  assert.deepEqual(done, { text: "One piece." });
});

test("streamTurn surfaces HTTP errors as BackendError", async () => {
  const restore = withFetch(async () =>
    new Response(
      JSON.stringify({ error: { code: "rate_limited", message: "Slow down." } }),
      { status: 429, headers: { "content-type": "application/json" } },
    ),
  );

  try {
    await assert.rejects(
      () =>
        streamTurn(
          { backendUrl: "http://backend.test", sessionToken: "", body: {} },
          {},
        ),
      (error) =>
        error instanceof BackendError &&
        error.status === 429 &&
        error.code === "rate_limited" &&
        /slow down/i.test(error.message),
    );
  } finally {
    restore();
  }
});

test("streamTurn surfaces mid-stream error events", async () => {
  const encoder = new TextEncoder();
  const frames = [
    'event: delta\ndata: {"text":"Partial. "}\n\n',
    'event: error\ndata: {"code":"provider_error","message":"Disconnected."}\n\n',
  ];
  let index = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (index < frames.length) {
        controller.enqueue(encoder.encode(frames[index]));
        index += 1;
      } else {
        controller.close();
      }
    },
  });

  const restore = withFetch(async () =>
    new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }),
  );

  const deltas = [];
  try {
    await assert.rejects(
      () =>
        streamTurn(
          { backendUrl: "http://backend.test", sessionToken: "", body: {} },
          { onDelta: (value) => deltas.push(value) },
        ),
      (error) =>
        error instanceof BackendError &&
        error.code === "provider_error" &&
        /disconnected/i.test(error.message),
    );
  } finally {
    restore();
  }

  assert.deepEqual(deltas, ["Partial. "]);
});

test("streamTurn rejects an empty SSE response", async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.close();
    },
  });
  const restore = withFetch(async () =>
    new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }),
  );

  try {
    await assert.rejects(
      () =>
        streamTurn(
          { backendUrl: "http://backend.test", sessionToken: "", body: {} },
          {},
        ),
      (error) => error instanceof BackendError && error.code === "empty_response",
    );
  } finally {
    restore();
  }
});

test("provisionSession obtains a per-install bearer token", async () => {
  const restore = withFetch(async (url, init) => {
    assert.equal(url, "https://sensei.test/v1/session");
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), { installationId: "install-test-1234" });
    return new Response(
      JSON.stringify({
        token: "v1.payload.signature",
        installationId: "install-test-1234",
        expiresAt: "2027-01-10T00:00:00Z",
      }),
      { status: 201, headers: { "content-type": "application/json" } },
    );
  });
  try {
    const session = await provisionSession({
      backendUrl: "https://sensei.test",
      installationId: "install-test-1234",
    });
    assert.equal(session.token, "v1.payload.signature");
    assert.equal(session.installationId, "install-test-1234");
    assert.equal(session.expiresAt, "2027-01-10T00:00:00Z");
  } finally {
    restore();
  }
});
