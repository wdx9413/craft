import assert from "node:assert/strict";
import test from "node:test";
import {
  ASSET_KINDS,
  CONCEPT_KINDS,
  ONTOLOGY_ACTION_KINDS,
  VALUE_GATE_ACTIONS,
  VALUE_GATE_CONCEPT,
  WORLD_ENTITY_KINDS,
  WORLD_RELATION_KINDS,
} from "../core/self-evolution/ontology.ts";
import { ASSET_KIND_DOMAIN } from "../core/self-evolution/types.ts";
import { EVOLUTION_VALUE_ACTIONS } from "../core/evolution-value-gate.ts";

test("ontology keeps object, relation and action vocabularies distinct", () => {
  assert.equal(new Set(ONTOLOGY_ACTION_KINDS).size, ONTOLOGY_ACTION_KINDS.length);
  assert.equal(new Set(WORLD_ENTITY_KINDS).size, WORLD_ENTITY_KINDS.length);
  assert.equal(new Set(WORLD_RELATION_KINDS).size, WORLD_RELATION_KINDS.length);
  assert.deepEqual([...VALUE_GATE_ACTIONS], [...EVOLUTION_VALUE_ACTIONS]);
  assert.deepEqual(CONCEPT_KINDS, ["fact", "rule", "decision", "term", "preference", "procedure"]);
});

test("every asset kind maps to a domain and every value gate outcome maps to a concept or null", () => {
  for (const kind of ASSET_KINDS) assert(ASSET_KIND_DOMAIN[kind], `missing domain for ${kind}`);
  for (const action of VALUE_GATE_ACTIONS) {
    assert(Object.hasOwn(VALUE_GATE_CONCEPT, action), `missing concept mapping for ${action}`);
  }
  assert.equal(VALUE_GATE_CONCEPT.ignore, null);
  assert.equal(VALUE_GATE_CONCEPT.needs_review, null);
});
