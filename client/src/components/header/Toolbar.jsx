import { useRef, useState } from "react";
import { Download, Upload } from "lucide-react";
import { deserializeGraph, serializeGraph } from "../../utils/graphSerializer.js";

export default function Toolbar({ graphRef, onImportGraph }) {
  const [error, setError] = useState("");
  const fileInputRef = useRef(null);

  function handleExport() {
    try {
      const { nodes, edges } = graphRef.current;
      const payload = serializeGraph(nodes, edges);
      const json = JSON.stringify(payload, null, 2);
      const blob = new Blob([json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");

      link.href = url;
      link.download = `nexusflow-graph-${new Date().toISOString().slice(0, 10)}.json`;
      try {
        document.body.appendChild(link);
        link.click();
      } finally {
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 0);
      }
      setError("");
    } catch (exportError) {
      setError(exportError.message || "Unable to export the graph.");
    }
  }

  async function handleImport(event) {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }

    try {
      onImportGraph(deserializeGraph(await file.text()));
      setError("");
    } catch (importError) {
      setError(importError.message || "Unable to import the graph.");
    } finally {
      event.target.value = "";
    }
  }

  return (
    <div className="toolbar">
      <button
        className="export-button"
        type="button"
        onClick={() => fileInputRef.current?.click()}
        aria-label="Import graph from JSON"
        title="Import graph from JSON"
      >
        <Upload size={15} />
        Import JSON
      </button>
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        onChange={handleImport}
        hidden
      />
      <button
        className="export-button"
        type="button"
        onClick={handleExport}
        aria-label="Export graph as JSON"
        title="Export graph as JSON"
      >
        <Download size={15} />
        Export JSON
      </button>
      {error && (
        <span className="export-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
