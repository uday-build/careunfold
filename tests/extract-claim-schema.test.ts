import { describe, expect, it } from "vitest";
import { claimJsonSchema, extractedClaimSchema, upstreamClassification } from "@/server/ai/extract-claim";
import { forInvestigation } from "@/server/ai/investigate-billing";

type JsonObject = { properties: Record<string, JsonObject & { items?: JsonObject }>; required: string[] };

function jsonKeys(schema: JsonObject) {
  return Object.keys(schema.properties).sort();
}

function zodKeys(shape: Record<string, unknown>) {
  return Object.keys(shape).sort();
}

describe("claim extraction schema", () => {
  const root = claimJsonSchema as unknown as JsonObject;
  const shape = extractedClaimSchema.shape;

  it("keeps the strict JSON schema and the parser in step", () => {
    expect(jsonKeys(root)).toEqual(zodKeys(shape));
    expect(jsonKeys(root.properties.serviceLines.items!)).toEqual(zodKeys(shape.serviceLines.unwrap().element.shape));
    expect(jsonKeys(root.properties.totals)).toEqual(zodKeys(shape.totals.unwrap().shape));
  });

  it("lists every property as required, as strict structured outputs demand", () => {
    const objects: JsonObject[] = [
      root,
      root.properties.serviceLines.items!,
      root.properties.totals,
      root.properties.parties,
      root.properties.dates,
      root.properties.transactions.items!,
      root.properties.evidence.items!,
      root.properties.issues.items!,
    ];
    for (const object of objects) {
      expect([...object.required].sort()).toEqual(jsonKeys(object));
    }
  });

  it("still accepts a result in the original, narrower shape", () => {
    const parsed = extractedClaimSchema.safeParse({
      patientName: "Avery Quinn",
      providerName: "Harbor Clinic",
      visitDate: "2026-10-03",
      claimNumber: null,
      accountNumber: null,
      documentKind: "bill",
      serviceLines: [],
      totals: { billedAmountUsd: "120.00", planPaidUsd: null, memberResponsibilityUsd: null, statementBalanceUsd: "40.00" },
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts the expanded evidence and drops impossible page numbers", () => {
    const parsed = extractedClaimSchema.parse({
      patientName: null,
      providerName: null,
      visitDate: null,
      claimNumber: "C-0012",
      accountNumber: null,
      documentKind: "eob",
      serviceLines: null,
      totals: null,
      extractionStatus: "requires_review",
      parties: null,
      dates: null,
      transactions: [],
      evidence: [
        { fieldPath: "claimNumber", page: 0, label: "Claim #", printedValue: "C-0012", scope: "claim", status: "extracted" },
      ],
      issues: [{ code: "classification_conflict", detail: "Header reads Itemized Statement." }],
    });
    expect(parsed.evidence?.[0].page).toBeNull();
    expect(parsed.issues?.[0].code).toBe("classification_conflict");
  });
});

describe("forInvestigation", () => {
  it("keeps amounts and issue flags but strips identifiers and provenance before Ally compares records", () => {
    const trimmed = forInvestigation(
      extractedClaimSchema.parse({
        patientName: "Avery Quinn",
        providerName: "Harbor Clinic",
        visitDate: null,
        claimNumber: null,
        accountNumber: null,
        documentKind: "eob",
        serviceLines: null,
        totals: { billedAmountUsd: null, planPaidUsd: null, memberResponsibilityUsd: "30.00", deductibleUsd: "20.00" },
        parties: {
          subscriberName: "Jordan Quinn",
          guarantorName: null,
          billingEntityName: null,
          renderingProviderName: null,
          insurerName: "Acme Health",
          memberId: "XJ0042",
          groupNumber: "G-77",
          statementNumber: null,
          invoiceNumber: null,
          transactionReference: "TX-9",
        },
        evidence: [{ fieldPath: "parties.memberId", page: 1, label: "Member ID", printedValue: "XJ0042", scope: "document", status: "extracted" }],
        issues: [{ code: "missing_pages", detail: "Page 2 of 3 is absent." }],
      }),
    );
    expect(trimmed.totals?.deductibleUsd).toBe("20.00");
    expect(trimmed.issues).toHaveLength(1);
    expect(trimmed.parties).toMatchObject({ insurerName: "Acme Health", memberId: null, groupNumber: null, transactionReference: null });
    expect(trimmed.evidence).toBeNull();
    expect(JSON.stringify(trimmed)).not.toContain("XJ0042");
  });
});

describe("upstreamClassification", () => {
  it("sends an adjusted bill to the extractor as a revised bill", () => {
    expect(upstreamClassification("adjusted_bill", undefined)).toEqual({ documentType: "bill", revisionState: "revised" });
    expect(upstreamClassification("eob", "original")).toEqual({ documentType: "eob", revisionState: "original" });
    expect(upstreamClassification(undefined, undefined)).toEqual({ documentType: "unknown", revisionState: "unknown" });
  });
});
