/**
 * Three-layer ontology for Craft Context self-evolution.
 *
 * This module is the single code-side vocabulary for the three layers described
 * in CONTEXT.md: objects (what exists), relations (how objects connect), and
 * actions (what the governed loop may do). It is deliberately a type/constant
 * module: it does not grant authority, write records, or make policy decisions.
 *
 * It re-exports existing closed vocabularies instead of inventing new concepts.
 */

import type { AssetKind, WorldEntityKind, WorldRelationKind } from "./types.ts";

/** Object layer: addressable, versionable, auditable record kinds. */
export const ONTOLOGY_OBJECT_KINDS = ["world_entity", "world_relation", "scenario", "evidence", "artifact", "receipt", "governance_record"] as const;
export type OntologyObjectKind = typeof ONTOLOGY_OBJECT_KINDS[number];

/** Concept layer: the six shared concept kinds from ADR-0029 / ADR-0032. */
export const CONCEPT_KINDS = ["fact", "rule", "decision", "term", "preference", "procedure"] as const;
export type ConceptKind = typeof CONCEPT_KINDS[number];

/** Asset kinds are domain-routed forms of concepts plus governed work products. */
export const ASSET_KINDS: readonly AssetKind[] = ["decision", "fact", "rule", "preference", "procedure", "acceptance", "diagnostic", "script_artifact", "note"];

/** World-model entity layer (existing closed vocabulary). */
export const WORLD_ENTITY_KINDS: readonly WorldEntityKind[] = ["device", "device_runtime", "application", "application_instance", "system", "cluster", "cluster_node", "service_instance", "system_connection", "product", "surface", "page", "endpoint", "artifact", "procedure", "assertion", "evidence", "note", "unknown"];

/** Relation layer: existing typed relations. Only explicit execution relations form runnable paths. */
export const WORLD_RELATION_KINDS: readonly WorldRelationKind[] = ["runs_on", "hosts", "accesses", "realized_by", "exposes", "contains", "accessed_via", "applies_to", "uses", "verified_by", "evidenced_by", "about", "supersedes", "derived_from", "scoped_to", "same_as", "instance_of"];
export type OntologyRelationKind = WorldRelationKind;

/** Action layer: the governed loop's bounded moves. Actions never self-authorize. */
export const ONTOLOGY_ACTION_KINDS = ["accumulate", "classify", "verify", "promote", "reuse", "feedback", "degrade", "revoke", "rollback", "dream", "meta_evolve"] as const;
export type OntologyActionKind = typeof ONTOLOGY_ACTION_KINDS[number];

/** Value Gate actions stay the single entry vocabulary for writes. */
export const VALUE_GATE_ACTIONS = ["store_as_fact", "store_as_preference", "candidate_procedure", "candidate_mod", "ignore", "needs_review"] as const;
export type ValueGateAction = typeof VALUE_GATE_ACTIONS[number];

/** Mapping from Value Gate outcomes to concept kinds. `null` means no durable claim. */
export const VALUE_GATE_CONCEPT: Readonly<Record<ValueGateAction, ConceptKind | null>> = {
  store_as_fact: "fact",
  store_as_preference: "preference",
  candidate_procedure: "procedure",
  candidate_mod: "rule",
  ignore: null,
  needs_review: null,
};
