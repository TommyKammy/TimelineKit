import assert from "node:assert/strict";
import { createSearchHttpTransport } from "../dist/search.js";
const scope = { tenantId: "t", subject: { type: "ticket", id: "1" } };
let request;
const client = createSearchHttpTransport({
  scope,
  accessVersion: "a",
  csrfToken: "csrf",
  baseUrl: "https://example.test",
  fetchImpl: async (url, init) => {
    request = { url: String(url), init };
    return new Response(
      JSON.stringify({
        schemaVersion: 2,
        status: "ok",
        scope,
        accessVersion: "a",
        results: [],
        nextCursor: null,
      }),
      { headers: { "content-type": "application/json" } },
    );
  },
});
assert.equal((await client.search("private search", null)).status, "ok");
assert.equal(new URL(request.url).search, "");
assert.equal(request.init.method, "POST");
assert.equal(JSON.parse(request.init.body).query, "private search");
assert.equal(request.init.headers["x-timeline-csrf"], "csrf");
for (const [status, code] of [
  [504, "TIMEOUT"],
  [429, "RATE_LIMITED"],
  [401, "UNAUTHENTICATED"],
  [403, "FORBIDDEN"],
]) {
  const c = createSearchHttpTransport({
    scope,
    accessVersion: "a",
    csrfToken: "csrf",
    baseUrl: "https://example.test",
    fetchImpl: async () => new Response("", { status }),
  });
  await assert.rejects(c.search("valid", null), (e) => e.code === code);
}
let resolve;
const delayed = createSearchHttpTransport({
  scope,
  accessVersion: "a",
  csrfToken: "csrf",
  baseUrl: "https://example.test",
  fetchImpl: () => new Promise((r) => (resolve = r)),
});
const pending = delayed.search("valid", null);
delayed.clear();
resolve(
  new Response(
    JSON.stringify({
      schemaVersion: 2,
      status: "ok",
      scope,
      accessVersion: "a",
      results: [],
      nextCursor: null,
    }),
    { headers: { "content-type": "application/json" } },
  ),
);
await assert.rejects(pending, (e) => e.name === "AbortError");
console.log(
  JSON.stringify({
    queryOnlyInPostBody: true,
    statusMapping: true,
    clearRevokesLateResponse: true,
  }),
);
