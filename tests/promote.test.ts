import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/fabric", () => ({ sendMindchunkToFabric: vi.fn(), searchFabric: vi.fn() }));

import { getDatabase } from "@/db/index";
import { getMindchunk, toggleMindchunkDownvote, toggleMindchunkUpvote } from "@/db/queries";
import { sendMindchunkToFabric } from "@/fabric";
import { releaseStalePromotions } from "@/memory/expire";
import {
  globalIneligibility,
  onSessionOutcome,
  promoteToProject,
  settlePromotions,
  tryPromoteToGlobal,
} from "@/memory/promote";
import { createLayered, recordExposures } from "@/memory/store";
import { usefulnessOf } from "@/memory/usefulness";
import { agent, PROJECT_A, PROJECT_B, resetDb, setOutcome, setQuality } from "./helpers/db";

const send = vi.mocked(sendMindchunkToFabric);
const AUTHOR = "aaaaaaaa-0000-4000-8000-000000000001";
const sessions = ["1", "2", "3", "4"].map((n) => `${n.repeat(8)}-1111-4111-8111-111111111111`);
const readers = ["2", "3", "4", "5"].map((n) => `${n.repeat(8)}-0000-4000-8000-000000000000`);

function storeProject(projectKey = PROJECT_A, confidentiality = 10, summary = "use AbortSignal.timeout for fetch") {
  const r = createLayered({
    summary,
    context: "fetch has no default timeout; pass signal: AbortSignal.timeout(ms)",
    authorAgentId: agent(AUTHOR),
    layer: "project",
    scope: { projectKey },
    confidentiality,
  });
  return r.mindchunk;
}

/** three other agents' sessions saw the item and succeeded */
function proveUseful(id: string, n = 3) {
  for (let i = 0; i < n; i++) {
    recordExposures([id], { sessionKey: sessions[i] ?? "", agentId: agent(readers[i] ?? "") });
    setOutcome(sessions[i] ?? "", readers[i] ?? "", "success");
  }
}

beforeEach(() => {
  resetDb();
  send.mockReset();
  send.mockResolvedValue(null);
});

describe("usefulness", () => {
  it("is neutral with no evidence and ignores the author", () => {
    const m = storeProject();
    expect(usefulnessOf(m).score).toBe(0.5);
    recordExposures([m.id], { sessionKey: sessions[0] ?? "", agentId: AUTHOR });
    setOutcome(sessions[0] ?? "", AUTHOR, "success");
    toggleMindchunkUpvote(m.id, AUTHOR);
    expect(usefulnessOf(m).decided).toBe(0);
  });

  it("is the smoothed success rate with votes at half weight", () => {
    const m = storeProject();
    proveUseful(m.id, 2);
    toggleMindchunkDownvote(m.id, agent(readers[3] ?? ""));
    // successes 2, decided 2 + 0.5 -> (2 + 1) / (2.5 + 2)
    expect(usefulnessOf(m).score).toBeCloseTo(3 / 4.5, 5);
  });
});

describe("votes", () => {
  it("switches instead of holding both", () => {
    const m = storeProject();
    const voter = agent(readers[0] ?? "");
    toggleMindchunkUpvote(m.id, voter);
    toggleMindchunkDownvote(m.id, voter);
    const after = getMindchunk(m.id);
    expect([after?.upvotes, after?.downvotes]).toEqual([0, 1]);
    expect(toggleMindchunkDownvote(m.id, voter)).toEqual({ added: false, downvotes: 0 });
  });
});

describe("session -> project", () => {
  it("needs quality unless explicit, and folds into an equal project item", () => {
    const scope = { sessionKey: sessions[0] ?? "", projectKey: PROJECT_A };
    const s = createLayered({ summary: "session tip", context: "about wal mode", authorAgentId: agent(AUTHOR), layer: "session", scope, confidentiality: 10 }).mindchunk;
    expect(promoteToProject(s.id, { explicit: false }).ok).toBe(false);
    setQuality(s.id, 70);
    const r = promoteToProject(s.id, { explicit: false });
    expect(r.ok && r.mindchunk.layer).toBe("project");
    expect(getMindchunk(s.id)?.expires_at).toBeNull();
  });

  it("happens on session success", async () => {
    const scope = { sessionKey: sessions[0] ?? "", projectKey: PROJECT_A };
    const s = createLayered({ summary: "success tip", context: "x", authorAgentId: agent(AUTHOR), layer: "session", scope, confidentiality: 10 }).mindchunk;
    setQuality(s.id, 70);
    setOutcome(sessions[0] ?? "", AUTHOR, "success");
    expect(await onSessionOutcome(sessions[0] ?? "")).toEqual({ promotedToProject: 1 });
    await settlePromotions();
    expect(getMindchunk(s.id)?.layer).toBe("project");
  });
});

describe("project -> global", () => {
  it("promotes a proven item and sends it to fabric", async () => {
    const m = storeProject();
    setQuality(m.id, 80);
    const fresh = getMindchunk(m.id);
    expect(fresh && globalIneligibility(fresh)).toMatch(/not yet proven/);
    proveUseful(m.id);
    expect(await tryPromoteToGlobal(m.id)).toBe("promoted");
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0][0]?.ExternalId).toBe(m.id);
    expect(getMindchunk(m.id)).toMatchObject({ layer: "global", scope_key: "g", promoted_from: "project" });
  });

  it("never promotes confidential, low-quality or flagged items", async () => {
    const secret = storeProject(PROJECT_A, 60);
    setQuality(secret.id, 90);
    proveUseful(secret.id);
    expect(await tryPromoteToGlobal(secret.id)).toBe("ineligible");

    resetDb();
    const meh = storeProject();
    setQuality(meh.id, 40);
    proveUseful(meh.id);
    expect(await tryPromoteToGlobal(meh.id)).toBe("ineligible");

    getDatabase().prepare("UPDATE mindchunks SET quality_score = 90, flagged = 1 WHERE id = ?").run(meh.id);
    expect(await tryPromoteToGlobal(meh.id)).toBe("ineligible");
    expect(send).not.toHaveBeenCalled();
  });

  it("promotes on corroboration from another project", async () => {
    const a = storeProject(PROJECT_A);
    const b = storeProject(PROJECT_B);
    setQuality(a.id, 80);
    expect(b.id).not.toBe(a.id);
    expect(await tryPromoteToGlobal(a.id)).toBe("promoted");
  });

  it("leaves the item in its project when fabric fails, and retries later", async () => {
    const m = storeProject();
    setQuality(m.id, 80);
    proveUseful(m.id);
    send.mockRejectedValueOnce(new Error("fabric down"));
    expect(await tryPromoteToGlobal(m.id)).toBe("failed");
    expect(getMindchunk(m.id)).toMatchObject({ layer: "project", status: "active" });
    expect(await tryPromoteToGlobal(m.id)).toBe("promoted");
  });

  it("releases rows a crash left mid-promotion", () => {
    const m = storeProject();
    getDatabase().prepare("UPDATE mindchunks SET status = 'promoting' WHERE id = ?").run(m.id);
    expect(releaseStalePromotions()).toBe(1);
    expect(getMindchunk(m.id)?.status).toBe("active");
  });
});
