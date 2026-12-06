import { z } from "zod";
import { HttpError } from "../http/errors";
import { DOCUMENT_KINDS, type DocumentKind } from "../domain/validation";
import { fileContentPart, openRouterChat, openRouterModels, openRouterPrivacy, parseJsonObject } from "./openrouter";

const CLASSIFIABLE = DOCUMENT_KINDS.map((item) => item.value) as [DocumentKind, ...DocumentKind[]];

const classificationSchema = z.object({
  kind: z.enum(CLASSIFIABLE),
  confidence: z.number().min(0).max(1),
  rationale: z.string().trim().min(1).max(240),
});

export type DocumentClassification = z.infer<typeof classificationSchema>;

export type ClassifyDocumentRequest = {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
};

const KIND_CRITERIA: Record<DocumentKind, string> = {
  bill: "A provider bill, invoice, or patient statement asking the member to pay a balance.",
  adjusted_bill: "A corrected, revised, or adjusted bill that replaces an earlier statement for the same account.",
  eob: "An insurer explanation of benefits (EOB) or remittance showing plan payment and member responsibility.",
  receipt: "A payment receipt or proof of payment for a medical charge.",
  other: "A visit summary, referral, clinical note, or any care document that is not a bill, adjusted bill, EOB, or receipt.",
};

export async function classifyVisitDocument(input: ClassifyDocumentRequest): Promise<DocumentClassification> {
  const { text } = await openRouterChat({
    model: openRouterModels().classify,
    provider: openRouterPrivacy,
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "visit_document_kind",
        strict: true,
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["kind", "confidence", "rationale"],
          properties: {
            kind: { type: "string", enum: CLASSIFIABLE },
            confidence: { type: "number" },
            rationale: { type: "string" },
          },
        },
      },
    },
    messages: [
      {
        role: "system",
        content: [
          "You classify one household care document for CareUnfold.",
          "Choose exactly one kind: bill, adjusted_bill, eob, receipt, or other.",
          "Use the filename only as a weak hint. Prefer what the document shows.",
          "Do not invent claim amounts. Do not give billing advice.",
          "confidence is 0 to 1. rationale is one short sentence.",
          ...Object.entries(KIND_CRITERIA).map(([kind, detail]) => `${kind}: ${detail}`),
        ].join(" "),
      },
      {
        role: "user",
        content: [
          { type: "text", text: `Filename: ${input.filename}` },
          fileContentPart(input.filename, input.mimeType, input.bytes),
        ],
      },
    ],
  });
  const parsed = classificationSchema.safeParse(parseJsonObject(text));
  if (!parsed.success) {
    throw new HttpError(502, "classify_failed", "The document could not be classified. Nothing was changed.");
  }
  return parsed.data;
}
