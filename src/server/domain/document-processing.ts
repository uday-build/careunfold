import { and, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import {
  classifyVisitDocument,
  enforceProcessingPolicy,
  storedKindFor,
  type DocumentClassification,
} from "../ai/classify-document";
import { extractClaimEvidence } from "../ai/extract-claim";
import { uploadedDocument, user, visit, visitConversation, visitConversationMessage } from "../db/schema";
import { DOCUMENT_KINDS, PENDING_DOCUMENT_KIND } from "./validation";
import type { AppContext } from "./service";

type ProcessedDocument = {
  filename: string;
  kind: string;
  ok: boolean;
  processingStatus?: DocumentClassification["processing_status"];
};

export async function processVisitDocumentBatch(
  ctx: AppContext,
  input: {
    visitId: string;
    documentIds: string[];
    actorUserId: string;
  },
) {
  if (input.documentIds.length === 0) return;
  const results: ProcessedDocument[] = [];
  for (const documentId of input.documentIds) {
    results.push(await processOneDocument(ctx, input.visitId, documentId));
  }
  await notifyDocumentsReady(ctx, {
    visitId: input.visitId,
    actorUserId: input.actorUserId,
    results,
  });
}

async function processOneDocument(ctx: AppContext, visitId: string, documentId: string): Promise<ProcessedDocument> {
  const [row] = await ctx.db.select().from(uploadedDocument).where(eq(uploadedDocument.id, documentId)).limit(1);
  if (!row || row.status !== "classifying") {
    return { filename: row?.originalFilename ?? documentId, kind: row?.kind ?? PENDING_DOCUMENT_KIND, ok: false };
  }
  const stored = await ctx.storage.get(row.storagePath);
  if (!stored) {
    await markFailed(ctx, documentId, "The uploaded file could not be read for classification.");
    return { filename: row.originalFilename, kind: row.kind, ok: false };
  }
  try {
    const classified = enforceProcessingPolicy(
      await (ctx.classifyDocument ?? classifyVisitDocument)({
        filename: row.originalFilename,
        mimeType: row.mimeType,
        bytes: stored.bytes,
      }),
    );
    const kind = storedKindFor(classified);
    // Best-effort parse for supported docs so Ally later has cleaner evidence; failures stay classified.
    if (classified.processing_status === "supported") {
      try {
        await (ctx.extractClaim ?? extractClaimEvidence)({
          filename: row.originalFilename,
          mimeType: row.mimeType,
          bytes: stored.bytes,
          kind,
          revisionState: classified.revision_state,
        });
      } catch {
        // Classification still stands if extraction fails.
      }
    }
    await ctx.db
      .update(uploadedDocument)
      .set({
        kind,
        status: classified.processing_status === "requires_review" ? "needs_review" : "stored",
        updatedAt: ctx.now(),
      })
      .where(and(eq(uploadedDocument.id, documentId), eq(uploadedDocument.status, "classifying")));
    return { filename: row.originalFilename, kind, ok: true, processingStatus: classified.processing_status };
  } catch {
    await markFailed(ctx, documentId, "CareUnfold could not classify this file yet. You can still open Ally and ask about the visit.");
    return { filename: row.originalFilename, kind: row.kind, ok: false };
  }
}

async function markFailed(ctx: AppContext, documentId: string, note: string) {
  const [row] = await ctx.db.select().from(uploadedDocument).where(eq(uploadedDocument.id, documentId)).limit(1);
  await ctx.db
    .update(uploadedDocument)
    .set({
      status: "classify_failed",
      kind: PENDING_DOCUMENT_KIND,
      memberNote: [row?.memberNote, note].filter(Boolean).join(" ").trim().slice(0, 500) || note,
      updatedAt: ctx.now(),
    })
    .where(eq(uploadedDocument.id, documentId));
}

async function notifyDocumentsReady(
  ctx: AppContext,
  input: {
    visitId: string;
    actorUserId: string;
    results: ProcessedDocument[];
  },
) {
  const [visitRow] = await ctx.db.select().from(visit).where(eq(visit.id, input.visitId)).limit(1);
  const [account] = await ctx.db.select().from(user).where(eq(user.id, input.actorUserId)).limit(1);
  if (!visitRow || !account) return;

  const okCount = input.results.filter((row) => row.ok && row.processingStatus !== "requires_review").length;
  const failedCount = input.results.length - okCount;
  const lines = input.results.map((row) => {
    if (!row.ok) return `• ${row.filename} → still needs a manual type`;
    if (row.processingStatus === "requires_review") return `• ${row.filename} → needs a closer look`;
    if (row.processingStatus === "unsupported") return `• ${row.filename} → ${kindLabel(row.kind)} (kept, not used to check amounts)`;
    return `• ${row.filename} → ${kindLabel(row.kind)}`;
  });
  const summary =
    failedCount === 0
      ? `CareUnfold finished sorting ${okCount} document${okCount === 1 ? "" : "s"} for this visit.`
      : `CareUnfold finished sorting documents for this visit (${okCount} classified, ${failedCount} need a closer look).`;
  const body = `${summary}\n\n${lines.join("\n")}\n\nOpen the visit to review them, then ask Ally if you want help with the amounts.`;

  await ctx.email.send({
    to: account.email,
    subject: "Your visit documents are ready",
    text: body,
    purpose: "documents_ready",
  });

  const [thread] = await ctx.db
    .select()
    .from(visitConversation)
    .where(and(eq(visitConversation.visitId, visitRow.id), eq(visitConversation.createdByUserId, input.actorUserId)))
    .limit(1);
  if (!thread) return;
  await ctx.db.insert(visitConversationMessage).values({
    id: randomUUID(),
    conversationId: thread.id,
    role: "assistant",
    content: body,
    payload: {
      reply: body,
      sections: [
        { id: "intent", title: "What happened", body: summary },
        { id: "documents", title: "Document types", body: lines.join("\n") },
        {
          id: "next",
          title: "Clear next step",
          body: "Review the Documents list on this visit, then ask Ally about a balance or payment if you want help checking the amounts.",
        },
      ],
      understanding: thread.currentUnderstanding,
      evidence: [],
      assessment: { finding: null, matches: [], conflicts: [], unknowns: [] },
      nextAction: { kind: "none", label: "No document action is needed right now", href: null },
      remainingCents: null,
      visitFactsChanged: false,
    },
    createdAt: ctx.now(),
  });
}

function kindLabel(kind: string) {
  if (kind === PENDING_DOCUMENT_KIND) return "Unclassified";
  return DOCUMENT_KINDS.find((item) => item.value === kind)?.label ?? kind;
}
