import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as batch from "../worker/batch";
import type { Env } from "../worker/env";
import * as fal from "../worker/fal";
import { houseRules } from "../worker/houserules";
import { INSTRUCTIONS, TOOLS } from "../worker/mcp";
import { promptGet } from "../worker/prompts";
import { run } from "./helpers/engine3";
import { fakeD1 } from "./helpers/d1";

/** Engine v1: wild concepts, one low draft each and a high final of each chosen draft, no words, only the kit logo (owner 23-11-2026; house rules WI). */

const sql = (name: string) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8");

async function seeded() {
  const env = { DB: fakeD1(), SPEND_CAP_USD: "5.00", PUBLIC_BASE_URL: "https://w", FAL_KEY: "k" } as unknown as Env;
  const raw = (env.DB as unknown as { raw: DatabaseSync }).raw;
  raw.prepare("INSERT INTO brands (id, slug, name, created_at, updated_at) VALUES ('b1', 'catfiddle', 'Cat & the Fiddle', 'now', 'now')").run();
  raw.prepare("INSERT INTO brand_kits (id, brand_id, version, kit, created_at) VALUES ('k1', 'b1', 1, '{}', 'now')").run();
  const subject = await run(env, "subject_save", { brandSlug: "catfiddle", kind: "product", title: "Fickle Feline", url: "https://example.com/p" });
  const base = { brandSlug: "catfiddle", subjectId: subject.id as string, label: "W48 wild" };
  return { env, raw, base };
}

/** An engine 1 batch with 8 wild concepts (all tof: a wild ad has no funnel step of its own). */
async function withConcepts() {
  const s = await seeded();
  const b = await run(s.env, "batch_create", { ...s.base, engine: 1, ownerStart: "go wild, engine v1" });
  const saved = await run(s.env, "ideas_save", {
    batchId: b.id,
    ideas: [...Array(8)].map((_, i) => ({ format: "tof", insight: "The slice is the hero.", visual: `A giant slice on yellow, take ${i + 1}.`, headline: `Concept ${i + 1}` })),
  });
  return { ...s, id: b.id as string, ideas: saved.ideas as { id: string }[], warnings: saved.warnings as string[] };
}

const addDraft = (raw: DatabaseSync, batchId: string, rid: string, ideaId: string, at = "2026-11-23T07:00:00.000Z") =>
  raw
    .prepare(
      `INSERT INTO renders (id, batch, idea, kind, status, prompt, refs, width, height, quality, num_images, image_keys, usd_est, created_at, updated_at)
       VALUES (?, ?, ?, 'draft', 'done', 'p', '[]', 1024, 1280, 'low', 1, ?, 0.01, ?, ?)`,
    )
    .run(rid, batchId, ideaId, JSON.stringify([`renders/${rid}/0.jpg`]), at, at);

afterEach(() => vi.unstubAllGlobals());

describe("engine v1: batch_create", () => {
  it("makes engine 1 only with the owner's words, keeps them in the notes, and keeps them on a new note", async () => {
    const { env, base } = await seeded();
    await expect(run(env, "batch_create", { ...base, engine: 1 })).rejects.toThrow("An engine 1 batch needs ownerStart");
    const b = await run(env, "batch_create", { ...base, engine: 1, ownerStart: "go wild\n engine v1" });
    expect(b).toMatchObject({ engine: 1, status: "research" });
    const got = await batch.batchGet(env, b.id);
    expect(got).toMatchObject({ engine: 1, nextStep: "concepts" });
    expect(got.notes).toMatch(/^Engine 1 \(wild\) started by the owner \(.+\): "go wild engine v1"$/);
    await batch.batchUpdate(env, { id: b.id, notes: "References found." });
    expect((await batch.batchGet(env, b.id)).notes).toMatch(/^Engine 1 \(wild\) started by the owner .+\nReferences found\.$/);
  });

  it("refuses engine 1 before migration 0018 is live, and writes nothing", async () => {
    const { env, raw, base } = await seeded();
    raw.exec("BEGIN");
    raw.exec(sql("rollback/0018_engine_1.down.sql"));
    raw.exec("COMMIT");
    await expect(run(env, "batch_create", { ...base, engine: 1, ownerStart: "go" })).rejects.toThrow("need migration 0018_engine_1");
    expect(raw.prepare("SELECT COUNT(*) AS n FROM batches").get()).toEqual({ n: 0 });
    // Engines 2 and 3 still work on the old table.
    await expect(run(env, "batch_create", base)).resolves.toMatchObject({ engine: 2 });
  });
});

describe("engine v1: concepts and picks", () => {
  it("saves concepts with no copy warning and refuses the engine 3 fields", async () => {
    const { env, id, warnings } = await withConcepts();
    expect(warnings).toEqual([]);
    await expect(run(env, "ideas_save", { batchId: id, promptVersion: "0.2.32", ideas: [{ format: "tof", insight: "x x x", visual: "a slice", headline: "c" }] }))
      .rejects.toThrow("This batch is engine 1");
    expect((await batch.batchGet(env, id)).nextStep).toBe("concept_pick");
  });

  it("takes 3 picks in any mix of stages, and no more", async () => {
    const { env, id, ideas } = await withConcepts();
    await run(env, "ideas_pick", { batchId: id, ids: [ideas[0]!.id, ideas[1]!.id, ideas[2]!.id] });
    await expect(run(env, "ideas_pick", { batchId: id, ids: [ideas[3]!.id] })).rejects.toThrow("Pick limit");
    await expect(run(env, "ideas_pick", { batchId: id, ids: [ideas[3]!.id], outcome: "select" })).rejects.toThrow("This batch is engine 1");
    expect((await batch.batchGet(env, id)).nextStep).toBe("pictures");
  });
});

describe("engine v1: pictures", () => {
  it("drafts any concept of the batch with no approved words, but no idea of another batch", async () => {
    // Owner, 30-11-2026 (Intact batch): "render all concepts since its a draft".
    const { env, id, ideas } = await withConcepts();
    await run(env, "ideas_pick", { batchId: id, ids: [ideas[0]!.id, ideas[1]!.id, ideas[2]!.id] });
    await expect(batch.copyApprovedCheck(env, id, ideas[0]!.id)).resolves.toEqual({ engine: 1 });
    await expect(batch.copyApprovedCheck(env, id, ideas[5]!.id)).resolves.toEqual({ engine: 1 });
    const other = await withConcepts();
    await expect(batch.copyApprovedCheck(env, id, other.ideas[0]!.id)).rejects.toThrow("No idea");
  });

  it("gives a final only to the 3 picked concepts: picks_save takes any draft, final_render refuses another concept (Devin Review)", async () => {
    const { env, raw, id, ideas } = await withConcepts();
    const ids = [ideas[0]!.id, ideas[1]!.id, ideas[2]!.id];
    await run(env, "ideas_pick", { batchId: id, ids });
    addDraft(raw, id, "r0", ids[0]!);
    addDraft(raw, id, "r5", ideas[5]!.id);
    await batch.ideasUpdate(env, [{ id: ids[0]!, finalPrompt: "Keep this photograph exactly; real layers, clean cut faces." }]);
    // The board saves all his picks at once, also a draft of a concept that is not picked.
    await batch.picksSave(env, id, [{ key: "renders/r0/0.jpg" }, { key: "renders/r5/0.jpg" }]);
    await expect(batch.finalRender(env, id, "renders/r5/0.jpg")).rejects.toThrow("not picked now");
    // The picks change after the pick: the old pick gets no final until its concept is picked again.
    await batch.ideasUpdate(env, [{ id: ids[0]!, picked: false }, { id: ideas[5]!.id, picked: true }]);
    await expect(batch.finalRender(env, id, "renders/r0/0.jpg")).rejects.toThrow("not picked now");
  });

  it("renders one low draft for each call, with no real-size rule in the prompt", async () => {
    const { env, raw, id, ideas } = await withConcepts();
    await run(env, "ideas_pick", { batchId: id, ids: [ideas[0]!.id, ideas[1]!.id, ideas[2]!.id] });
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ request_id: "q1", status_url: "https://queue.fal.run/s", response_url: "https://queue.fal.run/r" }));
    vi.stubGlobal("fetch", fetchMock);
    const out = await run(env, "render_submit", {
      batch: id, idea: ideas[0]!.id, kind: "draft", numImages: 3,
      prompt: "A giant slice of Fickle Feline cheesecake on a yellow seamless, real layers, clean cut faces.",
      referenceUrls: ["https://w/m/refs/11111111-1111-4111-8111-111111111111.jpg"],
    });
    const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string);
    expect(body).toMatchObject({ image_size: { width: 1024, height: 1280 }, quality: "low", num_images: 1 });
    expect(body.prompt).toContain(fal.RENDER_SUFFIX_WILD);
    expect(body.prompt).not.toContain("real size");
    expect(out.usdEstimate).toBe(fal.estimate("draft", 1, 1));
    expect(raw.prepare("SELECT kind, quality, width FROM renders").get()).toEqual({ kind: "draft", quality: "low", width: 1024 });
  });

  it("renders the final of a chosen draft at high quality, with no real-size rule in the prompt", async () => {
    const { env, raw, id, ideas } = await withConcepts();
    const ids = [ideas[0]!.id, ideas[1]!.id, ideas[2]!.id];
    await run(env, "ideas_pick", { batchId: id, ids });
    ids.forEach((x, i) => addDraft(raw, id, `r${i}`, x));
    await batch.ideasUpdate(env, [{ id: ids[0]!, finalPrompt: "Keep this photograph exactly; real layers, clean cut faces." }]);
    await batch.picksSave(env, id, [{ key: "renders/r0/0.jpg" }]);
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ request_id: "q1", status_url: "https://queue.fal.run/s", response_url: "https://queue.fal.run/r" }));
    vi.stubGlobal("fetch", fetchMock);
    await batch.finalRender(env, id, "renders/r0/0.jpg");
    const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string);
    expect(body).toMatchObject({ image_size: { width: 1536, height: 1920 }, quality: "high", num_images: 1 });
    expect(body.prompt).toContain(fal.RENDER_SUFFIX_WILD);
    expect(body.prompt).not.toContain("real size");
  });

  it("uses the wild suffix on the finish pass of an engine 1 final (render_submit kind final)", async () => {
    const { env, id, ideas } = await withConcepts();
    await run(env, "ideas_pick", { batchId: id, ids: [ideas[0]!.id, ideas[1]!.id, ideas[2]!.id] });
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ request_id: "q1", status_url: "https://queue.fal.run/s", response_url: "https://queue.fal.run/r" }));
    vi.stubGlobal("fetch", fetchMock);
    await run(env, "render_submit", {
      batch: id, idea: ideas[0]!.id, kind: "final",
      prompt: "Keep this photograph exactly; match the cheesecake texture of the second reference.",
      referenceUrls: ["https://w/m/renders/f/0.jpg", "https://w/m/refs/11111111-1111-4111-8111-111111111111.jpg"],
    });
    const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string);
    expect(body).toMatchObject({ image_size: { width: 1536, height: 1920 }, quality: "high" });
    expect(body.prompt).toContain(fal.RENDER_SUFFIX_WILD);
    expect(body.prompt).not.toContain("real size");
  });

  it("names the engine of each pick and verdict in taste_log, so engine 1 rows stay apart (WI10)", async () => {
    const { env, raw, id, ideas, base } = await withConcepts();
    const ids = [ideas[0]!.id, ideas[1]!.id, ideas[2]!.id];
    await run(env, "ideas_pick", { batchId: id, ids });
    ids.forEach((x, i) => addDraft(raw, id, `r${i}`, x));
    await batch.picksSave(env, id, [{ key: "renders/r0/0.jpg", note: "the giant slice" }]);
    await batch.batchUpdate(env, { id, ownerVerdicts: [{ ideaId: ids[1]!, stage: "draft", mark: "pass", ownerSaid: "not this one" }] });
    const other = await run(env, "batch_create", base);
    const two = await run(env, "ideas_save", { batchId: other.id, ideas: [{ format: "tof", insight: "x x x", visual: "a slice", headline: "Too slow.", copy: { subline: "Real cheesecake." } }] });
    await batch.batchUpdate(env, { id: other.id, ownerVerdicts: [{ ideaId: two.ideas[0].id, stage: "draft", mark: "pass", ownerSaid: "no" }] });
    const log = await batch.tasteLog(env);
    expect(log.picks.map((p: { engine: number }) => p.engine)).toEqual([1]);
    expect(log.verdicts.map((v: { engine: number | null; ownerSaid: string }) => [v.engine, v.ownerSaid]).sort()).toEqual([[1, "not this one"], [2, "no"]]);
  });

  it("leaves an engine 2 draft as it was", async () => {
    const { env, raw, base } = await seeded();
    const b = await run(env, "batch_create", base);
    const saved = await run(env, "ideas_save", { batchId: b.id, ideas: [{ format: "tof", insight: "x x x", visual: "a slice", headline: "Too slow.", copy: { subline: "Real cheesecake." } }] });
    const ideaId = saved.ideas[0].id;
    await run(env, "ideas_pick", { batchId: b.id, ids: [ideaId] });
    await batch.ideasUpdate(env, [{ id: ideaId, copyApproved: "ok" }]);
    const fetchMock = vi.fn(async () => Response.json({ request_id: "q1", status_url: "https://queue.fal.run/s", response_url: "https://queue.fal.run/r" }));
    vi.stubGlobal("fetch", fetchMock);
    await run(env, "render_submit", { batch: b.id, idea: ideaId, kind: "draft", prompt: "A slice on a counter, real photograph, honest light.", referenceUrls: ["https://w/m/refs/a.jpg"] });
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body).toMatchObject({ image_size: { width: 1024, height: 1280 }, quality: "low" });
    expect(body.prompt).toContain(fal.RENDER_SUFFIX);
    expect(raw.prepare("SELECT quality FROM renders").get()).toEqual({ quality: "low" });
  });
});

describe("engine v1: board and next step", () => {
  it("reaches the board only with 3 picks, each with a picture and its final prompt", async () => {
    const { env, raw, id, ideas } = await withConcepts();
    const [a, b, c] = [ideas[0]!.id, ideas[1]!.id, ideas[2]!.id];
    await run(env, "ideas_pick", { batchId: id, ids: [a, b] });
    await expect(batch.batchUpdate(env, { id, status: "board" })).rejects.toThrow("nextStep is 'concept_pick'");
    await run(env, "ideas_pick", { batchId: id, ids: [c] });
    addDraft(raw, id, "r1", a);
    addDraft(raw, id, "r2", b);
    await expect(batch.batchUpdate(env, { id, status: "board" })).rejects.toThrow("nextStep is 'pictures'");
    addDraft(raw, id, "r3", c);
    // Raw drafts with no final prompt: a resumed session finishes them (the logo, finalPrompt) before the board.
    expect((await batch.batchGet(env, id)).nextStep).toBe("pictures");
    await expect(batch.batchUpdate(env, { id, status: "board" })).rejects.toThrow("nextStep is 'pictures'");
    await batch.ideasUpdate(env, [a, b, c].map((x) => ({ id: x, finalPrompt: "Keep this photograph exactly." })));
    expect((await batch.batchGet(env, id)).nextStep).toBe("board");
    await batch.batchUpdate(env, { id, status: "board" });
    expect((await batch.batchGet(env, id)).nextStep).toBe("owner_pick");
    await batch.picksSave(env, id, [{ key: "renders/r1/0.jpg" }, { key: "renders/r2/0.jpg" }, { key: "renders/r3/0.jpg" }]);
    expect((await batch.batchGet(env, id)).nextStep).toBe("finals");
  });

  it("asks for a new picture after the owner passes on one", async () => {
    const { env, raw, id, ideas } = await withConcepts();
    const ids = [ideas[0]!.id, ideas[1]!.id, ideas[2]!.id];
    await run(env, "ideas_pick", { batchId: id, ids });
    ids.forEach((x, i) => addDraft(raw, id, `r${i}`, x));
    await batch.batchUpdate(env, { id, ownerVerdicts: [{ stage: "draft", mark: "pass", ideaId: ids[0]!, ownerSaid: "cat head looks fake" }] });
    expect((await batch.batchGet(env, id)).nextStep).toBe("pictures");
  });

  it("nextStepV1 walks the steps in order", () => {
    const i = (id: string, picked: boolean, hasPicture = false, finals: { status: string }[] = []) => ({ id, picked, hasPicture, finalPrompt: "p", finals });
    const none = new Set<string>();
    expect(batch.nextStepV1("research", [], none)).toBe("concepts");
    expect(batch.nextStepV1("ideas", [i("a", true), i("b", false)], none)).toBe("concept_pick");
    expect(batch.nextStepV1("ideas", [i("a", true, true), i("b", true), i("c", true, true)], none)).toBe("pictures");
    const three = [i("a", true, true), i("b", true, true), i("c", true, true)];
    expect(batch.nextStepV1("drafts", three.map((x, n) => ({ ...x, finalPrompt: n === 1 ? null : "p" })), none)).toBe("pictures");
    expect(batch.nextStepV1("drafts", three, none)).toBe("board");
    expect(batch.nextStepV1("board", three, new Set(["a", "b"]))).toBe("owner_pick");
    expect(batch.nextStepV1("finals", three, new Set(["a", "b", "c"]))).toBe("finals");
    const done = three.map((x) => ({ ...x, finals: [{ status: "done" }] }));
    expect(batch.nextStepV1("finals", done, new Set(["a", "b", "c"]))).toBe("finish");
    expect(batch.nextStepV1("done", done, new Set(["a", "b", "c"]))).toBe("done");
  });
});

describe("engine v1: rules and the wild prompt", () => {
  it("gives every role the WI section, with the rules that are off and the logo rule", () => {
    for (const role of ["writer", "critic", "art-director", "main"] as const) {
      const rules = houseRules(role).rules;
      expect(rules).toContain("## WI. Engine v1 (wild concepts)");
      expect(rules).toContain("ST1 (the calm rule)");
      expect(rules).toContain("\"old v1\"");
    }
  });

  it("starts an engine 1 batch with the owner's words, low drafts and the logo only", () => {
    const out = promptGet("wild", { brand: "catfiddle", productUrl: "https://b.example/p", productTitle: "Fickle Feline", label: "W48" });
    if (typeof out === "string") throw new Error(out);
    const text = out.messages[0]!.content.text;
    expect(text).toContain("First call rules_get");
    expect(text).toContain("engine 1, ownerStart: the owner's exact words");
    expect(text).toContain("render_submit kind 'draft' with numImages 1");
    expect(text).toContain("--logo-top <kit logoTopPct / 100> and no --headline");
    expect(text).not.toContain("copyApproved");
    expect(promptGet("wild", { brand: "catfiddle" })).toBe("A new batch needs productUrl, productTitle and label. To resume, give batchId.");
  });

  it("checks the kit's logo top before batch_create, ends the finals at 'done', and keeps engine 1 out of the canon", () => {
    const text = (name: string, args: Record<string, string>) => {
      const out = promptGet(name, args);
      if (typeof out === "string") throw new Error(out);
      return out.messages[0]!.content.text;
    };
    const wild = text("wild", { brand: "catfiddle", productUrl: "https://b.example/p", productTitle: "Fickle Feline", label: "W48" });
    expect(wild.indexOf("logoTopPct is under 4")).toBeGreaterThan(-1);
    expect(wild.indexOf("logoTopPct is under 4")).toBeLessThan(wild.indexOf("batch_create (brandSlug"));
    expect(wild).toContain("logo.sourceUrl and refs[].sourceUrl, never its /m/brands/ url");
    expect(text("final", { batchId: "11111111-1111-4111-8111-111111111111" })).toContain("batch_update status 'done' (batch_get nextStep 'finish'");
    expect(text("learn", {})).toContain("An engine 1 row (taste_log engine 1: wild concepts) teaches engine 1 only");
  });

  it("puts the batch c1a43bcc lessons on the pictures only: a light-touch final, edges at full size, real angles", () => {
    const rules = houseRules("main").rules;
    expect(rules).toContain("Craft checks on the pictures only, never limits on the concepts");
    expect(rules).toContain("never makes the food more perfect than the draft");
    expect(rules).toContain("stepped or pixelated lines");
    expect(rules).toContain("camera angles that the brand's real photos show");
    expect(rules).toContain("A note for the critic, not a gate for the writer");
    expect(rules).toContain("finalRefs stay empty and the final prompt never asks the model to redraw the food");
    const out = promptGet("final", { batchId: "11111111-1111-4111-8111-111111111111" });
    if (typeof out === "string") throw new Error(out);
    expect(out.messages[0]!.content.text).toContain("a light touch that keeps the draft's photograph");
    expect(out.messages[0]!.content.text).toContain("engine 1: no finish pass and no food redraw, WI7");
    expect(rules).toContain("FO3 (the high final keeps the draft instead: WI7)");
    const wild = promptGet("wild", { brand: "catfiddle", productUrl: "https://b.example/p", productTitle: "Fickle Feline", label: "W48" });
    if (typeof wild === "string") throw new Error(wild);
    expect(wild.messages[0]!.content.text).toContain("save each skeleton's plan in the batch notes with the draft's renderId");
    const desc = (n: string) => TOOLS.find((x) => x.name === n)!.description;
    expect(desc("final_render")).toContain("an engine 1 final never gets it (house rule WI7");
    expect(desc("food_fix")).toContain("engine 1 has no finish pass");
  });

  it("locks the real food pixels first, with a hole for the extras, and refuses an angle that no real photo shows (owner, 25-11-2026)", () => {
    const rules = houseRules("main").rules;
    expect(rules).toContain("the real food pixels come first (owner, 25-11-2026). Do not ask the model to draw the food");
    expect(rules).toContain("The model keeps every locked food pixel and invents only the extras and the light");
    expect(rules).toContain("When a real photo at that angle exists, lock it");
    expect(rules).toContain("the lock leaves a hole: the plan's holes keep those pixels as backdrop");
    expect(rules).toContain("When no real photo shows the food at that angle, render nothing: change the food's angle (the extras can stay) or wait for a new real photo from the owner");
    expect(rules).toContain("Never guess a top, a back or a cut face from a front packshot");
    expect(rules).toContain("from its food lock (WI4)");
    expect(rules).not.toContain("when the model drifts from it");
    for (const role of ["writer", "critic", "art-director"] as const) expect(houseRules(role).rules).toContain("the real food pixels come first");
    const out = promptGet("wild", { brand: "catfiddle", productUrl: "https://b.example/p", productTitle: "Fickle Feline", label: "W48" });
    if (typeof out === "string") throw new Error(out);
    const wild = out.messages[0]!.content.text;
    expect(wild).toContain("scour the brand's site, its one-piece (1pc) stills, its lifestyle pages, its public social posts, retailer listings and public photos of buyers");
    expect(wild).toContain("the ANGLE SHEET: which angles have a real photo");
    expect(wild).toContain("its food shows only at an angle of the angle sheet");
    expect(wild).toContain("stop that draft and render nothing");
    expect(wild).toContain("This skeleton, with the lock and its holes, is the only reference of the draft");
    expect(wild).toContain("keep every food pixel of the reference exactly, and do not redraw or reshape the food");
    expect(wild).toContain("never swap the whole packshot over the extras");
    expect(wild).toContain("a food plan is never reprinted: when a flat printed pack shows in the same picture, also keep a pack-only plan");
    const resume = promptGet("wild", { brand: "catfiddle", productUrl: "https://b.example/p", productTitle: "Fickle Feline", label: "W48", batchId: "11111111-1111-4111-8111-111111111111" });
    if (typeof resume === "string") throw new Error(resume);
    expect(resume.messages[0]!.content.text).toContain("When the batch notes have no ANGLE SHEET yet (step 1), do step 1 first");
    expect(resume.messages[0]!.content.text).toContain("Keep the facts that batch_get already shows, and facts_save only new ones");
    expect(wild).not.toContain("the brand's real photos as the references (the food at an angle");
    const finish = wild.indexOf("Run scripts/photo_finish.py on each, then set the kit logo with scripts/headline.py --logo");
    expect(finish).toBeGreaterThan(wild.indexOf("This skeleton, with the lock and its holes"));
    expect(wild.slice(finish, finish + 300)).toContain("and no --headline");
    const desc = (n: string) => TOOLS.find((x) => x.name === n)!.description;
    expect(desc("render_submit")).toContain("when food shows, the only reference is the food lock skeleton");
    expect(desc("render_submit")).toContain("a concept with no food has the brand's real product photos as the references (D10)");
    expect(desc("render_submit")).not.toContain("the brand's real product and food photos are the references");
    // Engines 2 and 3: the skeleton is for a matte closed product; a glossy one is photographed in the scene light (D10).
    expect(desc("render_submit")).toContain("a glossy or rounded product (a bottle, a tube, a glossy jar) gets the brand's real photo as its reference only");
    expect(desc("render_submit")).not.toContain("for a closed product the product-lock skeleton only");
    const glossy = "a glossy or rounded product, such as a bottle, a tube or a glossy jar: the brand's real photo as its reference only";
    expect(INSTRUCTIONS).toContain(glossy);
    const b = promptGet("batch", { brand: "catfiddle", productUrl: "https://b.example/p", productTitle: "Fickle Feline", label: "W48" });
    if (typeof b === "string") throw new Error(b);
    expect(b.messages[0]!.content.text).toContain(glossy);
  });
});

describe("engine v1 lessons of the Durian batch (owner, 28-11-2026)", () => {
  it("swaps picks in one ideas_update call: the unpicks run first", async () => {
    const { env, id, ideas } = await withConcepts();
    await run(env, "ideas_pick", { batchId: id, ids: [ideas[0]!.id, ideas[1]!.id, ideas[2]!.id] });
    await run(env, "ideas_update", { updates: [{ id: ideas[3]!.id, picked: true }, { id: ideas[0]!.id, picked: false }] });
    const got = (await batch.batchGet(env, id)) as { ideas: { id: string; picked: boolean }[] };
    expect(got.ideas.filter((i) => i.picked).map((i) => i.id).sort()).toEqual([ideas[1]!.id, ideas[2]!.id, ideas[3]!.id].sort());
    // A swap that still passes the limit is refused, and nothing changes.
    await expect(run(env, "ideas_update", { updates: [{ id: ideas[4]!.id, picked: true }, { id: ideas[5]!.id, picked: true }, { id: ideas[1]!.id, picked: false }] }))
      .rejects.toThrow("Pick limit");
    const after = (await batch.batchGet(env, id)) as { ideas: { id: string; picked: boolean }[] };
    expect(after.ideas.filter((i) => i.picked)).toHaveLength(3);
  });

  it("takes a final approval on an engine 1 draft (a draft he approves as it is, WI18), and refuses it on engine 2", async () => {
    const { env, raw, base, id, ideas } = await withConcepts();
    await run(env, "ideas_pick", { batchId: id, ids: [ideas[0]!.id, ideas[1]!.id, ideas[2]!.id] });
    const r0 = "d0000000-0000-4000-8000-000000000001", r9 = "d0000000-0000-4000-8000-000000000009";
    addDraft(raw, id, r0, ideas[0]!.id);
    const said = "keep this i approve of it ... no final render needed i believe unless u disapprove. ".repeat(10).trim();
    expect(said.length).toBeGreaterThan(600);
    const out = await run(env, "batch_update", { id, ownerVerdicts: [{ stage: "final", mark: "approve", key: `renders/${r0}/0.jpg`, ownerSaid: said }] });
    expect(out.verdictsSaved).toBe(1);
    expect(raw.prepare("SELECT stage, mark, idea_id, owner_said FROM verdicts").get()).toEqual({ stage: "final", mark: "approve", idea_id: ideas[0]!.id, owner_said: said });
    const e2 = await run(env, "batch_create", base);
    raw.prepare("INSERT INTO ideas (id, batch_id, n, format, insight, visual, headline, created_at) VALUES ('e2i', ?, 1, 'tof', 'i', 'v', 'h', 'now')").run(e2.id);
    addDraft(raw, e2.id, r9, "e2i");
    await expect(run(env, "batch_update", { id: e2.id, ownerVerdicts: [{ stage: "final", mark: "approve", key: `renders/${r9}/0.jpg`, ownerSaid: "ok" }] }))
      .rejects.toThrow("is a draft, not a final picture.");
  });

  it("counts a draft approved as it is as that idea's pick and final in nextStep, beside a normal high final (Devin Review)", async () => {
    const { env, raw, id, ideas } = await withConcepts();
    const ids = [ideas[0]!.id, ideas[1]!.id, ideas[2]!.id];
    await run(env, "ideas_pick", { batchId: id, ids });
    const keys = ids.map((x, i) => {
      const r = `d0000000-0000-4000-8000-00000000000${i}`;
      addDraft(raw, id, r, x);
      return `renders/${r}/0.jpg`;
    });
    await batch.ideasUpdate(env, ids.map((x) => ({ id: x, finalPrompt: "Keep this photograph exactly." })));
    await batch.batchUpdate(env, { id, status: "board" });
    expect((await batch.batchGet(env, id)).nextStep).toBe("owner_pick");
    const approve = (key: string) => batch.batchUpdate(env, { id, ownerVerdicts: [{ stage: "final", mark: "approve", key, ownerSaid: "keep this as it is" }] });
    await approve(keys[0]!);
    await approve(keys[1]!);
    expect((await batch.batchGet(env, id)).nextStep).toBe("owner_pick");    // idea 3 still waits for him
    await batch.picksSave(env, id, [{ key: keys[2]! }]);
    expect((await batch.batchGet(env, id)).nextStep).toBe("finals");        // idea 3 gets its high final; ideas 1 and 2 need none
    await approve(keys[2]!);
    expect((await batch.batchGet(env, id)).nextStep).toBe("finish");
    // A later fix on an approved draft takes it back.
    await batch.batchUpdate(env, { id, ownerVerdicts: [{ stage: "final", mark: "fix", key: keys[2]!, ownerSaid: "the fingers look weird" }] });
    expect((await batch.batchGet(env, id)).nextStep).toBe("finals");
  });

  it("ends an as-is approval when he passes on that draft, and waits for a high final he asked for later (Devin Review)", async () => {
    const { env, raw, id, ideas } = await withConcepts();
    const ids = [ideas[0]!.id, ideas[1]!.id, ideas[2]!.id];
    await run(env, "ideas_pick", { batchId: id, ids });
    const keys = ids.map((x, i) => {
      const r = `d0000000-0000-4000-8000-00000000001${i}`;
      addDraft(raw, id, r, x, `2026-11-28T0${i}:00:00.000Z`);
      return `renders/${r}/0.jpg`;
    });
    await batch.ideasUpdate(env, ids.map((x) => ({ id: x, finalPrompt: "Keep this photograph exactly." })));
    await batch.batchUpdate(env, { id, status: "board" });
    const verdict = (v: batch.OwnerVerdict) => batch.batchUpdate(env, { id, ownerVerdicts: [v] });
    for (const key of keys) await verdict({ stage: "final", mark: "approve", key, ownerSaid: "keep this as it is" });
    expect((await batch.batchGet(env, id)).nextStep).toBe("finish");
    // He passes on draft 1 after all: the approval of that draft no longer stands, and its new draft needs his verdict.
    await verdict({ stage: "draft", mark: "pass", ideaId: ids[0]!, ownerSaid: "actually no, the board is a distraction" });
    expect((await batch.batchGet(env, id)).nextStep).toBe("pictures");
    addDraft(raw, id, "d0000000-0000-4000-8000-000000000020", ids[0]!, "2099-01-01T00:00:00.000Z");
    expect((await batch.batchGet(env, id)).nextStep).toBe("owner_pick");
    // A high final he asked for (for a pack) on approved draft 2: the step waits for it until it is done.
    await batch.picksSave(env, id, [{ key: keys[1]! }]);
    const pick = raw.prepare("SELECT render_key FROM picks WHERE idea_id = ?").get(ids[1]!) as { render_key: string };
    raw.prepare(
      `INSERT INTO renders (id, batch, idea, kind, status, prompt, refs, width, height, quality, num_images, usd_est, created_at, updated_at)
       VALUES ('f1', ?, ?, 'final', 'queued', 'p', '[]', 1536, 1920, 'high', 1, 0.07, '2099-01-02T00:00:00.000Z', '2099-01-02T00:00:00.000Z')`,
    ).run(id, ids[1]!);
    expect(pick.render_key).toBe(keys[1]);
    await verdict({ stage: "final", mark: "approve", key: "renders/d0000000-0000-4000-8000-000000000020/0.jpg", ownerSaid: "ok this one" });
    expect((await batch.batchGet(env, id)).nextStep).toBe("finals");
  });

  it("counts a draft he approves again after a pass, and opens a done batch again for a high final he asks for (Devin Review)", async () => {
    const { env, raw, id, ideas } = await withConcepts();
    const ids = [ideas[0]!.id, ideas[1]!.id, ideas[2]!.id];
    await run(env, "ideas_pick", { batchId: id, ids });
    const keys = ids.map((x, i) => {
      const r = `d0000000-0000-4000-8000-00000000003${i}`;
      addDraft(raw, id, r, x, `2026-11-28T0${i}:00:00.000Z`);
      return `renders/${r}/0.jpg`;
    });
    await batch.ideasUpdate(env, ids.map((x) => ({ id: x, finalPrompt: "Keep this photograph exactly." })));
    await batch.batchUpdate(env, { id, status: "board" });
    const verdict = (v: batch.OwnerVerdict) => batch.batchUpdate(env, { id, ownerVerdicts: [v] });
    for (const key of keys) await verdict({ stage: "final", mark: "approve", key, ownerSaid: "keep this as it is" });
    await verdict({ stage: "draft", mark: "pass", ideaId: ids[0]!, ownerSaid: "no, the board is a distraction" });
    addDraft(raw, id, "d0000000-0000-4000-8000-000000000040", ids[0]!, "2099-01-01T00:00:00.000Z");
    expect((await batch.batchGet(env, id)).nextStep).toBe("owner_pick");
    // He compares the new draft with the old one and keeps the old one: a new approval, saved after the pass, counts.
    await verdict({ stage: "final", mark: "approve", key: keys[0]!, ownerSaid: "keep the first one after all" });
    raw.prepare("UPDATE verdicts SET created_at = '2099-06-01T00:00:00.000Z' WHERE rowid = (SELECT max(rowid) FROM verdicts)").run();
    expect((await batch.batchGet(env, id)).nextStep).toBe("finish");
    await batch.batchUpdate(env, { id, status: "done" });
    expect((await batch.batchGet(env, id)).nextStep).toBe("done");
    // Later he asks for a pack with draft 2: its high final opens the batch again, and the logo comes before 'done'.
    await batch.picksSave(env, id, [{ key: keys[1]! }]);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ request_id: "q1", status_url: "https://queue.fal.run/s", response_url: "https://queue.fal.run/r" })));
    await batch.finalRender(env, id, keys[1]!);
    expect((await batch.batchGet(env, id)) as { status: string; nextStep: string }).toMatchObject({ status: "finals", nextStep: "finals" });
    raw.prepare("UPDATE renders SET status = 'done', image_keys = '[\"renders/f/0.jpg\"]' WHERE kind = 'final'").run();
    expect((await batch.batchGet(env, id)).nextStep).toBe("finish");
  });

  it("needs no new picture when he approves a passed draft again before its replacement, also in the same save (Devin Review)", async () => {
    const { env, raw, id, ideas } = await withConcepts();
    const ids = [ideas[0]!.id, ideas[1]!.id, ideas[2]!.id];
    await run(env, "ideas_pick", { batchId: id, ids });
    const keys = ids.map((x, i) => {
      const r = `d0000000-0000-4000-8000-00000000005${i}`;
      addDraft(raw, id, r, x, `2026-11-28T0${i}:00:00.000Z`);
      return `renders/${r}/0.jpg`;
    });
    await batch.ideasUpdate(env, ids.map((x) => ({ id: x, finalPrompt: "Keep this photograph exactly." })));
    await batch.batchUpdate(env, { id, status: "board" });
    for (const key of keys.slice(1)) await batch.batchUpdate(env, { id, ownerVerdicts: [{ stage: "final", mark: "approve", key, ownerSaid: "keep this as it is" }] });
    // One save: a pass on idea 1, then an approval of its draft. The two rows share one time; the row order decides.
    await batch.batchUpdate(env, { id, ownerVerdicts: [
      { stage: "draft", mark: "pass", ideaId: ids[0]!, ownerSaid: "no" },
      { stage: "final", mark: "approve", key: keys[0]!, ownerSaid: "wait, keep it as it is" },
    ] });
    const times = raw.prepare("SELECT DISTINCT created_at FROM verdicts WHERE idea_id = ?").all(ids[0]!);
    expect(times).toHaveLength(1);
    expect((await batch.batchGet(env, id)).nextStep).toBe("finish");
    // The other order in one save: the pass is the newer word, so a new picture is needed.
    await batch.batchUpdate(env, { id, ownerVerdicts: [
      { stage: "final", mark: "approve", key: keys[0]!, ownerSaid: "keep it" },
      { stage: "draft", mark: "pass", ideaId: ids[0]!, ownerSaid: "no, after all" },
    ] });
    expect((await batch.batchGet(env, id)).nextStep).toBe("pictures");
    // One save: pass, approve, pass, fix. The fix withdraws the second pass, so the first pass stands and the approval after it counts.
    await batch.batchUpdate(env, { id, ownerVerdicts: [
      { stage: "draft", mark: "pass", ideaId: ids[0]!, ownerSaid: "no" },
      { stage: "final", mark: "approve", key: keys[0]!, ownerSaid: "keep it" },
      { stage: "draft", mark: "pass", ideaId: ids[0]!, ownerSaid: "no" },
      { stage: "draft", mark: "fix", ideaId: ids[0]!, ownerSaid: "that pass was a mistake" },
    ] });
    expect((await batch.batchGet(env, id)).nextStep).toBe("finish");
  });

  it("adds one line to the notes with notesAdd and keeps the rest", async () => {
    const { env, id } = await withConcepts();
    await run(env, "batch_update", { id, notes: "ANGLE SHEET: A, B." });
    await run(env, "batch_update", { id, notesAdd: "ROUND 1: three drafts." });
    await run(env, "batch_update", { id, notesAdd: "ROUND 2: two drafts." });
    expect((await batch.batchGet(env, id)).notes).toMatch(/^Engine 1 \(wild\) started by the owner .+\nANGLE SHEET: A, B\.\nROUND 1: three drafts\.\nROUND 2: two drafts\.$/);
    await expect(run(env, "batch_update", { id, notes: "x", notesAdd: "y" })).rejects.toThrow("not both");
    for (let i = 0; i < 5; i++) await run(env, "batch_update", { id, notesAdd: "n".repeat(1990) });
    await expect(run(env, "batch_update", { id, notesAdd: "n".repeat(1990) })).rejects.toThrow(`would pass ${batch.MAX_NOTES} characters`);
    // The whole field with the owner's start line put back must fit too.
    await expect(run(env, "batch_update", { id, notes: "n".repeat(batch.MAX_NOTES) })).rejects.toThrow("with the owner's start line would pass");
  });

  it("serves the new engine 1 rules and names them in the wild and final prompts", () => {
    const rules = houseRules("critic").rules;
    for (const t of ["WI11: First glance, no lore", "WI12: A brand photo whose food stands on a board", "WI13: Depth comes from the lock",
      "WI14: Real scene, real pixels", "WI15: People and depth order", "WI16: A screen in the picture", "WI17: Every draft and final prompt says",
      "WI18: A draft can be the finished picture"]) expect(rules).toContain(t);
    expect(rules).toContain("unless WI18 calls for a high final");
    const text = (name: string, args: Record<string, string>) => {
      const out = promptGet(name, args);
      if (typeof out === "string") throw new Error(out);
      return out.messages[0]!.content.text;
    };
    const wild = text("wild", { brand: "duriandelivery", batchId: "6dbef700-a167-4bc0-8be7-bdd76be7a52d" });
    for (const t of ["cutout-scene", "scripts/patch_merge.py", "keep the exact composition; the top fifth stays plain", "is the final as it is (WI18)"]) expect(wild).toContain(t);
    const final = text("final", { batchId: "6dbef700-a167-4bc0-8be7-bdd76be7a52d" });
    expect(final).toContain("a chosen draft is the final as it is (WI18)");
  });

  it("serves the Intact batch lessons as WI19 to WI28 and names them in the wild and final prompts (owner, 30-11-2026)", () => {
    const rules = houseRules("writer").rules;
    for (const t of ["WI19: Measure the product in every draft and final", "WI20: The product is the hero", "WI21: Water obeys physics",
      "WI22: The scene's medium shows on everything", "WI23: A dark product needs a mid-tone backdrop", "WI24: Each concept has a reason",
      "WI25: Before a full redo", "WI26: Number the drafts", "WI27: Discards for the writer and the critic", "WI28: Drafts of more concepts",
      "scripts/lock_measure.py", "more concepts when he asks, WI28", "gives the logo under APCA Lc 40"]) expect(rules).toContain(t);
    const text = (name: string, args: Record<string, string>) => {
      const out = promptGet(name, args);
      if (typeof out === "string") throw new Error(out);
      return out.messages[0]!.content.text;
    };
    const wild = text("wild", { brand: "intact", batchId: "e9da9734-b8aa-4495-af6b-5c2371273e30" });
    for (const t of ["(WI24)", "(WI27)", "scripts/lock_measure.py", "(WI20)", "(WI21)", "(WI22)", "(WI23)", "never with the concept's number", "(WI25)", "(WI28)"])
      expect(wild).toContain(t);
    const final = text("final", { batchId: "e9da9734-b8aa-4495-af6b-5c2371273e30" });
    for (const t of ["scripts/lock_measure.py (WI19)", "for mood as well as edges"]) expect(final).toContain(t);
  });

  it("serves the Dr. Ora batch lessons as WI29 to WI32 and names them in the wild and final prompts (owner, 30-11-2026)", () => {
    const rules = houseRules("writer").rules;
    for (const t of ["scripts/detail_merge.py", "scripts/print_patch.py", "scripts/paper_clean.py", "scripts/tone_match.py",
      "Never smooth a whole face", "Never reprint a whole face from a shop packshot", "from the real logo's own alpha"]) expect(rules).toContain(t);
    const text = (name: string, args: Record<string, string>) => {
      const out = promptGet(name, args);
      if (typeof out === "string") throw new Error(out);
      return out.messages[0]!.content.text;
    };
    const wild = text("wild", { brand: "drora", batchId: "b0c7ee31-88a8-4aff-ab33-a152e0a53920" });
    for (const t of ["scripts/tone_match.py (WI32)", "scripts/print_patch.py (WI30)", "(WI31)", "made from the real logo's alpha"]) expect(wild).toContain(t);
    const final = text("final", { batchId: "b0c7ee31-88a8-4aff-ab33-a152e0a53920" });
    for (const t of ["scripts/detail_merge.py first, WI29", "scripts/print_patch.py (WI30)", "scripts/paper_clean.py (WI31)",
      "engine 1: no product_lock.py reprint of a whole face"]) expect(final).toContain(t);
    // Engines 2 and 3 keep the reprint of a flat printed face in step 6.
    expect(final).toContain("for a flat printed face that looks at the camera put the real print back with scripts/product_lock.py reprint");
  });
});
