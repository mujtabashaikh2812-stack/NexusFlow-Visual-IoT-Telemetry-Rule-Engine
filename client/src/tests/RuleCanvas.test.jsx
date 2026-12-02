import { createElement, useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AlertNotificationToast from "../components/alerts/AlertNotificationToast.jsx";
import RuleCanvas from "../components/canvas/RuleCanvas.jsx";
import RuleTemplatesModal from "../components/templates/RuleTemplatesModal.jsx";

const flow = vi.hoisted(() => ({ props: null }));

vi.mock("@xyflow/react", () => ({
  addEdge: (edge, edges) => [...edges, edge],
  Background: () => null,
  BackgroundVariant: { Dots: "dots" },
  Handle: () => null,
  MarkerType: { ArrowClosed: "arrowclosed" },
  MiniMap: () => null,
  Position: { Left: "left", Right: "right", Top: "top", Bottom: "bottom" },
  ReactFlow: (props) => {
    flow.props = props;
    return createElement(
      "div",
      { "aria-label": "Rule flow" },
      props.nodes.map((node) => {
        const Node = props.nodeTypes[node.type];
        return createElement(Node, {
          key: node.id,
          id: node.id,
          data: node.data,
        });
      }),
    );
  },
  ReactFlowProvider: ({ children }) => children,
  useEdgesState: (initialEdges) => {
    const [edges, setEdges] = useState(initialEdges);
    return [edges, setEdges, vi.fn()];
  },
  useNodesState: (initialNodes) => {
    const [nodes, setNodes] = useState(initialNodes);
    return [nodes, setNodes, vi.fn()];
  },
  useReactFlow: () => ({
    fitView: vi.fn(),
    screenToFlowPosition: (position) => position,
    updateNodeData: vi.fn(),
    zoomIn: vi.fn(),
    zoomOut: vi.fn(),
  }),
}));

describe("RuleCanvas", () => {
  beforeEach(() => {
    window.localStorage.clear();
    flow.props = null;
  });

  afterEach(() => {
    cleanup();
  });

  it("renders the initial source, threshold, and alert nodes", () => {
    render(
      <RuleCanvas
        graphRef={{ current: { nodes: [], edges: [] } }}
        isConnected={false}
        isAnomalyActive={false}
        liveValues={{}}
        onPersistenceChange={vi.fn()}
      />,
    );

    expect(screen.getByRole("article", { name: "Data source node" })).toBeTruthy();
    expect(
      screen.getByRole("article", { name: "Threshold comparator node" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("article", { name: "Action alert dispatcher node" }),
    ).toBeTruthy();
  });

  it("converts a palette drop into a positioned node", () => {
    render(
      <RuleCanvas
        graphRef={{ current: { nodes: [], edges: [] } }}
        isConnected={false}
        isAnomalyActive={false}
        liveValues={{}}
        onPersistenceChange={vi.fn()}
      />,
    );
    const dataTransfer = {
      dropEffect: "",
      getData: (key) =>
        ({
          "application/reactflow": "action",
          "application/reactflow-label": "Notify operator",
        })[key] ?? "",
    };
    const event = {
      dataTransfer,
      clientX: 120,
      clientY: 240,
      preventDefault: vi.fn(),
    };

    act(() => flow.props.onDragOver(event));
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(dataTransfer.dropEffect).toBe("copy");

    act(() => flow.props.onDrop(event));

    expect(event.preventDefault).toHaveBeenCalledTimes(2);
    expect(
      screen.getAllByRole("article", { name: "Action alert dispatcher node" }),
    ).toHaveLength(2);
    expect(
      screen.getAllByRole("textbox", { name: "Alert message template" }),
    ).toHaveLength(2);
    expect(flow.props.nodes.at(-1).position).toEqual({ x: 120, y: 240 });
  });
});

describe("AlertNotificationToast", () => {
  afterEach(() => {
    cleanup();
  });

  it("shows a triggered alert and dismisses it on request", () => {
    render(
      <AlertNotificationToast
        notification={{
          receivedAt: "2026-12-01T10:00:00.000Z",
          payload: { message: "Turbine temperature exceeded the limit" },
        }}
      />,
    );

    expect(
      screen.getByRole("alert").textContent,
    ).toContain("Turbine temperature exceeded the limit");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss rule alert" }));

    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("RuleTemplatesModal", () => {
  afterEach(() => {
    cleanup();
  });

  it("opens on request and notifies the parent when closed", () => {
    const onClose = vi.fn();
    const onSelectTemplate = vi.fn();
    const { rerender } = render(
      <RuleTemplatesModal
        isOpen={false}
        onClose={onClose}
        onSelectTemplate={onSelectTemplate}
      />,
    );

    expect(screen.queryByRole("dialog")).toBeNull();

    rerender(
      <RuleTemplatesModal
        isOpen
        onClose={onClose}
        onSelectTemplate={onSelectTemplate}
      />,
    );

    expect(screen.getByRole("dialog", { name: "Start with a template" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close rule templates" }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
