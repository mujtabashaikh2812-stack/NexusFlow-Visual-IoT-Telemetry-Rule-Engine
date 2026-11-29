import { useCallback } from "react";
import { useReactFlow } from "@xyflow/react";

const NODE_TYPES = new Set([
  "action",
  "input",
  "source",
  "threshold",
  "transform",
  "default",
  "output",
]);

export function createCanvasNode(type, label, position) {
  if (!label || !NODE_TYPES.has(type)) {
    return null;
  }

  return {
    id: `node-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
    type,
    position,
    data:
      type === "action"
        ? {
            label,
            target: "SMS",
            messageTemplate:
              "Emergency: {{device}} {{sensorType}} is at {{value}}.",
          }
        : type === "source"
          ? { label, device: "Turbine", sensorType: "Temperature" }
          : type === "threshold"
            ? { label, operator: ">", threshold: 80, currentValue: 76 }
            : type === "transform"
              ? { label, windowSeconds: 15 }
              : { label },
  };
}

export default function useCanvasDrop(setNodes) {
  const { screenToFlowPosition } = useReactFlow();

  const onDragOver = useCallback((event) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }, []);

  const onDrop = useCallback(
    (event) => {
      event.preventDefault();

      const type = event.dataTransfer.getData("application/reactflow");
      const label = event.dataTransfer.getData("application/reactflow-label");

      const position = screenToFlowPosition({
        x: event.clientX,
        y: event.clientY,
      });
      const node = createCanvasNode(type, label, position);
      if (!node) {
        return;
      }

      setNodes((currentNodes) => [...currentNodes, node]);
    },
    [screenToFlowPosition, setNodes],
  );

  return { onDragOver, onDrop };
}
