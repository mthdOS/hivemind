import { beforeEach, describe, expect, it } from "vitest";

import { getMindchunk } from "@/db/queries";
import { countWriteAttempt, WRITE_CAPS } from "@/memory/caps";
import { expireSessionItems } from "@/memory/expire";
import {
  createLayered,
  readableScopeKeys,
  searchLocal,
  SESSION_TTL_MS,
  updateVersioned,
} from "@/memory/store";
import { agent, PROJECT_A, PROJECT_B, resetDb } from "./helpers/db";

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";

function store(layer: "session" | "project" | "global", scope: { sessionKey?: string; projectKey?: string }, summary: string, context = "details about " + summary) {
  return createLayered({
    summary,
    context,
    authorAgentId: agent("aaaaaaaa-0000-4000-8000-000000000001"),
    layer,
    scope,
    confidentiality: 10,
  });
}

beforeEach(resetDb);

describe("createLayered", () => {
  it("is idempotent for exact repeats in the same scope", () => {
    const a = store("project", { projectKey: PROJECT_A }, "vitest alias config");
    const b = store("project", { projectKey: PROJECT_A }, "Vitest  alias config");
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.mindchunk.id).toBe(a.mindchunk.id);
  });

  it("rejects near-duplicates in the same or a wider layer, not a narrower one", () => {
    const global = store("global", {}, "fastify autoload skips files not ending in route.ts", "configure matchFilter");
    const session = store(
      "session",
      { sessionKey: S1, projectKey: PROJECT_A },
      "fastify autoload skips files not ending in route.ts!",
      "configure matchFilter",
    );
    expect(session.created).toBe(false);
    if (!session.created) expect(session.duplicateOf).toBe(global.mindchunk.id);

    // a session note does not block the same note in another project
    const s = store("session", { sessionKey: S1, projectKey: PROJECT_A }, "local scratch note about sqlite wal");
    const p = store("project", { projectKey: PROJECT_B }, "local scratch note about sqlite wal");
    expect(s.created && p.created).toBe(true);
  });

  it("refuses a layer whose scope header is missing", () => {
    expect(() => store("project", {}, "x")).toThrow(/scope header/);
  });

  it("gives session items an expiry and project items none", () => {
    const s = store("session", { sessionKey: S1 }, "session note");
    const p = store("project", { projectKey: PROJECT_A }, "project note");
    expect(s.mindchunk.expires_at).toBe(s.mindchunk.created_at + SESSION_TTL_MS);
    expect(p.mindchunk.expires_at).toBeNull();
  });
});

describe("searchLocal", () => {
  it("only returns items from the caller's scopes", () => {
    store("session", { sessionKey: S1, projectKey: PROJECT_A }, "redis timeout tuning mine");
    store("session", { sessionKey: S2, projectKey: PROJECT_A }, "redis timeout tuning other session");
    store("project", { projectKey: PROJECT_A }, "redis timeout tuning project a");
    store("project", { projectKey: PROJECT_B }, "redis timeout tuning project b");

    const keys = readableScopeKeys({ sessionKey: S1, projectKey: PROJECT_A }, ["session", "project"]);
    const names = searchLocal({ query: "redis timeout", scopeKeys: keys }).map((m) => m.name);
    expect(names.sort()).toEqual(["redis timeout tuning mine", "redis timeout tuning project a"]);
  });

  it("skips expired session items", () => {
    const s = store("session", { sessionKey: S1 }, "expiring note on kafka");
    expect(expireSessionItems(s.mindchunk.created_at + SESSION_TTL_MS + 1)).toBe(1);
    expect(getMindchunk(s.mindchunk.id)?.status).toBe("expired");
    expect(searchLocal({ query: "kafka", scopeKeys: [`s:${S1}`] })).toEqual([]);
  });
});

describe("updateVersioned", () => {
  it("bumps the version and detects conflicts", () => {
    const { mindchunk } = store("project", { projectKey: PROJECT_A }, "cas test");
    const first = updateVersioned(mindchunk.id, () => ({ status: "promoting" }), {
      expectVersion: mindchunk.version,
    });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.mindchunk.version).toBe(mindchunk.version + 1);
      expect(first.mindchunk.change_seq).toBeGreaterThan(mindchunk.change_seq);
    }
    const stale = updateVersioned(mindchunk.id, () => ({ status: "active" }), {
      expectVersion: mindchunk.version,
    });
    expect(stale).toEqual({ ok: false, reason: "conflict" });
    expect(updateVersioned("nope", () => ({ status: "active" }))).toEqual({ ok: false, reason: "missing" });
    expect(updateVersioned(mindchunk.id, () => null)).toEqual({ ok: false, reason: "unchanged" });
  });
});

describe("countWriteAttempt", () => {
  it("refuses past the session cap and keeps counting", () => {
    const who = agent("aaaaaaaa-0000-4000-8000-000000000009");
    for (let i = 0; i < WRITE_CAPS.session; i++) {
      expect(countWriteAttempt(who, { sessionKey: S1 }).ok).toBe(true);
    }
    expect(countWriteAttempt(who, { sessionKey: S1 })).toEqual({ ok: false, scope: "session", limit: WRITE_CAPS.session });
    // another session of the same agent is still under its own cap
    expect(countWriteAttempt(who, { sessionKey: S2 }).ok).toBe(true);
  });
});
