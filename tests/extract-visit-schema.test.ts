import { describe, expect, it } from "vitest";
import {
  extractedVisitSchema,
  normalizeVisitExtraction,
  storedModalityFor,
  storedProviderRoleFor,
  visitExtractionWarnings,
  visitJsonSchema,
} from "@/server/ai/extract-visit";

type JsonObject = { properties: Record<string, unknown>; required: string[] };

describe("visit extraction schema", () => {
  it("keeps the strict JSON schema and the parser in step at the root", () => {
    const root = visitJsonSchema as unknown as JsonObject;
    expect([...root.required].sort()).toEqual(Object.keys(root.properties).sort());
    expect(Object.keys(root.properties).sort()).toEqual(Object.keys(extractedVisitSchema.shape).sort());
  });

  it("still accepts a result in the original, narrower shape", () => {
    const parsed = extractedVisitSchema.safeParse({
      patientName: "Avery Quinn",
      visitDate: "2026-10-03",
      startTime: "09:30",
      provider: "Dr. Rivera",
      providerRole: "physician",
      modality: "in_person_outpatient",
      location: "Harbor Clinic",
      reason: null,
      chiefComplaint: "Sore throat",
      allergies: [{ substance: "Penicillin", severity: "moderate" }],
      medications: [{ name: "Ibuprofen", dosage: "200 mg", kind: "prescription" }],
    });
    expect(parsed.success).toBe(true);
  });
});

describe("storedModalityFor", () => {
  it("keeps care setting and encounter modality as separate dimensions", () => {
    expect(storedModalityFor("outpatient", "telehealth_video")).toBe("telehealth_video");
    expect(storedModalityFor("outpatient", "phone")).toBe("phone");
    expect(storedModalityFor("home", "in_person")).toBe("home_visit");
    expect(storedModalityFor("emergency_department", "in_person")).toBe("in_person_outpatient");
    expect(storedModalityFor("inpatient", "in_person")).toBe("in_person_outpatient");
    expect(storedModalityFor("outpatient", "unknown")).toBeNull();
    expect(storedModalityFor("outpatient", "asynchronous_digital")).toBeNull();
  });
});

describe("storedProviderRoleFor", () => {
  it("maps the richer provider roles onto the stored visit form roles", () => {
    expect(storedProviderRoleFor("physician")).toBe("physician");
    expect(storedProviderRoleFor("nurse_practitioner")).toBe("nurse");
    expect(storedProviderRoleFor("physician_assistant")).toBe("other");
    expect(storedProviderRoleFor("dentist")).toBe("other");
    expect(storedProviderRoleFor("unknown")).toBeNull();
  });
});

describe("normalizeVisitExtraction", () => {
  it("derives the stored modality from careSetting and encounterModality", () => {
    const normalized = normalizeVisitExtraction(
      extractedVisitSchema.parse({
        patientName: "Avery Quinn",
        visitDate: "2026-10-03",
        startTime: null,
        provider: null,
        providerRole: null,
        modality: null,
        location: "Home",
        reason: null,
        chiefComplaint: null,
        allergies: [],
        medications: [],
        careSetting: "home",
        encounterModality: "in_person",
        providers: [{ name: "Sam Lee", credentials: "NP", role: "nurse_practitioner", relationship: "rendering", facility: null, npi: null }],
        allergyInformationStatus: "not_documented",
        medicationInformationStatus: "not_documented",
      }),
    );
    expect(normalized.modality).toBe("home_visit");
    expect(normalized.provider).toBe("Sam Lee");
    expect(normalized.providerRole).toBe("nurse");
    expect(normalized.allergies).toEqual([]);
    expect(normalized.medications).toEqual([]);
  });

  it("does not treat empty allergy or medication arrays as confirmed negatives", () => {
    const empty = normalizeVisitExtraction(
      extractedVisitSchema.parse({
        patientName: null,
        visitDate: null,
        startTime: null,
        provider: null,
        providerRole: null,
        modality: null,
        location: null,
        reason: null,
        chiefComplaint: null,
        allergies: [],
        medications: [],
      }),
    );
    expect(empty.allergyInformationStatus).toBe("not_documented");
    expect(empty.medicationInformationStatus).toBe("not_documented");
    expect(visitExtractionWarnings(empty)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("empty list does not mean the patient has no allergies"),
        expect.stringContaining("empty list does not mean the patient takes no medications"),
      ]),
    );

    const explicitNone = normalizeVisitExtraction(
      extractedVisitSchema.parse({
        patientName: null,
        visitDate: null,
        startTime: null,
        provider: null,
        providerRole: null,
        modality: null,
        location: null,
        reason: null,
        chiefComplaint: null,
        allergies: [],
        medications: [],
        allergyInformationStatus: "no_known_allergies",
        medicationInformationStatus: "no_medications_reported",
      }),
    );
    expect(explicitNone.allergies).toEqual([]);
    expect(explicitNone.medications).toEqual([]);
    expect(visitExtractionWarnings(explicitNone)).toEqual(
      expect.arrayContaining([
        "The document states no known allergies.",
        "The document states no medications were reported.",
      ]),
    );
  });

  it("maps anaphylaxis reactions and richer medication kinds onto the stored rows", () => {
    const normalized = normalizeVisitExtraction(
      extractedVisitSchema.parse({
        patientName: null,
        visitDate: null,
        startTime: null,
        provider: null,
        providerRole: null,
        modality: null,
        location: null,
        reason: null,
        chiefComplaint: null,
        allergyInformationStatus: "allergies_documented",
        medicationInformationStatus: "medications_documented",
        allergies: [
          {
            substance: "Peanuts",
            severity: "moderate",
            extractionSeverity: "severe",
            reactionType: "anaphylaxis",
            reaction: null,
            classification: null,
            source: "clinician_documented",
            verificationStatus: null,
            documentationDate: null,
            clinicalStatus: null,
          },
        ],
        medications: [
          {
            name: "Vitamin D",
            dosage: null,
            kind: "prescription",
            extractionKind: "supplement",
            strength: "1000 IU",
            dose: null,
            doseUnit: null,
            route: null,
            frequency: "daily",
            asNeeded: null,
            status: "active",
            startDate: null,
            endDate: null,
            source: "patient_reported",
            documentationDate: null,
            brandOrGeneric: null,
          },
        ],
      }),
    );
    expect(normalized.allergies?.[0]).toMatchObject({ substance: "Peanuts", severity: "anaphylactic" });
    expect(normalized.medications?.[0]).toMatchObject({ name: "Vitamin D", kind: "supplement", dosage: "1000 IU daily" });
  });
});
