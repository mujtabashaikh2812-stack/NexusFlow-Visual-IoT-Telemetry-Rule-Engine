import {
  Activity,
  Bell,
  Clock3,
  Filter,
  Gauge,
  Radio,
  Zap,
} from "lucide-react";

const categories = [
  {
    name: "Sources",
    nodes: [
      { label: "Telemetry", type: "source", icon: Radio },
      { label: "Sensor reading", type: "input", icon: Activity },
      { label: "Threshold value", type: "input", icon: Gauge },
    ],
  },
  {
    name: "Logic",
    nodes: [
      { label: "Threshold comparator", type: "threshold", icon: Gauge },
      { label: "Condition", type: "default", icon: Filter },
      { label: "Delay", type: "default", icon: Clock3 },
      { label: "Moving average", type: "transform", icon: Zap },
    ],
  },
  {
    name: "Actions",
    nodes: [
      { label: "Action dispatcher", type: "action", icon: Bell },
    ],
  },
];

function handleDragStart(event, node) {
  event.dataTransfer.setData("application/reactflow", node.type);
  event.dataTransfer.setData("application/reactflow-label", node.label);
  event.dataTransfer.effectAllowed = "copy";
}

export default function NodePalette({
  isOpen = false,
  selectedNode = null,
  onSelectNode,
}) {
  return (
    <aside
      className={`node-palette${isOpen ? " is-open" : ""}`}
      id="node-palette"
      aria-label="Node palette"
    >
      <div className="palette-heading">
        <h2>Node palette</h2>
        <p>Drag onto the canvas or tap a node, then tap the canvas to place it.</p>
      </div>

      <div className="palette-categories">
        {categories.map((category) => (
          <section
            className="palette-category"
            key={category.name}
            aria-labelledby={`palette-${category.name.toLowerCase()}`}
          >
            <h3 id={`palette-${category.name.toLowerCase()}`}>
              {category.name}
            </h3>
            <div className="palette-node-list">
              {category.nodes.map((node) => {
                const Icon = node.icon;

                return (
                  <button
                    className={`palette-node palette-node-${node.type}`}
                    key={node.label}
                    type="button"
                    draggable
                    onDragStart={(event) => handleDragStart(event, node)}
                    onPointerUp={(event) => {
                      if (event.pointerType === "touch") {
                        onSelectNode?.(node);
                      }
                    }}
                    onClick={(event) => {
                      if (event.detail === 0) {
                        onSelectNode?.(node);
                      }
                    }}
                    aria-pressed={selectedNode?.label === node.label}
                    aria-label={`Select or drag ${node.label} node onto the canvas`}
                  >
                    <span className="palette-node-icon" aria-hidden="true">
                      <Icon size={15} />
                    </span>
                    <span>{node.label}</span>
                  </button>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </aside>
  );
}
