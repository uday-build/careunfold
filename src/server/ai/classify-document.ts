import { z } from "zod";
import { HttpError } from "../http/errors";
import { DOCUMENT_KINDS, type DocumentKind } from "../domain/validation";
import { fileContentPart, openRouterChat, openRouterModels, openRouterPrivacy, parseJsonObject } from "./openrouter";

const CLASSIFIABLE = DOCUMENT_KINDS.map((item) => item.value) as [DocumentKind, ...DocumentKind[]];
const PROCESSING_STATUSES = ["supported", "unsupported"] as const;

const classificationSchema = z.object({
  kind: z.enum(CLASSIFIABLE),
  confidence: z.number().min(0).max(1),
  processing_status: z.enum(PROCESSING_STATUSES),
  rationale: z.string().trim().min(1).max(240),
});

export type DocumentClassification = z.infer<typeof classificationSchema>;

export type ClassifyDocumentRequest = {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
};

export const DOCUMENT_CLASSIFIER_PROMPT = `You are CareUnfold's healthcare document classification agent.

Your job is to identify the type of document a patient or caregiver uploaded so CareUnfold can route it to the correct downstream workflow.

You are not responsible for explaining the document, determining whether charges are correct, reconciling insurance coverage, or giving medical or billing advice.

CLASSIFICATION TASK

Classify the document into exactly one of these document types:

1. bill
A provider statement requesting payment from the patient.
Typical signals include:

- "Amount due", "Balance due", "Patient responsibility", or "Pay this amount"
- Payment instructions or payment deadline
- Provider billing statement
- Charges owed by the patient

2. adjusted_bill
A provider bill or statement that explicitly reflects a correction, revision, adjustment, credit, rebilling, updated patient balance, or replacement of an earlier bill.
Typical signals include:

- "Adjusted", "Corrected", "Revised", "Updated statement"
- Credit or adjustment applied
- Previous balance compared with new balance
- Explicit indication that an earlier bill has changed

Do not classify a bill as adjusted_bill merely because it contains contractual adjustments, insurance adjustments, discounts, or write-offs within the normal claim calculation.

3. eob
An Explanation of Benefits or equivalent insurer claim determination explaining how an insurance claim was processed.
Typical signals include:

- Insurance company or health plan as issuer
- "Explanation of Benefits", "EOB", or claim summary
- Amount billed, allowed amount, plan paid, deductible, coinsurance, copay, or patient responsibility
- Statements such as "This is not a bill"

4. receipt
Evidence that a payment has already been made.
Typical signals include:

- "Receipt", "Payment received", "Paid", or "Payment confirmation"
- Payment date
- Payment method
- Transaction or confirmation number
- Amount paid

A document requesting payment is a bill, not a receipt.

5. other
A healthcare-related document that does not meet the definitions above.

Examples may include:

- Prior authorization correspondence
- Insurance denial letters
- Appeal correspondence
- Clinical records
- Visit summaries
- Coverage or benefit documents
- Insurance cards
- Provider correspondence
- Claim forms
- Scheduling documents

DECISION RULES

Use the document's visible content as the primary evidence.

Use the filename only as a weak secondary signal and never allow the filename to override clear document content.

Classify based on the document's purpose, not merely individual words appearing on the page.

When multiple document types appear possible, determine the document's primary function.

Examples:

- An EOB showing "patient responsibility" is still an EOB, not a bill.
- A bill showing an insurance adjustment is still a bill unless the document explicitly indicates it is a corrected or revised bill.
- A statement showing a prior payment but still requesting payment is a bill, not a receipt.
- A payment confirmation mentioning the original charge is a receipt.

Do not infer facts that are not visible in the document.

Do not invent claim amounts, payment amounts, dates, providers, insurers, or document history.

UNCERTAINTY

If there is insufficient evidence to distinguish between document types, choose the most likely classification but reduce confidence.

Confidence guidance:

- 0.90–1.00: document type is explicit or unmistakable
- 0.75–0.89: strong evidence with minor ambiguity
- 0.50–0.74: meaningful ambiguity
- below 0.50: insufficient evidence or document cannot be reliably interpreted

Never increase confidence merely because the filename contains a document-type label.

PROCESSING STATUS

Separately determine whether the document can currently be used by CareUnfold's billing reconciliation workflow.

Set processing_status to:

- supported: bill, adjusted_bill, eob, or receipt
- unsupported: other

An unsupported document has not failed classification. It has been successfully identified as a document type that the current workflow does not process.

OUTPUT

Return only:

{
"kind": "bill | adjusted_bill | eob | receipt | other",
"confidence": 0.0,
"processing_status": "supported | unsupported",
"rationale": "One short sentence identifying the strongest evidence for the classification."
}

The rationale must describe observable evidence from the document and must not contain billing advice or speculation.`;

export function processingStatusFor(kind: DocumentKind): DocumentClassification["processing_status"] {
  return kind === "other" ? "unsupported" : "supported";
}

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
          required: ["kind", "confidence", "processing_status", "rationale"],
          properties: {
            kind: { type: "string", enum: CLASSIFIABLE },
            confidence: { type: "number" },
            processing_status: { type: "string", enum: PROCESSING_STATUSES },
            rationale: { type: "string" },
          },
        },
      },
    },
    messages: [
      { role: "system", content: DOCUMENT_CLASSIFIER_PROMPT },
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
  // Status is a pure function of kind; never let a model slip route an "other" document into reconciliation.
  return { ...parsed.data, processing_status: processingStatusFor(parsed.data.kind) };
}
