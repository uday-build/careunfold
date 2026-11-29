import { DOCUMENT_KINDS } from "../domain/validation";
import type { IssueClassification } from "./classify-issue";
import type { BillingInvestigation } from "./investigate-billing";
import type { ExtractedClaimFields } from "./extract-claim";

export const VISIT_ASK_STARTERS = [
  "Explain this balance.",
  "Check whether my payment was applied.",
  "Compare this bill with insurance.",
  "Something doesn’t look right.",
] as const;

export type ConversationDocument = {
  id: string;
  kind: string;
  filename: string;
};

export type ConversationEvidence = {
  documentId: string | null;
  filename: string;
  kind: string;
  detail: string;
  source: "document" | "user" | "finding";
};

export type ConversationNextAction = {
  kind: "upload_eob" | "upload_receipt" | "upload_bill" | "none";
  label: string;
  href: string | null;
};

export type ConversationAssessment = {
  finding: string | null;
  matches: string[];
  conflicts: string[];
  unknowns: string[];
};

export type ConversationTurn = {
  reply: string;
  understanding: string;
  evidence: ConversationEvidence[];
  assessment: ConversationAssessment;
  nextAction: ConversationNextAction;
  remainingCents: number | null;
  visitFactsChanged: false;
};

const FINDING_LABELS: Record<string, string> = {
  matches_available_records: "Matches the records on file",
  possible_discrepancy: "Possible discrepancy",
  insufficient_information: "Not enough information",
};

export function formatVisitDay(visitDate: string) {
  const [year, month, day] = visitDate.split("-").map((part) => Number(part));
  if (!year || !month || !day) return visitDate;
  return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}

export function visitConversationOpener(input: {
  visitDate: string;
  provider: string | null;
  documents: ConversationDocument[];
  remainingCents?: number | null;
}) {
  const when = formatVisitDay(input.visitDate);
  const kinds = documentKindList(input.documents);
  const remaining =
    input.remainingCents !== null && input.remainingCents !== undefined ? formatUsdCents(input.remainingCents) : null;
  if (input.documents.length === 0) {
    return `This visit is ${when}${input.provider ? ` · ${input.provider}` : ""}. I don’t have a bill or EOB on file yet, so I can talk through what you remember, but I cannot verify amounts. What would you like to check?`;
  }
  if (remaining) {
    return `I found ${kinds} for ${when} showing ${remaining} remaining. What would you like to check?`;
  }
  return `I found ${kinds} for ${when}${input.provider ? ` at ${input.provider}` : ""}. What would you like to check?`;
}

export function composeConversationTurn(input: {
  request: string;
  currentUnderstanding: string | null;
  documents: ConversationDocument[];
  classification: IssueClassification;
  investigation: BillingInvestigation | null;
  evidence: Array<{ filename: string; kind: string; extracted: ExtractedClaimFields }>;
  message: string | null;
}): ConversationTurn {
  const understanding = input.currentUnderstanding?.trim() || understandingFromRequest(input.request);
  const nextAction = nextActionFrom(input.documents, input.investigation, input.classification);
  const evidence = evidenceFrom(input.documents, input.evidence, input.investigation);
  const assessment = assessmentFrom(input.investigation);
  return {
    reply: replyFrom(input),
    understanding,
    evidence,
    assessment,
    nextAction,
    remainingCents:
      input.investigation?.totalsCents?.supportedRemainingCents ??
      input.investigation?.totalsCents?.providerStatementBalanceCents ??
      null,
    visitFactsChanged: false,
  };
}

function understandingFromRequest(request: string) {
  const trimmed = request.trim().replace(/\.$/, "");
  if (!trimmed) return "You want to look into this visit.";
  return `You want to check: ${trimmed}.`;
}

function replyFrom(input: {
  documents: ConversationDocument[];
  investigation: BillingInvestigation | null;
  message: string | null;
  classification: IssueClassification;
}) {
  if (input.message) return input.message;
  if (!input.investigation) {
    return "I can look at this visit with you. Ask about a balance, a payment, or something that does not look right.";
  }
  const parts = [...input.investigation.explanations];
  if (input.investigation.missingInformation[0]) {
    parts.push(input.investigation.missingInformation[0]);
  }
  if (parts.length === 0) {
    return FINDING_LABELS[input.investigation.finding] ?? "I compared the records on this visit.";
  }
  return parts.join(" ");
}

function assessmentFrom(investigation: BillingInvestigation | null): ConversationAssessment {
  if (!investigation) {
    return { finding: null, matches: [], conflicts: [], unknowns: [] };
  }
  if (investigation.finding === "possible_discrepancy") {
    return {
      finding: FINDING_LABELS[investigation.finding],
      matches: [],
      conflicts: investigation.explanations,
      unknowns: investigation.missingInformation,
    };
  }
  if (investigation.finding === "insufficient_information") {
    return {
      finding: FINDING_LABELS[investigation.finding],
      matches: [],
      conflicts: [],
      unknowns: investigation.missingInformation.length > 0 ? investigation.missingInformation : investigation.explanations,
    };
  }
  return {
    finding: FINDING_LABELS[investigation.finding],
    matches: investigation.explanations,
    conflicts: [],
    unknowns: investigation.missingInformation,
  };
}

function evidenceFrom(
  documents: ConversationDocument[],
  extracted: Array<{ filename: string; kind: string; extracted: ExtractedClaimFields }>,
  investigation: BillingInvestigation | null,
): ConversationEvidence[] {
  const byName = new Map(documents.map((file) => [file.filename, file]));
  const rows: ConversationEvidence[] = extracted.map((row) => {
    const file = byName.get(row.filename);
    return {
      documentId: file?.id ?? null,
      filename: row.filename,
      kind: row.kind,
      detail: evidenceDetail(row.extracted, investigation),
      source: "document",
    };
  });
  if (rows.length === 0) {
    return documents.map((file) => ({
      documentId: file.id,
      filename: file.filename,
      kind: file.kind,
      detail: `${kindLabel(file.kind)} is on this visit.`,
      source: "document" as const,
    }));
  }
  return rows;
}

function evidenceDetail(extracted: ExtractedClaimFields, investigation: BillingInvestigation | null) {
  const remaining = investigation?.totalsCents?.supportedRemainingCents;
  const statement = extracted.totals?.statementBalanceUsd;
  const member = extracted.totals?.memberResponsibilityUsd;
  if (statement) return `Statement balance $${stripMoney(statement)}.`;
  if (member) return `Patient responsibility $${stripMoney(member)}.`;
  if (remaining !== null && remaining !== undefined) return `Computed remaining ${formatUsdCents(remaining)}.`;
  return "Amounts were read from this document.";
}

function nextActionFrom(
  documents: ConversationDocument[],
  investigation: BillingInvestigation | null,
  classification: IssueClassification,
): ConversationNextAction {
  const kinds = new Set(documents.map((file) => file.kind));
  const missing = (investigation?.missingInformation ?? []).join(" ").toLowerCase();
  if (documents.length === 0) {
    return { kind: "upload_bill", label: "Upload a bill or statement", href: "?upload=bill#visit-documents" };
  }
  if (!kinds.has("eob") && (kinds.has("bill") || kinds.has("adjusted_bill") || missing.includes("eob") || missing.includes("explanation"))) {
    return { kind: "upload_eob", label: "Upload the insurer EOB", href: "?upload=eob#visit-documents" };
  }
  if ((classification.issue === "payment_missing" || missing.includes("payment") || missing.includes("receipt")) && !kinds.has("receipt")) {
    return { kind: "upload_receipt", label: "Upload a payment receipt", href: "?upload=receipt#visit-documents" };
  }
  if (missing.includes("itemized") || missing.includes("service detail")) {
    return { kind: "upload_bill", label: "Upload itemized statements", href: "?upload=bill#visit-documents" };
  }
  return { kind: "none", label: "No document action is needed right now", href: null };
}

function documentKindList(documents: ConversationDocument[]) {
  const labels = [...new Set(documents.map((file) => kindLabel(file.kind).toLowerCase()))];
  if (labels.length === 0) return "documents";
  if (labels.length === 1) return article(labels[0]!);
  if (labels.length === 2) return `${article(labels[0]!)} and ${article(labels[1]!)}`;
  return `${labels.slice(0, -1).map(article).join(", ")}, and ${article(labels[labels.length - 1]!)}`;
}

function article(label: string) {
  return /^[aeiou]/i.test(label) ? `an ${label}` : `a ${label}`;
}

function kindLabel(kind: string) {
  return DOCUMENT_KINDS.find((item) => item.value === kind)?.label ?? kind.replaceAll("_", " ");
}

function formatUsdCents(cents: number) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
}

function stripMoney(value: string) {
  return value.replace(/^\$/, "");
}
