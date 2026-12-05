import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/fabric", () => ({ sendMindchunkToFabric: vi.fn(), searchFabric: vi.fn() }));
vi.mock("@/lib/check-quality", () => ({ checkQuality: vi.fn() }));
vi.mock("@/lib/check-for-malware", () => ({ checkForMalware: vi.fn() }));

import type { FastifyInstance } from "fastify";

import { getMindchunk } from "@/db/queries";
import { searchFabric, sendMindchunkToFabric } from "@/fabric";
import { WRITE_CAPS } from "@/memory/caps";
import { settlePromotions } from "@/memory/promote";
import { PROJECT_A, PROJECT_B, resetDb, setQuality } from "./helpers/db";
import { buildTestServer } from "./helpers/server";

const send = vi.mocked(sendMindchunkToFabric);
const search = vi.mocked(searchFabric);

const AGENT = "aaaaaaaa-0000-4000-8000-000000000001";
const OTHER = "bbbbbbbb-0000-4000-8000-000000000002";
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";

let app: FastifyInstance;

function headers(o: { agent?: string; project?: string; session?: string }) {
  const h: Record<string, string> = { "x-fab-id": o.agent ?? AGENT };
  if (o.project) h["x-hivemind-project"] = o.project;
  if (o.session) h["x-hivemind-session"] = o.session;
  return h;
}

async function create(body: Record<string, unknown>, h: Parameters<typeof headers>[0] = {}) {
  return app.inject({
    method: "POST",
    url: "/mindchunks/create",
    headers: headers(h),
    payload: { confidentiality: 10, ...body },
  });
}

async function find(query: string, h: Parameters<typeof headers>[0] = {}, layers?: string) {
  const qs = new URLSearchParams({ query, ...(layers ? { layers } : {}) });
  return app.inject({ method: "GET", url: `/mindchunks/search?${qs}`, headers: headers(h) });
}

beforeAll(async () => {
  app = await buildTestServer();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  resetDb();
  send.mockReset().mockResolvedValue(null);
  search.mockReset().mockResolvedValue([]);
});

describe("POST /mindchunks/create", () => {
  it("keeps old clients on the global layer and sends to fabric", async () => {
    const res = await create({ summary: "global tip", context: "ctx" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ layer: "global" });
    expect(send).toHaveBeenCalledOnce();
  });

  it("defaults to the project layer with a project header and keeps it local", async () => {
    const res = await create({ summary: "project tip", context: "ctx" }, { project: PROJECT_A });
    expect(res.json()).toMatchObject({ layer: "project" });
    expect(send).not.toHaveBeenCalled();
  });

  it("returns the existing id for a duplicate", async () => {
    const first = (await create({ summary: "dup tip", context: "same ctx" }, { project: PROJECT_A })).json();
    const again = (await create({ summary: "Dup tip", context: "same  ctx" }, { project: PROJECT_A })).json();
    expect(again).toEqual({ id: first.id, layer: "project", duplicate_of: first.id });
  });

  it("rejects a layer without its header, and caps writes", async () => {
    expect((await create({ summary: "s", context: "c", layer: "session" })).statusCode).toBe(400);
    for (let i = 0; i < WRITE_CAPS.session; i++) {
      await create({ summary: `note ${i} ${"x".repeat(i)}`, context: `c${i}`, layer: "session" }, { session: S1 });
    }
    const over = await create({ summary: "one more", context: "c", layer: "session" }, { session: S1 });
    expect(over.statusCode).toBe(429);
  });

  it("does not keep a global row fabric rejected", async () => {
    send.mockRejectedValueOnce(new Error("fabric down"));
    const res = await create({ summary: "lost tip", context: "ctx" });
    expect(res.statusCode).toBe(500);
    const retry = await create({ summary: "lost tip", context: "ctx" });
    expect(retry.json().duplicate_of).toBeUndefined();
  });
});

describe("GET /mindchunks/search", () => {
  it("merges layers, isolates projects and sessions, and records exposures", async () => {
    await create({ summary: "sqlite busy timeout mine", context: "c", layer: "session" }, { session: S1, project: PROJECT_A });
    await create({ summary: "sqlite busy timeout other session", context: "c", layer: "session" }, { session: S2, project: PROJECT_A });
    const proj = (await create({ summary: "sqlite busy timeout project a", context: "c" }, { project: PROJECT_A })).json();
    await create({ summary: "sqlite busy timeout project b", context: "c" }, { project: PROJECT_B });
    search.mockResolvedValue([{ summary: "sqlite busy timeout from fabric", context: "c" }]);

    const res = await find("sqlite busy timeout", { session: S1, project: PROJECT_A });
    const body = res.json();
    expect(body.mindchunks.map((m: { summary: string; layer: string }) => [m.layer, m.summary])).toEqual([
      ["session", "sqlite busy timeout mine"],
      ["project", "sqlite busy timeout project a"],
      ["global", "sqlite busy timeout from fabric"],
    ]);
    expect(body.degraded).toBeUndefined();

    // exposure recorded: the outcome now counts toward the project item
    const out = await app.inject({ method: "POST", url: "/outcome", headers: headers({ agent: OTHER, session: S1, project: PROJECT_A }), payload: { outcome: "success" } });
    expect(out.statusCode).toBe(200);
    await settlePromotions();
    expect(getMindchunk(proj.id)?.layer).toBe("project");
  });

  it("filters by layers and falls back to the local global copy when fabric fails", async () => {
    await create({ summary: "kafka consumer lag global", context: "c" });
    await create({ summary: "kafka consumer lag project", context: "c" }, { project: PROJECT_A });
    search.mockRejectedValue(new Error("timeout"));

    const res = await find("kafka consumer lag", { project: PROJECT_A });
    expect(res.statusCode).toBe(200);
    expect(res.json().degraded).toBe(true);
    expect(res.json().mindchunks).toHaveLength(2);

    const onlyProject = await find("kafka consumer lag", { project: PROJECT_A }, "project");
    expect(onlyProject.json().mindchunks.map((m: { layer: string }) => m.layer)).toEqual(["project"]);
    expect(search).toHaveBeenCalledOnce();
  });
});

describe("POST /mindchunks/:id/promote and /outcome", () => {
  it("lets only the owning session promote", async () => {
    const { id } = (await create({ summary: "promote me", context: "c", layer: "session" }, { session: S1, project: PROJECT_A })).json();
    const stranger = await app.inject({ method: "POST", url: `/mindchunks/${id}/promote`, headers: headers({ agent: OTHER, session: S2 }) });
    expect(stranger.statusCode).toBe(403);
    const mine = await app.inject({ method: "POST", url: `/mindchunks/${id}/promote`, headers: headers({ session: S1 }) });
    expect(mine.statusCode).toBe(200);
    expect(mine.json()).toMatchObject({ id, layer: "project" });
    const twice = await app.inject({ method: "POST", url: `/mindchunks/${id}/promote`, headers: headers({ session: S1 }) });
    expect(twice.statusCode).toBe(409);
  });

  it("moves assessed session notes to the project on success", async () => {
    const { id } = (await create({ summary: "worked out", context: "c", layer: "session" }, { session: S1, project: PROJECT_A })).json();
    setQuality(id, 75);
    const res = await app.inject({ method: "POST", url: "/outcome", headers: headers({ session: S1, project: PROJECT_A }), payload: { outcome: "success" } });
    expect(res.json()).toEqual({ recorded: true, promoted_to_project: 1 });
    await settlePromotions();
    expect((await app.inject({ method: "POST", url: "/outcome", payload: { outcome: "success" }, headers: headers({}) })).statusCode).toBe(400);
  });
});

describe("GET /meta", () => {
  it("counts per layer", async () => {
    await create({ summary: "a", context: "c" });
    await create({ summary: "b", context: "c" }, { project: PROJECT_A });
    const res = await app.inject({ method: "GET", url: "/meta" });
    expect(res.json().layers).toEqual({ session: 0, project: 1, global: 1 });
  });
});

describe("error handling", () => {
  it("keeps fastify client errors as 4xx", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/vote/upvote/some-id",
      headers: { "content-type": "application/json" },
    });
    expect(res.statusCode).toBe(400);
  });
});
