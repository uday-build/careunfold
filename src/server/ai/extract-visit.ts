import { z } from "zod";
import { HttpError } from "../http/errors";
import { allergyRowSchema, medicationRowSchema } from "../domain/validation";
import {
  extractionConfigured,
  extractionUnconfiguredMessage,
  fileContentPart,
  openRouterChat,
  openRouterConfigured,
  openRouterModels,
  openRouterPrivacy,
  parseJsonObject,
} from "./openrouter";
import { VISIT_EXTRACTION_PROMPT } from "./visit-extraction-prompt";

export const EXTRACTION_STATUSES = ["complete", "partial", "failed", "requires_review"] as const;
export const FIELD_STATUSES = ["extracted", "not_present", "unreadable", "ambiguous", "conflicting", "not_applicable"] as const;
export const SOURCE_ATTRIBUTIONS = ["patient_reported", "caregiver_reported", "clinician_documented", "administrative", "unknown"] as const;
export const CARE_SETTINGS = [
  "outpatient",
  "inpatient",
  "emergency_department",
  "urgent_care",
  "ambulatory_surgery",
  "home",
  "skilled_nursing",
  "laboratory",
  "imaging_center",
  "other",
  "unknown",
] as const;
export const ENCOUNTER_MODALITIES = ["in_person", "telehealth_video", "phone", "asynchronous_digital", "other", "unknown"] as const;
export const ENCOUNTER_STATUSES = ["scheduled", "completed", "cancelled", "no_show", "in_progress", "unknown"] as const;
export const PROVIDER_ROLES = [
  "physician",
  "nurse",
  "nurse_practitioner",
  "physician_assistant",
  "therapist",
  "dentist",
  "pharmacist",
  "other",
  "unknown",
] as const;
export const ALLERGY_INFORMATION_STATUSES = [
  "allergies_documented",
  "no_known_allergies",
  "no_known_drug_allergies",
  "not_documented",
  "unknown",
  "conflicting",
] as const;
export const MEDICATION_INFORMATION_STATUSES = [
  "medications_documented",
  "no_medications_reported",
  "not_documented",
  "unknown",
  "conflicting",
] as const;
export const ALLERGY_SEVERITIES = ["mild", "moderate", "severe", "unknown"] as const;
export const MEDICATION_KINDS = ["prescription", "over_the_counter", "supplement", "other", "unknown"] as const;
export const MEDICATION_STATUSES = [
  "active",
  "historical",
  "newly_prescribed",
  "discontinued",
  "administered",
  "planned",
  "unknown",
] as const;
export const VISIT_EXTRACTION_ISSUE_CODES = [
  "classification_conflict",
  "patient_identity_ambiguous",
  "encounter_association_ambiguous",
  "conflicting_allergies",
  "conflicting_medications",
  "missing_pages",
  "unreadable_content",
  "other",
] as const;

/** Stored visit form values CareUnfold still collects today. */
export const STORED_PROVIDER_ROLES = ["physician", "nurse", "therapist", "other"] as const;
export const STORED_MODALITIES = ["in_person_outpatient", "telehealth_video", "phone", "home_visit"] as const;

const text = z.string().trim().nullable();
const extra = <T extends z.ZodTypeAny>(schema: T) => schema.nullable().optional();
const extraText = extra(z.string().trim());

const allergyExtractionRowSchema = allergyRowSchema.extend({
  reaction: extraText,
  reactionType: extraText,
  classification: extraText,
  source: extra(z.enum(SOURCE_ATTRIBUTIONS)),
  verificationStatus: extraText,
  documentationDate: extraText,
  clinicalStatus: extraText,
  extractionSeverity: extra(z.enum(ALLERGY_SEVERITIES)),
});

const medicationExtractionRowSchema = medicationRowSchema.extend({
  brandOrGeneric: extraText,
  strength: extraText,
  dose: extraText,
  doseUnit: extraText,
  route: extraText,
  frequency: extraText,
  asNeeded: extraText,
  status: extra(z.enum(MEDICATION_STATUSES)),
  startDate: extraText,
  endDate: extraText,
  source: extra(z.enum(SOURCE_ATTRIBUTIONS)),
  documentationDate: extraText,
  extractionKind: extra(z.enum(MEDICATION_KINDS)),
});

export const extractedVisitSchema = z.object({
  patientName: text,
  visitDate: text,
  startTime: text,
  provider: text,
  providerRole: z.enum(STORED_PROVIDER_ROLES).nullable(),
  modality: z.enum(STORED_MODALITIES).nullable(),
  location: text,
  reason: text,
  chiefComplaint: text,
  allergies: z.array(allergyExtractionRowSchema).nullable(),
  medications: z.array(medicationExtractionRowSchema).nullable(),
  extractionStatus: extra(z.enum(EXTRACTION_STATUSES)),
  careSetting: extra(z.enum(CARE_SETTINGS)),
  encounterModality: extra(z.enum(ENCOUNTER_MODALITIES)),
  encounterStatus: extra(z.enum(ENCOUNTER_STATUSES)),
  endTime: extraText,
  serviceStartDate: extraText,
  serviceEndDate: extraText,
  admissionDate: extraText,
  dischargeDate: extraText,
  scheduledDate: extraText,
  scheduledTime: extraText,
  chiefComplaintSource: extra(z.enum(SOURCE_ATTRIBUTIONS)),
  allergyInformationStatus: extra(z.enum(ALLERGY_INFORMATION_STATUSES)),
  medicationInformationStatus: extra(z.enum(MEDICATION_INFORMATION_STATUSES)),
  parties: extra(
    z.object({
      medicalRecordNumber: text,
      accountReference: text,
      encounterReference: text,
      dateOfBirth: text,
    }),
  ),
  providers: extra(
    z.array(
      z.object({
        name: text,
        credentials: text,
        role: z.enum(PROVIDER_ROLES),
        relationship: text,
        facility: text,
        npi: text,
      }),
    ),
  ),
  diagnoses: extra(
    z.array(
      z.object({
        description: text,
        code: text,
        codeSystem: text,
        status: text,
        source: z.enum(SOURCE_ATTRIBUTIONS),
        encounterReference: text,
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
        source: z.enum(SOURCE_ATTRIBUTIONS),
        status: z.enum(FIELD_STATUSES),
      }),
    ),
  ),
  issues: extra(
    z.array(
      z.object({
        code: z.enum(VISIT_EXTRACTION_ISSUE_CODES),
        detail: z.string().trim().transform((value) => value.slice(0, 300)),
      }),
    ),
  ),
});

export type ExtractedVisitFields = z.infer<typeof extractedVisitSchema>;

export type VisitExtractRequest = {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  patients: Array<{ id: string; givenName: string; familyName: string }>;
  clinicians: Array<{ displayName: string; role: string }>;
  documentType?: string;
};

/**
 * Fills the stored visit draft fields from the separated care setting / modality / role
 * vocabularies, and keeps empty allergy or medication lists from being treated as "none".
 */
export function normalizeVisitExtraction(input: ExtractedVisitFields): ExtractedVisitFields {
  const careSetting = input.careSetting ?? null;
  const encounterModality = input.encounterModality ?? null;
  const modality = input.modality ?? storedModalityFor(careSetting, encounterModality);
  const providerRole = input.providerRole ?? storedProviderRoleFor(input.providers?.[0]?.role ?? null);
  const provider = input.provider ?? input.providers?.[0]?.name ?? null;

  const allergyInformationStatus =
    input.allergyInformationStatus ??
    (input.allergies && input.allergies.length > 0 ? "allergies_documented" : "not_documented");
  const medicationInformationStatus =
    input.medicationInformationStatus ??
    (input.medications && input.medications.length > 0 ? "medications_documented" : "not_documented");

  const allergies =
    allergyInformationStatus === "allergies_documented"
      ? (input.allergies ?? []).map(normalizeAllergyRow)
      : [];
  const medications =
    medicationInformationStatus === "medications_documented"
      ? (input.medications ?? []).map(normalizeMedicationRow)
      : [];

  return {
    ...input,
    provider,
    providerRole,
    modality,
    careSetting: careSetting ?? "unknown",
    encounterModality: encounterModality ?? "unknown",
    allergyInformationStatus,
    medicationInformationStatus,
    allergies,
    medications,
  };
}

export function storedModalityFor(
  careSetting: (typeof CARE_SETTINGS)[number] | null | undefined,
  encounterModality: (typeof ENCOUNTER_MODALITIES)[number] | null | undefined,
): (typeof STORED_MODALITIES)[number] | null {
  if (encounterModality === "telehealth_video") return "telehealth_video";
  if (encounterModality === "phone") return "phone";
  if (careSetting === "home" && (encounterModality === "in_person" || encounterModality == null || encounterModality === "unknown")) {
    return "home_visit";
  }
  if (encounterModality === "in_person") return "in_person_outpatient";
  return null;
}

export function storedProviderRoleFor(role: (typeof PROVIDER_ROLES)[number] | null | undefined): (typeof STORED_PROVIDER_ROLES)[number] | null {
  if (!role || role === "unknown") return null;
  if (role === "physician") return "physician";
  if (role === "nurse" || role === "nurse_practitioner") return "nurse";
  if (role === "therapist") return "therapist";
  return "other";
}

function normalizeAllergyRow(row: z.infer<typeof allergyExtractionRowSchema>) {
  const reaction = `${row.reaction ?? ""} ${row.reactionType ?? ""}`.toLowerCase();
  const extractionSeverity = row.extractionSeverity;
  let severity = row.severity;
  if (reaction.includes("anaphyla")) severity = "anaphylactic";
  else if (extractionSeverity === "mild" || extractionSeverity === "moderate") severity = extractionSeverity;
  else if (extractionSeverity === "severe") severity = "moderate";
  return { ...row, severity };
}

function normalizeMedicationRow(row: z.infer<typeof medicationExtractionRowSchema>) {
  const extractionKind = row.extractionKind;
  let kind = row.kind;
  if (extractionKind === "supplement") kind = "supplement";
  else if (extractionKind === "prescription" || extractionKind === "over_the_counter") kind = "prescription";
  const composed = [row.strength, row.dose, row.doseUnit, row.frequency].filter(Boolean).join(" ").trim();
  const dosage = row.dosage ?? (composed || null);
  return { ...row, kind, dosage };
}

export function visitExtractionWarnings(extracted: ExtractedVisitFields): string[] {
  const warnings: string[] = [];
  if (extracted.allergyInformationStatus === "not_documented" || extracted.allergyInformationStatus === "unknown") {
    warnings.push("No allergy information was documented. An empty list does not mean the patient has no allergies.");
  } else if (extracted.allergyInformationStatus === "no_known_allergies") {
    warnings.push("The document states no known allergies.");
  } else if (extracted.allergyInformationStatus === "no_known_drug_allergies") {
    warnings.push("The document states no known drug allergies.");
  } else if (extracted.allergyInformationStatus === "conflicting") {
    warnings.push("Allergy information in the document conflicts. Review before saving.");
  }
  if (extracted.medicationInformationStatus === "not_documented" || extracted.medicationInformationStatus === "unknown") {
    warnings.push("No medication list was documented. An empty list does not mean the patient takes no medications.");
  } else if (extracted.medicationInformationStatus === "no_medications_reported") {
    warnings.push("The document states no medications were reported.");
  } else if (extracted.medicationInformationStatus === "conflicting") {
    warnings.push("Medication information in the document conflicts. Review before saving.");
  }
  if (extracted.encounterStatus === "scheduled") {
    warnings.push("This looks like a scheduled encounter, not a completed visit.");
  }
  if (extracted.issues?.some((issue) => issue.code === "patient_identity_ambiguous")) {
    warnings.push("Patient identity on the document is ambiguous. Confirm who this visit is for.");
  }
  if (extracted.issues?.some((issue) => issue.code === "encounter_association_ambiguous")) {
    warnings.push("The document may describe more than one encounter. Confirm the visit details before saving.");
  }
  return warnings;
}

export async function extractVisitFields(input: VisitExtractRequest): Promise<ExtractedVisitFields> {
  const extracted = openRouterConfigured() ? await extractVisitWithOpenRouter(input) : await extractVisitWithGateway(input);
  return normalizeVisitExtraction(extracted);
}

export async function extractVisitWithGateway(input: VisitExtractRequest): Promise<ExtractedVisitFields> {
  if (!extractionConfigured()) {
    throw new HttpError(503, "extract_unconfigured", extractionUnconfiguredMessage("visit"));
  }
  const { generateText, Output } = await import("ai");
  try {
    const result = await generateText({
      model: process.env.AI_VISIT_MODEL?.trim() || "google/gemini-3.8-flash",
      output: Output.object({ schema: extractedVisitSchema }),
      instructions: `${VISIT_EXTRACTION_PROMPT}\n\n${householdContext(input)}`,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: extractionRequestText(input) },
            {
              type: "file",
              data: input.bytes,
              mediaType: input.mimeType,
              filename: input.filename,
            },
          ],
        },
      ],
    });
    if (!result.output) {
      throw new HttpError(502, "extract_failed", "The document could not be read. Nothing was saved. You can enter the visit by hand.");
    }
    return result.output;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, "extract_failed", "The document could not be read. Nothing was saved. You can enter the visit by hand.");
  }
}

async function extractVisitWithOpenRouter(input: VisitExtractRequest): Promise<ExtractedVisitFields> {
  try {
    const { text } = await openRouterChat({
      model: openRouterModels().extract,
      provider: { ...openRouterPrivacy, only: ["google-vertex", "google-ai-studio"] },
      plugins: input.mimeType === "application/pdf" ? [{ id: "file-parser", pdf: { engine: "native" } }] : undefined,
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "visit_extraction",
          strict: true,
          schema: visitJsonSchema,
        },
      },
      messages: [
        { role: "system", content: `${VISIT_EXTRACTION_PROMPT}\n\n${householdContext(input)}` },
        {
          role: "user",
          content: [
            { type: "text", text: extractionRequestText(input) },
            fileContentPart(input.filename, input.mimeType, input.bytes),
          ],
        },
      ],
    });
    const parsed = extractedVisitSchema.safeParse(parseJsonObject(text));
    if (!parsed.success) {
      throw new HttpError(502, "extract_failed", "The document could not be read. Nothing was saved. You can enter the visit by hand.");
    }
    return parsed.data;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, "extract_failed", "The document could not be read. Nothing was saved. You can enter the visit by hand.");
  }
}

function extractionRequestText(input: VisitExtractRequest) {
  return [
    "Upstream document context:",
    `- filename: ${input.filename}`,
    `- document_type: ${input.documentType ?? "unknown"}`,
    "",
    "Output schema notes:",
    "- careSetting and encounterModality are independent. Do not collapse them into modality.",
    "- modality is the stored CareUnfold value derived from careSetting + encounterModality when needed: home+in_person → home_visit; telehealth_video → telehealth_video; phone → phone; in_person (non-home) → in_person_outpatient.",
    "- providerRole in the stored fields is physician, nurse, therapist, or other. Richer roles belong in providers[].role.",
    "- allergyInformationStatus and medicationInformationStatus are required semantics: an empty allergies or medications array never means none were reported.",
    "- allergies[].severity for the stored form is mild, moderate, or anaphylactic. Put mild/moderate/severe/unknown in extractionSeverity; put anaphylaxis in reactionType.",
    "- medications[].kind for the stored form is prescription or supplement. Put prescription/over_the_counter/supplement/other/unknown in extractionKind.",
    "- chiefComplaint holds patient-attributed wording when available; reason holds any documented reason for visit. Set chiefComplaintSource accordingly.",
    "- Financial amounts are out of scope for this agent.",
  ].join("\n");
}

function householdContext(input: VisitExtractRequest) {
  const people = input.patients.map((person) => `${person.givenName} ${person.familyName}`.trim()).filter(Boolean);
  const clinicians = input.clinicians.map((person) => `${person.displayName} (${person.role})`.trim()).filter(Boolean);
  const parts = [];
  if (people.length > 0) {
    parts.push(
      `Known household patients: ${people.join("; ")}. If the document names one of these people, return that exact name. Do not assign the document to a household member from surname or account ownership alone.`,
    );
  }
  if (clinicians.length > 0) {
    parts.push(
      `Known clinicians, nurses, and therapists: ${clinicians.join("; ")}. If the document names one of these people, return that exact display name.`,
    );
  }
  return parts.join(" ");
}

type JsonSchema = Record<string, unknown>;
const nullableString: JsonSchema = { type: ["string", "null"] };
const nullableEnum = (values: readonly string[]): JsonSchema => ({ type: ["string", "null"], enum: [...values, null] });
const stringEnum = (values: readonly string[]): JsonSchema => ({ type: "string", enum: values });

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

export const visitJsonSchema = strictObject({
  ...nullableStrings("patientName", "visitDate", "startTime", "provider", "location", "reason", "chiefComplaint"),
  providerRole: nullableEnum(STORED_PROVIDER_ROLES),
  modality: nullableEnum(STORED_MODALITIES),
  allergies: {
    type: ["array", "null"],
    items: strictObject({
      substance: { type: "string" },
      severity: stringEnum(["mild", "moderate", "anaphylactic"]),
      ...nullableStrings("reaction", "reactionType", "classification", "verificationStatus", "documentationDate", "clinicalStatus"),
      source: nullableEnum(SOURCE_ATTRIBUTIONS),
      extractionSeverity: nullableEnum(ALLERGY_SEVERITIES),
    }),
  },
  medications: {
    type: ["array", "null"],
    items: strictObject({
      name: { type: "string" },
      dosage: nullableString,
      kind: stringEnum(["prescription", "supplement"]),
      ...nullableStrings(
        "brandOrGeneric",
        "strength",
        "dose",
        "doseUnit",
        "route",
        "frequency",
        "asNeeded",
        "startDate",
        "endDate",
        "documentationDate",
      ),
      status: nullableEnum(MEDICATION_STATUSES),
      source: nullableEnum(SOURCE_ATTRIBUTIONS),
      extractionKind: nullableEnum(MEDICATION_KINDS),
    }),
  },
  extractionStatus: nullableEnum(EXTRACTION_STATUSES),
  careSetting: nullableEnum(CARE_SETTINGS),
  encounterModality: nullableEnum(ENCOUNTER_MODALITIES),
  encounterStatus: nullableEnum(ENCOUNTER_STATUSES),
  ...nullableStrings("endTime", "serviceStartDate", "serviceEndDate", "admissionDate", "dischargeDate", "scheduledDate", "scheduledTime"),
  chiefComplaintSource: nullableEnum(SOURCE_ATTRIBUTIONS),
  allergyInformationStatus: nullableEnum(ALLERGY_INFORMATION_STATUSES),
  medicationInformationStatus: nullableEnum(MEDICATION_INFORMATION_STATUSES),
  parties: strictObject(nullableStrings("medicalRecordNumber", "accountReference", "encounterReference", "dateOfBirth"), true),
  providers: {
    type: ["array", "null"],
    items: strictObject({
      ...nullableStrings("name", "credentials", "relationship", "facility", "npi"),
      role: stringEnum(PROVIDER_ROLES),
    }),
  },
  diagnoses: {
    type: ["array", "null"],
    items: strictObject({
      ...nullableStrings("description", "code", "codeSystem", "status", "encounterReference"),
      source: stringEnum(SOURCE_ATTRIBUTIONS),
    }),
  },
  evidence: {
    type: ["array", "null"],
    items: strictObject({
      fieldPath: { type: "string" },
      page: { type: ["integer", "null"] },
      label: nullableString,
      printedValue: nullableString,
      source: stringEnum(SOURCE_ATTRIBUTIONS),
      status: stringEnum(FIELD_STATUSES),
    }),
  },
  issues: {
    type: ["array", "null"],
    items: strictObject({
      code: stringEnum(VISIT_EXTRACTION_ISSUE_CODES),
      detail: { type: "string" },
    }),
  },
});
