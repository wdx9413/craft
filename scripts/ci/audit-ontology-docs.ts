#!/usr/bin/env node
/**
 * Ontology / documentation consistency audit.
 *
 * `craft-common-ontology` is the shared concept taxonomy that Knowledge, Memory
 * and Experience all map into. `docs/domain/concepts.md` is the human-readable
 * ownership map. They can drift silently: a concept is added to the code
 * taxonomy and no document mentions it, or a document keeps describing a
 * concept that was renamed.
 *
 * This audit reads the real `CONCEPT_KINDS` from the installed package and
 * fails when `docs/domain/concepts.md` does not mention every concept kind.
 * It is intentionally one-directional: the document may discuss more than the
 * taxonomy (Trace, Evaluation Contract, ...), but it must not omit a taxonomy
 * concept.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CONCEPT_KINDS } from "craft-common-ontology";

const root = resolve(import.meta.dirname, "..", "..");
const documentPath = resolve(root, "docs/domain/concepts.md");
const document = readFileSync(documentPath, "utf8");

const missing = CONCEPT_KINDS.filter((kind) => !new RegExp(`\\b${kind}\\b`, "u").test(document));

if (missing.length) {
  for (const kind of missing) console.error(`ontology-docs: docs/domain/concepts.md does not mention concept "${kind}"`);
  console.error(`ontology-docs audit: ${missing.length} concept(s) undocumented`);
  process.exitCode = 1;
} else {
  console.log(`ontology-docs audit: clean (${CONCEPT_KINDS.length} concept kinds documented)`);
}
