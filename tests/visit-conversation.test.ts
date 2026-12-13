import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AppContext } from "@/server/domain/service";
import { dispatch } from "@/server/http/router";
import { composeConversationTurn, visitConversationOpener } from "@/server/ai/visit-conversation";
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
  ctx.classifyIssue = undefined;
  ctx.extractClaim = undefined;
  ctx.investigateBilling = undefined;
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

describe("visit conversation", () => {
  it("opens a visit-scoped thread without treating the opener as a visit fact", async () => {
    const account = await completeSelf("visit-chat-open@example.com");
    const created = await api(ctx, "/api/visits", {
      method: "POST",
      cookie: account.cookie,
      idempotencyKey: "visit-chat-open",
      body: { patientId: account.patientId, visitDate: "2026-09-14", provider: "Cedar Medical" },
    });
    const opened = await api(ctx, `/api/visits/${created.data.visit.id}/conversation`, { cookie: account.cookie });
    expect(opened.status).toBe(200);
    expect(opened.data.persisted).toBe(false);
    expect(opened.data.conversation.scope.label).toContain("Avery Quinn");
    expect(opened.data.conversation.scope.label).toContain("September 14");
    expect(opened.data.conversation.identity).toContain("Ally");
    expect(opened.data.conversation.opener).toContain("I don’t have a bill or EOB on file yet");
    expect(opened.data.conversation.messages).toEqual([]);
    const visit = await api(ctx, `/api/visits/${created.data.visit.id}`, { cookie: account.cookie });
    expect(visit.data.visit.reason).toBeNull();
  });

  it("saves the thread, cites documents, and does not write findings onto the visit", async () => {
    const account = await completeSelf("visit-chat-ask@example.com");
    const created = await api(ctx, "/api/visits", {
      method: "POST",
      cookie: account.cookie,
      idempotencyKey: "visit-chat-ask",
      body: { patientId: account.patientId, visitDate: "2026-09-14", provider: "Cedar Medical" },
    });
    const form = new FormData();
    form.set("kind", "bill");
    form.set("file", new File([new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52])], "facility-statement.pdf", { type: "application/pdf" }));
    await dispatch(
      new Request(`${origin}/api/visits/${created.data.visit.id}/documents`, {
        method: "POST",
        headers: { origin, cookie: account.cookie },
        body: form,
      }),
      ctx,
    );
    ctx.classifyIssue = async () => ({
      issue: "explain_charge",
      confidence: 0.96,
      probabilities: { explain_charge: 0.96, payment_missing: 0.02, track_correction: 0.01, other: 0.01 },
      needsDocument: 0.9,
      uncertain: false,
      route: "investigate",
    });
    ctx.extractClaim = async () => ({
      patientName: "Avery Quinn",
      providerName: "Cedar Medical",
      visitDate: "2026-09-14",
      claimNumber: "CL-200",
      accountNumber: "A-9",
      documentKind: "bill",
      serviceLines: [],
      totals: { billedAmountUsd: "1600.00", planPaidUsd: null, memberResponsibilityUsd: "1300.00", statementBalanceUsd: "1300.00" },
    });
    ctx.investigateBilling = async (input) => {
      expect(input.priorDiscussion).toEqual([]);
      return {
        finding: "insufficient_information",
        explanations: ["The statement includes a $1,300 remaining balance."],
        missingInformation: ["The statement includes your payment line. I don’t have the insurer’s EOB yet."],
        assumptions: [],
        totalsCents: {
          eobResponsibilityCents: null,
          verifiedPatientPaymentsCents: 0,
          supportedRemainingCents: 130000,
          providerStatementBalanceCents: 130000,
          primaryResponsibilityCents: null,
          secondaryPaymentCents: null,
          remainingDeductibleCents: null,
          remainingOopCents: null,
          arithmeticEobNetCents: null,
          refundCents: null,
          netPatientPaymentsCents: null,
          balancesByAccountCents: null,
        },
      };
    };
    const asked = await api(ctx, `/api/visits/${created.data.visit.id}/conversation`, {
      method: "POST",
      cookie: account.cookie,
      body: { request: "Explain this balance." },
    });
    expect(asked.status).toBe(200);
    expect(asked.data.persisted).toBe(false);
    expect(asked.data.conversation.messages).toHaveLength(2);
    const assistant = asked.data.conversation.messages[1];
    expect(assistant.turn.visitFactsChanged).toBe(false);
    expect(assistant.turn.nextAction.kind).toBe("upload_eob");
    expect(assistant.turn.evidence[0].filename).toBe("facility-statement.pdf");
    expect(assistant.turn.sections.map((section: { id: string }) => section.id)).toEqual([
      "intent",
      "documents",
      "mismatch",
      "next",
    ]);
    expect(assistant.content).toContain("What you needed help with");
    expect(assistant.content).toContain("Clear next step");
    expect(assistant.content).toContain("EOB");
    expect(assistant.content).toContain("Avery");
    const visit = await api(ctx, `/api/visits/${created.data.visit.id}`, { cookie: account.cookie });
    expect(visit.data.visit.reason).toBeNull();
    const again = await api(ctx, `/api/visits/${created.data.visit.id}/conversation`, { cookie: account.cookie });
    expect(again.data.conversation.messages).toHaveLength(2);
    expect(again.data.conversation.opener).toContain("$1,300.00 remaining");
    expect(again.data.conversation.opener).toContain("Avery");
  });

  it("lets the member edit the current understanding without changing the visit", async () => {
    const account = await completeSelf("visit-chat-goal@example.com");
    const created = await api(ctx, "/api/visits", {
      method: "POST",
      cookie: account.cookie,
      idempotencyKey: "visit-chat-goal",
      body: { patientId: account.patientId, visitDate: "2026-09-14" },
    });
    await api(ctx, `/api/visits/${created.data.visit.id}/conversation`, { cookie: account.cookie });
    const saved = await api(ctx, `/api/visits/${created.data.visit.id}/conversation/understanding`, {
      method: "POST",
      cookie: account.cookie,
      body: { understanding: "You want to check whether this is a duplicate charge." },
    });
    expect(saved.status).toBe(200);
    expect(saved.data.conversation.understanding).toBe("You want to check whether this is a duplicate charge.");
    const visit = await api(ctx, `/api/visits/${created.data.visit.id}`, { cookie: account.cookie });
    expect(visit.data.visit.reason).toBeNull();
  });
});

describe("visit conversation composition", () => {
  it("asks for an EOB when a statement is present and insurance is not", () => {
    const turn = composeConversationTurn({
      request: "Explain this balance.",
      currentUnderstanding: null,
      documents: [{ id: "doc-1", kind: "bill", filename: "statement.pdf" }],
      classification: {
        issue: "explain_charge",
        confidence: 0.9,
        probabilities: { explain_charge: 0.9, payment_missing: 0.05, track_correction: 0.03, other: 0.02 },
        needsDocument: 0.8,
        uncertain: false,
        route: "investigate",
      },
      investigation: {
        finding: "insufficient_information",
        explanations: ["The statement shows $1,300 remaining."],
        missingInformation: ["I don’t have the insurer’s EOB yet."],
        assumptions: [],
      },
      evidence: [],
      message: null,
      patientName: "Avery Quinn",
    });
    expect(turn.nextAction.kind).toBe("upload_eob");
    expect(turn.visitFactsChanged).toBe(false);
    expect(turn.sections).toHaveLength(4);
    expect(turn.sections[0]?.title).toBe("What you needed help with");
    expect(turn.sections[0]?.body).toContain("Avery");
    expect(turn.sections[1]?.title).toBe("What your documents show");
    expect(turn.sections[1]?.body).toContain("$1,300 remaining");
    expect(turn.sections[2]?.title).toBe("Where things don’t line up");
    expect(turn.sections[3]?.title).toBe("Clear next step");
    expect(turn.sections[3]?.body).toContain("explanation of benefits");
    expect(turn.reply).toContain("What you needed help with");
    expect(visitConversationOpener({
      visitDate: "2026-09-14",
      provider: "Cedar Medical",
      documents: [{ id: "doc-1", kind: "bill", filename: "statement.pdf" }],
      remainingCents: 130000,
      patientName: "Avery Quinn",
    })).toBe("Avery, I found a bill for September 14 showing $1,300.00 remaining. What would you like to check?");
  });
});
