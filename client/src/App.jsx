import { useCallback, useRef, useState } from "react";
import { GitBranch, Menu, Network, Radio, Shapes, X } from "lucide-react";
import AlertNotificationToast from "./components/alerts/AlertNotificationToast.jsx";
import RuleCanvas from "./components/canvas/RuleCanvas.jsx";
import DeviceFleetWidget from "./components/dashboard/DeviceFleetWidget.jsx";
import TelemetryChart from "./components/dashboard/TelemetryChart.jsx";
import Toolbar from "./components/header/Toolbar.jsx";
import NodePalette from "./components/sidebar/NodePalette.jsx";
import RuleTemplatesModal from "./components/templates/RuleTemplatesModal.jsx";
import useTelemetryStream from "./hooks/useTelemetryStream.js";

export default function App() {
  const graphRef = useRef({ nodes: [], edges: [] });
  const [persistenceStatus, setPersistenceStatus] = useState("Unsaved draft");
  const [isPaletteOpen, setIsPaletteOpen] = useState(false);
  const [selectedPaletteNode, setSelectedPaletteNode] = useState(null);
  const [isTemplatesOpen, setIsTemplatesOpen] = useState(false);
  const [templateGraph, setTemplateGraph] = useState(null);
  const {
    connectionError,
    connectionStatus,
    fleetDevices,
    lastRuleTriggered,
    latestSensorValues,
    telemetry,
  } = useTelemetryStream();
  const connectionLabel = {
    connected: "WebSocket connected",
    connecting: "Connecting to stream",
    reconnecting: "Reconnecting to stream",
    error: "WebSocket error",
    disconnected: "Stream disconnected",
  }[connectionStatus];
  const handlePaletteNodePlaced = useCallback(() => {
    setSelectedPaletteNode(null);
    setIsPaletteOpen(false);
  }, []);
  const handleTemplateSelect = useCallback((graph) => {
    setTemplateGraph(graph);
    setIsTemplatesOpen(false);
  }, []);
  const handleGraphImport = useCallback((graph) => {
    setTemplateGraph(graph);
  }, []);
  const handleTemplateClose = useCallback(() => {
    setIsTemplatesOpen(false);
  }, []);

  return (
    <div className="app-shell">
      <AlertNotificationToast notification={lastRuleTriggered} />
      <header className="app-header">
        <a className="brand" href="/" aria-label="NexusFlow home">
          <span className="brand-mark">
            <Network size={20} strokeWidth={2.2} />
          </span>
          <span className="brand-name">nexus<span>flow</span></span>
        </a>

        <div className="header-meta">
          <span className="connection-status" data-state={connectionStatus}>
            <Radio size={14} aria-hidden="true" />
            {connectionLabel}
          </span>
          {connectionError && (
            <span
              className="connection-error"
              role="alert"
              title={connectionError}
            >
              {connectionError}
            </span>
          )}
          <Toolbar graphRef={graphRef} onImportGraph={handleGraphImport} />
          <span className="branch-badge">
            <GitBranch size={14} />
            dev-akhila
          </span>
        </div>
      </header>

      <main className="main-content">
        <section className="page-heading" aria-labelledby="page-title">
          <div className="eyebrow">VISUAL STUDIO <span>/</span> RULE BUILDER</div>
          <div className="heading-row">
            <div>
              <h1 id="page-title">Rule canvas</h1>
              <p>Connect telemetry sources, operators, and actions.</p>
            </div>
            <div className="page-heading-actions">
              <button
                className="templates-button"
                type="button"
                onClick={() => setIsTemplatesOpen(true)}
              >
                <Shapes size={15} aria-hidden="true" />
                Browse templates
              </button>
              <span
                className="draft-badge"
                data-state={
                  persistenceStatus.startsWith("Save failed") ||
                  persistenceStatus.startsWith("Restore failed")
                    ? "error"
                    : persistenceStatus === "Unsaved draft"
                      ? "pending"
                      : "saved"
                }
                role={
                  persistenceStatus.startsWith("Save failed") ||
                  persistenceStatus.startsWith("Restore failed")
                    ? "alert"
                    : "status"
                }
                title={persistenceStatus}
              >
                <span />
                {persistenceStatus}
              </span>
            </div>
          </div>
        </section>

        <button
          className="palette-toggle"
          type="button"
          aria-expanded={isPaletteOpen}
          aria-controls="node-palette"
          onClick={() => setIsPaletteOpen((isOpen) => !isOpen)}
        >
          {isPaletteOpen ? <X size={16} /> : <Menu size={16} />}
          {isPaletteOpen ? "Close nodes" : "Add node"}
        </button>
        <div className="workspace-layout">
          {isPaletteOpen && (
            <button
              className="palette-backdrop"
              type="button"
              aria-label="Close node palette"
              onClick={() => setIsPaletteOpen(false)}
            />
          )}
          <NodePalette
            isOpen={isPaletteOpen}
            selectedNode={selectedPaletteNode}
            onSelectNode={setSelectedPaletteNode}
          />
          <section className="canvas-frame" aria-label="Visual rule canvas">
            <RuleCanvas
              graphRef={graphRef}
              isConnected={connectionStatus === "connected"}
              isAnomalyActive={Boolean(lastRuleTriggered)}
              liveValues={latestSensorValues}
              selectedPaletteNode={selectedPaletteNode}
              onPaletteNodePlaced={handlePaletteNodePlaced}
              onPersistenceChange={setPersistenceStatus}
              templateGraph={templateGraph}
            />
            <div className="canvas-hint">
              <span className="hint-key">Drag</span> to move nodes
              <span className="hint-separator">·</span>
              <span className="hint-key">Scroll</span> to zoom
              <span className="hint-separator">·</span>
              Drag empty space to pan
            </div>
          </section>
        </div>
        <DeviceFleetWidget devices={fleetDevices} />
        <TelemetryChart
          data={telemetry}
          isConnected={connectionStatus === "connected"}
        />
      </main>
      <RuleTemplatesModal
        isOpen={isTemplatesOpen}
        onClose={handleTemplateClose}
        onSelectTemplate={handleTemplateSelect}
      />
    </div>
  );
}
