import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  enforceProcessingPolicy,
  type ClassifiedDocumentType,
  type DocumentClassification,
} from "@/server/ai/classify-document";
import type { AppContext } from "@/server/domain/service";
import { processVisitDocumentBatch } from "@/server/domain/document-processing";
import { dispatch } from "@/server/http/router";
import { readMemoryMailbox, clearMemoryMailbox } from "@/server/email/delivery";
import {
  api,
  createTestContext,
  origin,
  register,
  resetData,
  saveProfile,
  selfPatient,
} from "./support";

let ctx: AppContext;
let closeDatabase: () => Promise<void>;

beforeAll(async () => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL: "pglite:memory",
    BETTER_AUTH_SECRET: "test-secret-must-be-at-least-32-chars",
    BETTER_AUTH_URL: origin,
    EMAIL_DELIVERY: "memory",
  });
  delete process.env.OPENROUTER_API_KEY;
  const harness = await createTestContext();
  ctx = harness.ctx;
  closeDatabase = harness.close;
});

beforeEach(async () => {
  await resetData(ctx);
  clearMemoryMailbox();
  ctx.classifyDocument = undefined;
  ctx.extractClaim = undefined;
});

afterAll(async () => {
  await closeDatabase();
});

async function completeSelf(email: string) {
  const created = await register(ctx, email);
  const slug = email.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 40);
  await saveProfile(ctx, created.cookie, "Avery Quinn", "self");
  const family = await api(ctx, "/api/onboarding/family", {
    method: "POST",
    cookie: created.cookie,
    idempotencyKey: `family-${slug}`,
    body: { patients: [selfPatient(`self-${slug}`)] },
  });
  await api(ctx, "/api/onboarding/coverage", {
    method: "POST",
    cookie: created.cookie,
    idempotencyKey: `coverage-${slug}`,
    body: { skip: true },
  });
  await api(ctx, "/api/onboarding/review", {
    method: "POST",
    cookie: created.cookie,
    idempotencyKey: `review-${slug}`,
    body: {},
  });
  return { cookie: created.cookie, patientId: family.data.onboarding.patients[0].id as string };
}

describe("visit document auto-classify", () => {
  it("stores mixed uploads as classifying without a kind, then sorts them offline", async () => {
    const account = await completeSelf("docs-auto@example.com");
    const created = await api(ctx, "/api/visits", {
      method: "POST",
      cookie: account.cookie,
      idempotencyKey: "visit-docs-auto",
      body: { patientId: account.patientId, visitDate: "2026-10-03", provider: "Harbor Clinic" },
    });
    const form = new FormData();
    form.append("file", new File([new Uint8Array([37, 80, 68, 70, 45, 49])], "harbor-bill.pdf", { type: "application/pdf" }));
    form.append("file", new File([new Uint8Array([37, 80, 68, 70, 45, 50])], "harbor-eob.pdf", { type: "application/pdf" }));
    const uploaded = await dispatch(
      new Request(`${origin}/api/visits/${created.data.visit.id}/documents`, {
        method: "POST",
        headers: { origin, cookie: account.cookie },
        body: form,
      }),
      ctx,
    );
    expect(uploaded.status).toBe(201);
    const body = await uploaded.json();
    expect(body.processing).toBe(true);
    expect(body.pendingDocumentIds).toHaveLength(2);
    expect(body.documents.every((file: { kind: string; status: string }) => file.kind === "unclassified" && file.status === "classifying")).toBe(
      true,
    );

    const typesByName = new Map<string, ClassifiedDocumentType>([
      ["harbor-bill.pdf", "bill"],
      ["harbor-eob.pdf", "eob"],
    ]);
    ctx.classifyDocument = async (input) => classification({ document_type: typesByName.get(input.filename) ?? "other" });
    ctx.extractClaim = async () => ({
      patientName: "Avery Quinn",
      providerName: "Harbor Clinic",
      visitDate: "2026-10-03",
      claimNumber: null,
      accountNumber: null,
      documentKind: "bill",
      serviceLines: [],
      totals: { billedAmountUsd: null, planPaidUsd: null, memberResponsibilityUsd: null, statementBalanceUsd: null },
    });

    const me = await api(ctx, "/api/me", { cookie: account.cookie });
    await processVisitDocumentBatch(ctx, {
      visitId: created.data.visit.id,
      documentIds: body.pendingDocumentIds,
      actorUserId: me.data.user.id as string,
    });

    const opened = await api(ctx, `/api/visits/${created.data.visit.id}`, { cookie: account.cookie });
    expect(
      opened.data.documents.map((file: { kind: string; filename: string; status: string }) => `${file.kind}:${file.filename}:${file.status}`),
    ).toEqual(["bill:harbor-bill.pdf:stored", "eob:harbor-eob.pdf:stored"]);
    expect(readMemoryMailbox().some((message) => message.purpose === "documents_ready")).toBe(true);
  });

  it("routes revised, unsupported, and uncertain documents without parsing them as claims", async () => {
    const account = await completeSelf("docs-routing@example.com");
    const created = await api(ctx, "/api/visits", {
      method: "POST",
      cookie: account.cookie,
      idempotencyKey: "visit-docs-routing",
      body: { patientId: account.patientId, visitDate: "2026-10-03", provider: "Harbor Clinic" },
    });
    const form = new FormData();
    for (const [index, name] of ["corrected.pdf", "denial-letter.pdf", "blurry.pdf"].entries()) {
      form.append("file", new File([new Uint8Array([37, 80, 68, 70, 45, 60 + index])], name, { type: "application/pdf" }));
    }
    const uploaded = await dispatch(
      new Request(`${origin}/api/visits/${created.data.visit.id}/documents`, {
        method: "POST",
        headers: { origin, cookie: account.cookie },
        body: form,
      }),
      ctx,
    );
    const body = await uploaded.json();

    const byName: Record<string, Partial<DocumentClassification>> = {
      "corrected.pdf": { document_type: "bill", revision_state: "revised" },
      "denial-letter.pdf": { document_type: "correspondence", revision_state: "not_applicable" },
      // Model claims "supported", but its own confidence is below the 0.80 bar.
      "blurry.pdf": { document_type: "eob", confidence: 0.62 },
    };
    ctx.classifyDocument = async (input) => classification(byName[input.filename]);
    const extracted: string[] = [];
    ctx.extractClaim = async (input) => {
      extracted.push(input.filename);
      return {
        patientName: null,
        providerName: null,
        visitDate: null,
        claimNumber: null,
        accountNumber: null,
        documentKind: "bill",
        serviceLines: [],
        totals: { billedAmountUsd: null, planPaidUsd: null, memberResponsibilityUsd: null, statementBalanceUsd: null },
      };
    };

    const me = await api(ctx, "/api/me", { cookie: account.cookie });
    await processVisitDocumentBatch(ctx, {
      visitId: created.data.visit.id,
      documentIds: body.pendingDocumentIds,
      actorUserId: me.data.user.id as string,
    });

    const opened = await api(ctx, `/api/visits/${created.data.visit.id}`, { cookie: account.cookie });
    const states = Object.fromEntries(
      opened.data.documents.map((file: { kind: string; filename: string; status: string }) => [file.filename, `${file.kind}:${file.status}`]),
    );
    expect(states).toEqual({
      "corrected.pdf": "adjusted_bill:stored",
      "denial-letter.pdf": "other:stored",
      "blurry.pdf": "eob:needs_review",
    });
    expect(extracted).toEqual(["corrected.pdf"]);
  });
});

describe("enforceProcessingPolicy", () => {
  it("never lets the model mark an unreadable, mixed, or low-confidence document as supported", () => {
    const cases: Array<Partial<DocumentClassification>> = [
      { confidence: 0.79 },
      { classification_status: "mixed" },
      { classification_status: "ambiguous" },
      { document_quality: { readability: "partially_readable", completeness: "complete" } },
      { document_quality: { readability: "readable", completeness: "incomplete" } },
      { document_type: "unknown" },
    ];
    for (const overrides of cases) {
      const result = enforceProcessingPolicy(classification(overrides));
      expect(result.processing_status).toBe("requires_review");
      expect(result.reason_codes).not.toContain("supported_document");
    }
  });

  it("marks reliably classified non-billing documents unsupported, not failed", () => {
    const result = enforceProcessingPolicy(classification({ document_type: "coverage_document", processing_status: "supported" }));
    expect(result.processing_status).toBe("unsupported");
    expect(result.reason_codes).toEqual(["unsupported_document_type"]);
  });

  it("keeps a clean bill, EOB, or receipt supported", () => {
    for (const document_type of ["bill", "eob", "receipt"] as const) {
      const result = enforceProcessingPolicy(classification({ document_type }));
      expect(result.processing_status).toBe("supported");
      expect(result.reason_codes).toEqual(["supported_document"]);
    }
  });
});

function classification(overrides: Partial<DocumentClassification> = {}): DocumentClassification {
  return {
    document_type: "bill",
    revision_state: "unknown",
    classification_status: "classified",
    document_quality: { readability: "readable", completeness: "complete" },
    confidence: 0.92,
    alternative_types: [],
    evidence: ["Fixture evidence."],
    processing_status: "supported",
    reason_codes: [],
    rationale: "Fixture classification.",
    ...overrides,
  };
}
