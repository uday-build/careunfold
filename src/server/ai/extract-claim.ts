import { z } from "zod";
import { HttpError } from "../http/errors";
import { CLAIM_EXTRACTION_PROMPT } from "./claim-extraction-prompt";
import { fileContentPart, openRouterChat, openRouterModels, openRouterPrivacy, parseJsonObject } from "./openrouter";

export const EXTRACTION_STATUSES = ["complete", "partial", "failed", "requires_review"] as const;
export const FIELD_STATUSES = ["extracted", "not_present", "unreadable", "ambiguous", "conflicting", "not_applicable"] as const;
export const AMOUNT_SCOPES = ["document", "account", "claim", "service_line", "transaction", "benefit_period", "unknown"] as const;
export const TRANSACTION_STATUSES = ["completed", "pending", "failed", "reversed", "refunded", "unknown"] as const;
export const EXTRACTION_ISSUE_CODES = [
  "classification_conflict",
  "multiple_documents",
  "conflicting_totals",
  "duplicate_service_lines",
  "conflicting_patient_identifiers",
  "unclear_claim_association",
  "missing_pages",
  "misaligned_columns",
  "conflicting_dates",
  "multiple_statement_balances",
  "unclear_amount_scope",
  "unsupported_currency",
  "ambiguous_currency",
  "other",
] as const;

const money = z.string().trim().nullable();
const text = z.string().trim().nullable();
// Fields beyond the original contract are optional so older fixtures and stored results stay valid.
const extra = <T extends z.ZodTypeAny>(schema: T) => schema.nullable().optional();
const extraMoney = extra(z.string().trim());
const extraText = extra(z.string().trim());

export const extractedClaimSchema = z.object({
  patientName: text,
  providerName: text,
  visitDate: text,
  claimNumber: text,
  accountNumber: text,
  documentKind: z.enum(["bill", "adjusted_bill", "eob", "receipt", "other"]).nullable(),
  serviceLines: z
    .array(
      z.object({
        description: text,
        serviceDate: text,
        billedAmountUsd: money,
        allowedAmountUsd: money,
        planPaidUsd: money,
        memberResponsibilityUsd: money,
        serviceEndDate: extraText,
        claimNumber: extraText,
        procedureCode: extraText,
        modifiers: extra(z.array(z.string().trim())),
        revenueCode: extraText,
        units: extraText,
        adjustmentUsd: extraMoney,
        deductibleUsd: extraMoney,
        copayUsd: extraMoney,
        coinsuranceUsd: extraMoney,
        nonCoveredAmountUsd: extraMoney,
        patientPaidUsd: extraMoney,
        status: extraText,
        remarkCodes: extra(z.array(z.string().trim())),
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
      allowedAmountUsd: extraMoney,
      contractualAdjustmentUsd: extraMoney,
      otherAdjustmentUsd: extraMoney,
      otherAdjustmentDescription: extraText,
      secondaryInsurancePaidUsd: extraMoney,
      deductibleUsd: extraMoney,
      copayUsd: extraMoney,
      coinsuranceUsd: extraMoney,
      nonCoveredAmountUsd: extraMoney,
      patientPaidUsd: extraMoney,
      previousBalanceUsd: extraMoney,
      creditAmountUsd: extraMoney,
      refundAmountUsd: extraMoney,
      refundStatus: extraText,
    })
    .nullable(),
  extractionStatus: extra(z.enum(EXTRACTION_STATUSES)),
  parties: extra(
    z.object({
      subscriberName: text,
      guarantorName: text,
      billingEntityName: text,
      renderingProviderName: text,
      insurerName: text,
      memberId: text,
      groupNumber: text,
      statementNumber: text,
      invoiceNumber: text,
      transactionReference: text,
    }),
  ),
  dates: extra(
    z.object({
      serviceStartDate: text,
      serviceEndDate: text,
      statementDate: text,
      dueDate: text,
      claimSubmissionDate: text,
      processedDate: text,
      paymentDate: text,
      issueDate: text,
    }),
  ),
  transactions: extra(
    z.array(
      z.object({
        date: text,
        amountUsd: money,
        status: z.enum(TRANSACTION_STATUSES),
        methodCategory: text,
        reference: text,
        appliesTo: text,
      }),
    ),
  ),
  evidence: extra(
    z.array(
      z.object({
        fieldPath: z.string().trim(),
        page: z
          .number()
          .int()
          .nullable()
          .transform((value) => (value !== null && value >= 1 ? value : null)),
        label: text,
        printedValue: text,
        scope: z.enum(AMOUNT_SCOPES),
        status: z.enum(FIELD_STATUSES),
      }),
    ),
  ),
  issues: extra(
    z.array(
      z.object({
        code: z.enum(EXTRACTION_ISSUE_CODES),
        detail: z.string().trim().transform((value) => value.slice(0, 300)),
      }),
    ),
  ),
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

// The prompt's field vocabulary differs from this schema in a few places; these notes pin where each concept lands.
function extractionRequestText(input: ClaimExtractRequest) {
  const upstream = upstreamClassification(input.kind, input.revisionState);
  return [
    "Upstream classification:",
    `- document_type: ${upstream.documentType}`,
    `- revision_state: ${upstream.revisionState}`,
    "",
    "Output schema notes:",
    "- planPaidUsd holds insurancePaidUsd: the amount explicitly paid by the primary insurer or health plan.",
    "- visitDate is the service date (or service period start date), never the statement, processing, or payment date.",
    "- providerName is the provider named on the document; billing entity and rendering provider also go in parties when printed separately.",
    "- accountNumber is the provider account number.",
    '- documentKind echoes the supplied classification: "adjusted_bill" for a revised bill, otherwise the supplied document_type.',
    "- totals hold document-level amounts as printed. serviceLines hold only explicitly printed lines with their own amounts; set claimNumber on a line only when the document associates it.",
    "- statementBalanceUsd comes only from a provider statement, never from an EOB. amountPaidUsd comes only from a completed payment.",
    "- transactions hold individual payments, refunds, or reversals with their printed status.",
    "- evidence records the source of material values; issues record classification_conflict, multiple_documents, and other inconsistencies.",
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

type JsonSchema = Record<string, unknown>;

const nullableString: JsonSchema = { type: ["string", "null"] };
const nullableEnum = (values: readonly string[]): JsonSchema => ({ type: ["string", "null"], enum: [...values, null] });
const stringEnum = (values: readonly string[]): JsonSchema => ({ type: "string", enum: values });
const stringArray: JsonSchema = { type: ["array", "null"], items: { type: "string" } };

/** Strict structured outputs require every property to be listed as required; nullability carries optionality. */
function strictObject(properties: Record<string, JsonSchema>, nullable = false): JsonSchema {
  return {
    type: nullable ? ["object", "null"] : "object",
    additionalProperties: false,
    required: Object.keys(properties),
    properties,
  };
}

function nullableStrings(...keys: string[]) {
  return Object.fromEntries(keys.map((key) => [key, nullableString]));
}

export const claimJsonSchema = strictObject({
  ...nullableStrings("patientName", "providerName", "visitDate", "claimNumber", "accountNumber"),
  documentKind: nullableEnum(["bill", "adjusted_bill", "eob", "receipt", "other"]),
  serviceLines: {
    type: ["array", "null"],
    items: strictObject({
      ...nullableStrings(
        "description",
        "serviceDate",
        "billedAmountUsd",
        "allowedAmountUsd",
        "planPaidUsd",
        "memberResponsibilityUsd",
        "serviceEndDate",
        "claimNumber",
        "procedureCode",
        "revenueCode",
        "units",
        "adjustmentUsd",
        "deductibleUsd",
        "copayUsd",
        "coinsuranceUsd",
        "nonCoveredAmountUsd",
        "patientPaidUsd",
        "status",
      ),
      modifiers: stringArray,
      remarkCodes: stringArray,
    }),
  },
  totals: strictObject(
    nullableStrings(
      "billedAmountUsd",
      "planPaidUsd",
      "memberResponsibilityUsd",
      "amountPaidUsd",
      "statementBalanceUsd",
      "allowedAmountUsd",
      "contractualAdjustmentUsd",
      "otherAdjustmentUsd",
      "otherAdjustmentDescription",
      "secondaryInsurancePaidUsd",
      "deductibleUsd",
      "copayUsd",
      "coinsuranceUsd",
      "nonCoveredAmountUsd",
      "patientPaidUsd",
      "previousBalanceUsd",
      "creditAmountUsd",
      "refundAmountUsd",
      "refundStatus",
    ),
    true,
  ),
  extractionStatus: nullableEnum(EXTRACTION_STATUSES),
  parties: strictObject(
    nullableStrings(
      "subscriberName",
      "guarantorName",
      "billingEntityName",
      "renderingProviderName",
      "insurerName",
      "memberId",
      "groupNumber",
      "statementNumber",
      "invoiceNumber",
      "transactionReference",
    ),
    true,
  ),
  dates: strictObject(
    nullableStrings(
      "serviceStartDate",
      "serviceEndDate",
      "statementDate",
      "dueDate",
      "claimSubmissionDate",
      "processedDate",
      "paymentDate",
      "issueDate",
    ),
    true,
  ),
  transactions: {
    type: ["array", "null"],
    items: strictObject({
      ...nullableStrings("date", "amountUsd", "methodCategory", "reference", "appliesTo"),
      status: stringEnum(TRANSACTION_STATUSES),
    }),
  },
  evidence: {
    type: ["array", "null"],
    items: strictObject({
      fieldPath: { type: "string" },
      page: { type: ["integer", "null"] },
      label: nullableString,
      printedValue: nullableString,
      scope: stringEnum(AMOUNT_SCOPES),
      status: stringEnum(FIELD_STATUSES),
    }),
  },
  issues: {
    type: ["array", "null"],
    items: strictObject({
      code: stringEnum(EXTRACTION_ISSUE_CODES),
      detail: { type: "string" },
    }),
  },
});
