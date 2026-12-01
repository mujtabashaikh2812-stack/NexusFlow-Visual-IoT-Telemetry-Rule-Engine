import { deserializeGraph, serializeGraph } from "../utils/graphSerializer.js";
import { describe, expect, it } from "vitest";

describe("graph edge serialization", () => {
  it("restores edge topology, handles, and display metadata", () => {
    const nodes = [
      { id: "source", type: "source", position: { x: 10, y: 20 }, data: {} },
      { id: "threshold", type: "threshold", position: { x: 220, y: 20 }, data: {} },
      { id: "alert", type: "action", position: { x: 430, y: 20 }, data: {} },
    ];
    const edges = [
      {
        id: "source-threshold",
        source: "source",
        target: "threshold",
        sourceHandle: "temperature",
        targetHandle: "input",
        type: "glowing",
        markerEnd: { type: "arrowclosed", color: "#818cf8" },
        data: { condition: { operator: ">", threshold: 80 } },
      },
      {
        id: "threshold-alert",
        source: "threshold",
        target: "alert",
        sourceHandle: "true",
        targetHandle: "input",
        type: "smoothstep",
        label: "condition met",
      },
    ];

    const serialized = serializeGraph(nodes, edges);
    const restored = deserializeGraph(JSON.stringify(serialized));

    expect(restored).toEqual({ nodes, edges });
    expect(restored.edges).not.toBe(edges);
    expect(restored.edges[0].data).not.toBe(edges[0].data);
  });

  it("rejects edges whose source or target does not exist", () => {
    const nodes = [
      { id: "source", type: "source", position: { x: 0, y: 0 }, data: {} },
    ];

    expect(() =>
      serializeGraph(nodes, [
        { id: "bad-source", source: "missing", target: "source" },
      ]),
    ).toThrow(/unknown source node/);
    expect(() =>
      deserializeGraph(
        JSON.stringify({
          nodes,
          edges: [{ id: "bad-target", source: "source", target: "missing" }],
        }),
      ),
    ).toThrow(/unknown target node/);
  });
});
