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

export type ConversationSectionId = "intent" | "documents" | "mismatch" | "next";

export type ConversationSection = {
  id: ConversationSectionId;
  title: string;
  body: string;
};

export type ConversationTurn = {
  reply: string;
  sections: ConversationSection[];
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
  patientName?: string | null;
}) {
  const when = formatVisitDay(input.visitDate);
  const kinds = documentKindList(input.documents);
  const remaining =
    input.remainingCents !== null && input.remainingCents !== undefined ? formatUsdCents(input.remainingCents) : null;
  const name = firstName(input.patientName);
  const hello = name ? `${name}, ` : "";
  if (input.documents.length === 0) {
    return `${hello}this visit is ${when}${input.provider ? ` · ${input.provider}` : ""}. I don’t have a bill or EOB on file yet, so I can talk through what you remember, but I cannot verify amounts. What would you like to check?`;
  }
  if (remaining) {
    return `${hello}I found ${kinds} for ${when} showing ${remaining} remaining. What would you like to check?`;
  }
  return `${hello}I found ${kinds} for ${when}${input.provider ? ` at ${input.provider}` : ""}. What would you like to check?`;
}

export function composeConversationTurn(input: {
  request: string;
  currentUnderstanding: string | null;
  documents: ConversationDocument[];
  classification: IssueClassification;
  investigation: BillingInvestigation | null;
  evidence: Array<{ filename: string; kind: string; extracted: ExtractedClaimFields }>;
  message: string | null;
  patientName?: string | null;
}): ConversationTurn {
  const understanding = input.currentUnderstanding?.trim() || understandingFromRequest(input.request);
  const nextAction = nextActionFrom(input.documents, input.investigation, input.classification);
  const evidence = evidenceFrom(input.documents, input.evidence, input.investigation);
  const assessment = assessmentFrom(input.investigation);
  const composed = replyFrom({
    ...input,
    understanding,
    nextAction,
  });
  return {
    reply: composed.reply,
    sections: composed.sections,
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
  request: string;
  understanding: string;
  nextAction: ConversationNextAction;
  patientName?: string | null;
}): { reply: string; sections: ConversationSection[] } {
  if (input.message) {
    const sections = warmFallbackSections(input.message, input.request, input.nextAction, input.patientName);
    return { reply: formatSectionsAsReply(sections), sections };
  }
  if (!input.investigation) {
    const sections = warmFallbackSections(
      "I can look at this visit with you. Ask about a balance, a payment, or something that does not look right.",
      input.request,
      input.nextAction,
      input.patientName,
    );
    return { reply: formatSectionsAsReply(sections), sections };
  }

  const name = firstName(input.patientName);
  const intent = intentSection(input.request, input.understanding, name);
  const documents = documentsSection(input.investigation, input.documents);
  const mismatch = mismatchSection(input.investigation);
  const next = nextSection(input.nextAction, input.investigation, name);
  const sections = [intent, documents, mismatch, next].filter((section): section is ConversationSection => Boolean(section));
  return { reply: formatSectionsAsReply(sections), sections };
}

function intentSection(request: string, understanding: string, name: string | null): ConversationSection {
  const ask = request.trim().replace(/\.$/, "") || understanding.replace(/^You want to check:\s*/i, "").replace(/\.$/, "");
  const lead = name
    ? `${name}, thanks for asking about this — medical bills are confusing enough without having to decode every line.`
    : "Thanks for asking about this — medical bills are confusing enough without having to decode every line.";
  return {
    id: "intent",
    title: "What you needed help with",
    body: `${lead} You wanted help with: ${ask}.`,
  };
}

function documentsSection(
  investigation: BillingInvestigation,
  documents: ConversationDocument[],
): ConversationSection | null {
  const facts = investigation.explanations.map((item) => item.trim()).filter(Boolean);
  if (facts.length === 0 && documents.length === 0) {
    return {
      id: "documents",
      title: "What your documents show",
      body: "I don’t have a bill, EOB, or receipt on this visit yet, so I can’t verify amounts from paperwork.",
    };
  }
  if (facts.length === 0) {
    return {
      id: "documents",
      title: "What your documents show",
      body: `I can see ${documentKindList(documents)} on this visit, but I still need a clearer read of the amounts before I can explain them with confidence.`,
    };
  }
  const listed = facts.length === 1 ? facts[0]! : facts.map((fact) => `• ${fact}`).join("\n");
  return {
    id: "documents",
    title: "What your documents show",
    body: `Here’s what the uploaded paperwork indicates so far:\n${listed}`,
  };
}

function mismatchSection(investigation: BillingInvestigation): ConversationSection | null {
  if (investigation.finding === "matches_available_records") {
    return {
      id: "mismatch",
      title: "Where things don’t line up",
      body: "From what’s on file, the amounts I can check look consistent. That doesn’t mean the case is closed — it only means I didn’t find a clear conflict in these documents.",
    };
  }
  if (investigation.finding === "possible_discrepancy") {
    const missing = investigation.missingInformation.map((item) => item.trim()).filter(Boolean);
    const followUp =
      missing.length > 0
        ? missing.join(" ")
        : "It’s worth a closer look before you treat any balance as settled.";
    return {
      id: "mismatch",
      title: "Where things don’t line up",
      body: `I found a possible mismatch in those documents. ${followUp}`,
    };
  }
  const missing = investigation.missingInformation.map((item) => item.trim()).filter(Boolean);
  if (missing.length === 0) {
    return {
      id: "mismatch",
      title: "Where things don’t line up",
      body: "I can’t confirm a mismatch yet — I’m missing a piece that would let me compare the numbers side by side.",
    };
  }
  const listed = missing.length === 1 ? missing[0]! : missing.map((item) => `• ${item}`).join("\n");
  return {
    id: "mismatch",
    title: "Where things don’t line up",
    body: `I can’t pin down a clear mismatch yet because key information is still missing:\n${listed}`,
  };
}

function nextSection(
  nextAction: ConversationNextAction,
  investigation: BillingInvestigation,
  name: string | null,
): ConversationSection {
  const lead = name ? `${name}, the` : "The";
  if (nextAction.kind === "upload_eob") {
    return {
      id: "next",
      title: "Clear next step",
      body: `${lead} clearest next step is to upload the insurer’s explanation of benefits (EOB). Once that’s here, I can check whether the balance matches what insurance assigned to you.`,
    };
  }
  if (nextAction.kind === "upload_receipt") {
    return {
      id: "next",
      title: "Clear next step",
      body: `${lead} clearest next step is to upload a payment receipt. That lets me check whether a payment was applied against this visit.`,
    };
  }
  if (nextAction.kind === "upload_bill") {
    return {
      id: "next",
      title: "Clear next step",
      body: `${lead} clearest next step is to upload a bill or statement for this visit. With that on file, I can walk through the amounts with you.`,
    };
  }
  if (investigation.missingInformation[0]) {
    return {
      id: "next",
      title: "Clear next step",
      body: `Next, it would help to add whatever fills this gap: ${investigation.missingInformation[0]} I’m here to re-check as soon as it’s uploaded.`,
    };
  }
  return {
    id: "next",
    title: "Clear next step",
    body: "No extra document is required right now. If something still feels off, tell me which amount or line looks wrong and I’ll dig into that with you.",
  };
}

function warmFallbackSections(
  message: string,
  request: string,
  nextAction: ConversationNextAction,
  patientName?: string | null,
): ConversationSection[] {
  const name = firstName(patientName);
  const intent = intentSection(request, understandingFromRequest(request), name);
  const documents: ConversationSection = {
    id: "documents",
    title: "What your documents show",
    body: message,
  };
  const next: ConversationSection =
    nextAction.kind === "none"
      ? {
          id: "next",
          title: "Clear next step",
          body: "Ask about a balance, a payment, or a line that doesn’t look right, and I’ll take it from there.",
        }
      : nextSection(nextAction, { finding: "insufficient_information", explanations: [], missingInformation: [], assumptions: [] }, name);
  return [intent, documents, next];
}

function formatSectionsAsReply(sections: ConversationSection[]) {
  return sections.map((section) => `${section.title}\n${section.body}`).join("\n\n");
}

function firstName(patientName?: string | null) {
  const trimmed = patientName?.trim();
  if (!trimmed) return null;
  const part = trimmed.split(/\s+/)[0] ?? "";
  return part || null;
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
