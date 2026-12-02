# Molecular Tumor Board App

A clinical workspace for multidisciplinary **molecular tumor boards (MTB)**. It is designed with a special
focus on the requirements of lymphoma cases, but it can serve any MTB. It brings a patient's
diagnoses, treatments, diagnostic reports, genomic variants and previous board decisions into one view, and
lets the board record its conclusion as a structured, standards-based report.

The app is built on **HL7 FHIR R4**: every piece of data it shows is read from a FHIR server.

> **Synthetic data only.** All patients and records are fictional. The app is a demonstrator, not a medical device,
> and it gives no clinical recommendations.

![Meeting workspace: patient timeline, clinical record and MTB report with gene variants](assets/screenshots/meeting-workspace-timeline.png)

## Background

This app was built for the **FHIR App challenge by [Medblocks](https://medblocks.com/fhir-challenge)**, which ran
for 14 days.

The idea draws on my own research: my master's thesis and the resulting paper,

> Rodríguez Ruiz N, Abd Own S, Ekström Smedby K, Eloranta S, Koch S, Wästerlid T, Krstic A, Boman M.
> *Data-driven support to decision-making in molecular tumour boards for lymphoma: A design science
> approach.* Front. Oncol. 2022;12:984021.
> [doi:10.3389/fonc.2022.984021](https://doi.org/10.3389/fonc.2022.984021)

That work, and more recent studies in the field, describe many features an MTB support system needs
that this demo does not include. The app is therefore a focused prototype, not a complete solution.

**What it addresses**
- **Meeting preparation.** Today, information for a board meeting is gathered from many separate
  systems. The app brings it together for each patient.
- **Seeing everything at once.** Diagnoses, treatments, reports, gene variants and earlier board
  decisions are shown together on one timeline and in one workspace.
- **A foundation for clinical practice.** Many hospitals review MTB cases only retrospectively, for
  research and learning. A live workspace with structured outputs is a step towards using this
  information during the meeting itself.
- **Semi-structured reporting.** The board's report is saved as a FHIR `Composition`. Recorded
  facts (patient, participants, gene variants) are generated and linked, and the discussion and
  conclusion are free text.

**Assumptions**
- All data sources and the data pipeline that feeds the FHIR server are assumed to exist already.
  The app expects the right resources to be on the server, correctly linked and coded
  (SNOMED CT, LOINC, ICD-10, ATC/RxNorm, HGVS). Without that, the views might be incomplete.

## Architecture

- **Runtime and build:** [Bun](https://bun.sh) serves the React app and the FHIR endpoint from one
  process.
- **Frontend:** React 19 + TypeScript, plain CSS. Fonts are self-hosted (`src/fonts`).
- **Queries:** standard FHIR REST searches

---

Synthetic demonstration project. Not for clinical use.
