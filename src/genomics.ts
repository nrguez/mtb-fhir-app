/*
 * Builds display data for the gene variants panel: longitudinal variant
 * findings from Observations (LOINC 69548-6, category GE), each resolved to
 * its Specimen through Observation.specimen for the specimen type.
 * Only variant results are shown; dates without a variant result are not.
 * Nothing is inferred from dates or labels. Recorded values only.
 */

type Json = Record<string, unknown>;

export const VARIANT_ASSESSMENT_LOINC = "69548-6";
export const GENETICS_CATEGORY = "http://terminology.hl7.org/CodeSystem/v2-0074|GE";

const LOINC_DISCRETE_VARIANT = "81252-9";
const LOINC_GENE_STUDIED = "48018-6";
const LOINC_PROTEIN_CHANGE = "48005-3";
const LOINC_VAF = "81258-6";
const LOINC_CLINICAL_SIGNIFICANCE = "53037-8";
const LOINC_AMINO_ACID_CHANGE_TYPE = "48006-1";

export type VariantSample = {
  key: string;
  /** Collection date of the Specimen, else the result date. */
  date?: string;
  /** Specimen type as recorded, e.g. "Plasma". */
  type: string;
  bodySite?: string;
  /** Blood-derived sample (plasma, serum, blood, cfDNA/ctDNA). */
  liquid: boolean;
};

export type VariantResult = {
  /** Variant allele frequency as a fraction (0.42 = 42%). */
  vaf?: number;
  /** Recorded presence value, e.g. "Present" or "Absent". */
  presence?: string;
  date?: string;
};

export type VariantRow = {
  key: string;
  gene?: string;
  protein?: string;
  label: string;
  consequence?: string;
  classification?: string;
  /** 5 = pathogenic … 1 = benign; undefined when not recorded. */
  classRank?: number;
  results: Record<string, VariantResult>;
};

export type VariantSummary = {
  samples: VariantSample[];
  variants: VariantRow[];
};

function asRecord(value: unknown): Json | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function conceptText(value: unknown): string | undefined {
  const concept = asRecord(value);
  if (!concept) return undefined;
  const coding = asArray(concept.coding).map(asRecord);
  return (
    text(concept.text) ??
    coding.map((item) => text(item?.display)).find(Boolean) ??
    coding.map((item) => text(item?.code)).find(Boolean)
  );
}

function conceptCodes(value: unknown): string[] {
  return asArray(asRecord(value)?.coding)
    .map((item) => text(asRecord(item)?.code))
    .filter((code): code is string => Boolean(code));
}

function reference(value: unknown): string | undefined {
  return text(asRecord(value)?.reference);
}

function findComponent(
  observation: Json,
  match: { code?: string; name?: RegExp },
): Json | undefined {
  return asArray(observation.component)
    .map(asRecord)
    .find((component) => {
      if (!component) return false;
      if (match.code && conceptCodes(component.code).includes(match.code)) {
        return true;
      }
      return Boolean(
        match.name && match.name.test(conceptText(component.code) ?? ""),
      );
    });
}

function componentText(component?: Json): string | undefined {
  if (!component) return undefined;
  return (
    text(component.valueString) ??
    conceptText(component.valueCodeableConcept)
  );
}

function vafFraction(component?: Json): number | undefined {
  const quantity = asRecord(component?.valueQuantity);
  const value = quantity?.value;
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const unit = `${text(quantity?.unit) ?? ""} ${text(quantity?.code) ?? ""}`;
  // Stored as a fraction per the data model; accept explicit percentages too.
  return unit.includes("%") ? value / 100 : value;
}

function classificationRank(classification?: string): number | undefined {
  if (!classification) return undefined;
  const explicit = /class\s*([1-5])/i.exec(classification);
  if (explicit) return Number(explicit[1]);
  const lower = classification.toLowerCase();
  if (lower.includes("likely pathogenic")) return 4;
  if (lower.includes("pathogenic")) return 5;
  if (lower.includes("uncertain") || /\bvus\b/.test(lower)) return 3;
  if (lower.includes("likely benign")) return 2;
  if (lower.includes("benign")) return 1;
  return undefined;
}

function observationDate(observation: Json): string | undefined {
  return (
    text(observation.effectiveDateTime) ??
    text(asRecord(observation.effectivePeriod)?.start) ??
    text(observation.issued)
  );
}

function isLiquid(type: string): boolean {
  return /plasma|serum|blood|ctdna|cfdna|liquid/i.test(type);
}

export type VariantDetail = {
  gene?: string;
  protein?: string;
  label: string;
  consequence?: string;
  classification?: string;
  classRank?: number;
  /** Variant allele frequency as a fraction (0.42 = 42%). */
  vaf?: number;
  presence?: string;
};

/** The recorded components of one variant Observation (LOINC 69548-6). */
export function readVariant(observation: Json): VariantDetail | undefined {
  if (!conceptCodes(observation.code).includes(VARIANT_ASSESSMENT_LOINC)) {
    return undefined;
  }
  const gene = componentText(findComponent(observation, { code: LOINC_GENE_STUDIED }));
  const protein = componentText(
    findComponent(observation, { code: LOINC_PROTEIN_CHANGE }),
  );
  const discrete = componentText(
    findComponent(observation, { code: LOINC_DISCRETE_VARIANT }),
  );
  const classification = componentText(
    findComponent(observation, {
      code: LOINC_CLINICAL_SIGNIFICANCE,
      name: /classification|clinical significance/i,
    }),
  );
  return {
    gene,
    protein,
    label:
      [gene, protein].filter(Boolean).join(" ") ||
      discrete ||
      conceptText(observation.code) ||
      "Variant",
    consequence: componentText(
      findComponent(observation, {
        code: LOINC_AMINO_ACID_CHANGE_TYPE,
        name: /consequence/i,
      }),
    ),
    classification,
    classRank: classificationRank(classification),
    vaf: vafFraction(findComponent(observation, { code: LOINC_VAF })),
    presence: conceptText(observation.valueCodeableConcept),
  };
}

export function buildVariantSummary(
  variantObservations: Json[],
  specimens: Json[],
): VariantSummary {
  const specimenById = new Map<string, Json>();
  for (const specimen of specimens) {
    const id = text(specimen.id);
    if (id) specimenById.set(`Specimen/${id}`, specimen);
  }

  const samples = new Map<string, VariantSample>();
  const sampleFor = (specimenRef: string | undefined, fallbackDate?: string) => {
    const key = specimenRef ?? `unspecified:${fallbackDate ?? "undated"}`;
    const existing = samples.get(key);
    if (existing) return existing;
    const specimen = specimenRef ? specimenById.get(specimenRef) : undefined;
    const collection = asRecord(specimen?.collection);
    const type =
      conceptText(specimen?.type) ??
      (specimenRef ? "Specimen type not recorded" : "Specimen not recorded");
    const sample: VariantSample = {
      key,
      date:
        text(collection?.collectedDateTime) ??
        text(asRecord(collection?.collectedPeriod)?.start) ??
        fallbackDate,
      type,
      bodySite: conceptText(collection?.bodySite),
      liquid: isLiquid(type),
    };
    samples.set(key, sample);
    return sample;
  };

  const variants = new Map<string, VariantRow>();
  for (const observation of variantObservations) {
    const variant = readVariant(observation);
    if (!variant) continue;
    const date = observationDate(observation);
    const sample = sampleFor(reference(observation.specimen), date);
    const { gene, protein, label, classification, consequence } = variant;
    const key = (gene && protein ? `${gene} ${protein}` : label).toLowerCase();

    const row: VariantRow = variants.get(key) ?? {
      key,
      gene,
      protein,
      label,
      results: {},
    };
    row.consequence ??= consequence;
    // Keep the classification recorded on the most recent result.
    const previousDate = Object.values(row.results)
      .map((result) => result.date ?? "")
      .sort()
      .at(-1);
    if (classification && (!row.classification || (date ?? "") >= (previousDate ?? ""))) {
      row.classification = classification;
      row.classRank = classificationRank(classification);
    }
    row.results[sample.key] = {
      vaf: variant.vaf,
      presence: variant.presence,
      date,
    };
    variants.set(key, row);
  }

  return {
    samples: [...samples.values()].sort((left, right) =>
      (left.date ?? "").localeCompare(right.date ?? ""),
    ),
    variants: [...variants.values()].sort(
      (left, right) =>
        (right.classRank ?? 0) - (left.classRank ?? 0) ||
        left.label.localeCompare(right.label),
    ),
  };
}
