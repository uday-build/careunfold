import { z } from "zod";
import { HttpError } from "../http/errors";
import { CLAIM_EXTRACTION_PROMPT } from "./claim-extraction-prompt";
import { fileContentPart, openRouterChat, openRouterModels, openRouterPrivacy, parseJsonObject } from "./openrouter";

const money = z.string().trim().nullable();

export const extractedClaimSchema = z.object({
  patientName: z.string().trim().nullable(),
  providerName: z.string().trim().nullable(),
  visitDate: z.string().trim().nullable(),
  claimNumber: z.string().trim().nullable(),
  accountNumber: z.string().trim().nullable(),
  documentKind: z.enum(["bill", "adjusted_bill", "eob", "receipt", "other"]).nullable(),
  serviceLines: z
    .array(
      z.object({
        description: z.string().trim().nullable(),
        serviceDate: z.string().trim().nullable(),
        billedAmountUsd: money,
        allowedAmountUsd: money,
        planPaidUsd: money,
        memberResponsibilityUsd: money,
      }),
    )
    .nullable(),
  totals: z
    .object({
      billedAmountUsd: money,
      planPaidUsd: money,
      memberResponsibilityUsd: money,
      amountPaidUsd: money.optional(),
      statementBalanceUsd: money.optional(),
    })
    .nullable(),
});

export type ExtractedClaimFields = z.infer<typeof extractedClaimSchema>;

export type ClaimExtractRequest = {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  kind?: string;
  revisionState?: string;
};

/** Translates CareUnfold's stored document kind into the classifier vocabulary the extraction prompt expects. */
export function upstreamClassification(kind: string | undefined, revisionState: string | undefined) {
  if (kind === "adjusted_bill") return { documentType: "bill", revisionState: "revised" };
  if (kind === "bill" || kind === "eob" || kind === "receipt") return { documentType: kind, revisionState: revisionState ?? "unknown" };
  return { documentType: kind ?? "unknown", revisionState: revisionState ?? "unknown" };
}

// The prompt's field vocabulary is richer than this schema; these notes pin where each concept lands.
function extractionRequestText(input: ClaimExtractRequest) {
  const upstream = upstreamClassification(input.kind, input.revisionState);
  return [
    "Upstream classification:",
    `- document_type: ${upstream.documentType}`,
    `- revision_state: ${upstream.revisionState}`,
    "",
    "Output schema notes:",
    "- planPaidUsd holds insurancePaidUsd: the amount explicitly paid by the insurer or health plan.",
    "- visitDate is the service date (or service period start date), never the statement, processing, or payment date.",
    "- accountNumber is the provider account number.",
    '- documentKind echoes the supplied classification: "adjusted_bill" for a revised bill, otherwise the supplied document_type.',
    "- totals hold document-level amounts as printed; serviceLines hold only explicitly printed service lines with their own amounts.",
    "- statementBalanceUsd comes only from a provider statement, never from an EOB. amountPaidUsd comes only from a completed payment.",
    "- Concepts the prompt defines that this schema has no field for are out of scope for this output; do not add fields.",
  ].join("\n");
}

export async function extractClaimEvidence(input: ClaimExtractRequest): Promise<ExtractedClaimFields> {
    const { text } = await openRouterChat({
    model: openRouterModels().extract,
    provider: { ...openRouterPrivacy, only: ["google-vertex", "google-ai-studio"] },
    plugins: input.mimeType === "application/pdf" ? [{ id: "file-parser", pdf: { engine: "native" } }] : undefined,
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "claim_extraction",
        strict: true,
        schema: claimJsonSchema,
      },
    },
    messages: [
      { role: "system", content: CLAIM_EXTRACTION_PROMPT },
      {
        role: "user",
        content: [
          { type: "text", text: extractionRequestText(input) },
          fileContentPart(input.filename, input.mimeType, input.bytes),
        ],
      },
    ],
  });
  const parsed = extractedClaimSchema.safeParse(parseJsonObject(text));
  if (!parsed.success) {
    throw new HttpError(502, "extract_failed", "The document could not be read. Nothing was saved.");
  }
  return parsed.data;
}

const claimJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "patientName",
    "providerName",
    "visitDate",
    "claimNumber",
    "accountNumber",
    "documentKind",
    "serviceLines",
    "totals",
  ],
  properties: {
    patientName: { type: ["string", "null"] },
    providerName: { type: ["string", "null"] },
    visitDate: { type: ["string", "null"] },
    claimNumber: { type: ["string", "null"] },
    accountNumber: { type: ["string", "null"] },
    documentKind: { type: ["string", "null"], enum: ["bill", "adjusted_bill", "eob", "receipt", "other", null] },
    serviceLines: {
      type: ["array", "null"],
      items: {
        type: "object",
        additionalProperties: false,
        required: ["description", "serviceDate", "billedAmountUsd", "allowedAmountUsd", "planPaidUsd", "memberResponsibilityUsd"],
        properties: {
          description: { type: ["string", "null"] },
          serviceDate: { type: ["string", "null"] },
          billedAmountUsd: { type: ["string", "null"] },
          allowedAmountUsd: { type: ["string", "null"] },
          planPaidUsd: { type: ["string", "null"] },
          memberResponsibilityUsd: { type: ["string", "null"] },
        },
      },
    },
    totals: {
      type: ["object", "null"],
      additionalProperties: false,
      required: ["billedAmountUsd", "planPaidUsd", "memberResponsibilityUsd", "amountPaidUsd", "statementBalanceUsd"],
      properties: {
        billedAmountUsd: { type: ["string", "null"] },
        planPaidUsd: { type: ["string", "null"] },
        memberResponsibilityUsd: { type: ["string", "null"] },
        amountPaidUsd: { type: ["string", "null"] },
        statementBalanceUsd: { type: ["string", "null"] },
      },
    },
  },
};
