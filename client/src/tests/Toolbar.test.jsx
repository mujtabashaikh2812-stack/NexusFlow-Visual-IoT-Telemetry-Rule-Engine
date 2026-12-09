import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import Toolbar from "../components/header/Toolbar.jsx";

const graph = {
  nodes: [{ id: "source", type: "source", position: { x: 10, y: 20 }, data: {} }],
  edges: [],
};

function createJsonFile(contents) {
  const file = new File([contents], "rule.json", { type: "application/json" });
  Object.defineProperty(file, "text", {
    value: vi.fn().mockResolvedValue(contents),
  });
  return file;
}

describe("Toolbar", () => {
  afterEach(() => {
    cleanup();
  });

  it("imports a valid exported graph", async () => {
    const onImportGraph = vi.fn();
    const { container } = render(
      <Toolbar
        graphRef={{ current: { nodes: [], edges: [] } }}
        onImportGraph={onImportGraph}
      />,
    );
    const fileInput = container.querySelector('input[type="file"]');

    fireEvent.change(fileInput, { target: { files: [createJsonFile(JSON.stringify(graph))] } });

    await waitFor(() => expect(onImportGraph).toHaveBeenCalledWith(graph));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a validation error and leaves the graph unchanged for invalid files", async () => {
    const onImportGraph = vi.fn();
    const { container } = render(
      <Toolbar
        graphRef={{ current: { nodes: [], edges: [] } }}
        onImportGraph={onImportGraph}
      />,
    );
    const fileInput = container.querySelector('input[type="file"]');

    fireEvent.change(fileInput, {
      target: { files: [createJsonFile('{"nodes":[],"edges":[{"id":"broken"}]}')] },
    });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Cannot restore graph");
    expect(onImportGraph).not.toHaveBeenCalled();
  });
});
