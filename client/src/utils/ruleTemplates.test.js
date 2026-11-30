import assert from "node:assert/strict";
import test from "node:test";
import { deserializeGraph, serializeGraph } from "./graphSerializer.js";
import {
  createRuleTemplateGraph,
  RULE_TEMPLATES,
} from "./ruleTemplates.js";

test("every rule template is a valid, connected graph", () => {
  assert.ok(
    RULE_TEMPLATES.some(
      ({ name }) => name === "Turbine Overheat Protection",
    ),
  );
  assert.ok(
    RULE_TEMPLATES.some(
      ({ name }) => name === "Boiler Pressure Spike Alarm",
    ),
  );

  for (const template of RULE_TEMPLATES) {
    const graph = createRuleTemplateGraph(template.id);

    assert.doesNotThrow(() => serializeGraph(graph.nodes, graph.edges));
    assert.equal(graph.nodes.length, 3);
    assert.equal(graph.edges.length, 2);
    assert.deepEqual(
      graph.nodes.map(({ type }) => type),
      ["source", "threshold", "action"],
    );
    assert.deepEqual(
      graph.edges.map(({ source, target }) => [source, target]),
      [
        [graph.nodes[0].id, graph.nodes[1].id],
        [graph.nodes[1].id, graph.nodes[2].id],
      ],
    );
    assert.deepEqual(deserializeGraph(JSON.stringify(graph)), graph);
  }
});

test("each selection gets an independent graph and unknown templates fail clearly", () => {
  const first = createRuleTemplateGraph("turbine-overheat");
  const second = createRuleTemplateGraph("turbine-overheat");
  first.nodes[0].data.device = "Boiler";

  assert.equal(second.nodes[0].data.device, "Turbine");
  assert.throws(
    () => createRuleTemplateGraph("not-a-template"),
    /Unknown rule template/,
  );
});
