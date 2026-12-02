const edge = (id, source, target) => ({
  id,
  source,
  target,
  type: "glowing",
  markerEnd: { type: "arrowclosed", color: "#818cf8" },
});

export const RULE_TEMPLATES = [
  {
    id: "turbine-overheat",
    name: "Turbine Overheat Protection",
    category: "Equipment safety",
    description:
      "Alert the response team when turbine temperature rises above 80 °C.",
    trigger: "Temperature > 80 °C",
    graph: {
      nodes: [
        {
          id: "turbine-source",
          type: "source",
          position: { x: 40, y: 120 },
          data: { device: "Turbine", sensorType: "Temperature" },
        },
        {
          id: "turbine-threshold",
          type: "threshold",
          position: { x: 390, y: 120 },
          data: { operator: ">", threshold: 80, currentValue: 76 },
        },
        {
          id: "turbine-alert",
          type: "action",
          position: { x: 740, y: 120 },
          data: {
            target: "SMS",
            messageTemplate:
              "Emergency: {{device}} {{sensorType}} is at {{value}} °C.",
          },
        },
      ],
      edges: [
        edge(
          "turbine-source-threshold",
          "turbine-source",
          "turbine-threshold",
        ),
        edge(
          "turbine-threshold-alert",
          "turbine-threshold",
          "turbine-alert",
        ),
      ],
    },
  },
  {
    id: "boiler-pressure-spike",
    name: "Boiler Pressure Spike Alarm",
    category: "Equipment safety",
    description:
      "Send an emergency webhook when boiler pressure exceeds 120 kPa.",
    trigger: "Pressure > 120 kPa",
    graph: {
      nodes: [
        {
          id: "boiler-source",
          type: "source",
          position: { x: 40, y: 120 },
          data: { device: "Boiler", sensorType: "Pressure" },
        },
        {
          id: "boiler-threshold",
          type: "threshold",
          position: { x: 390, y: 120 },
          data: { operator: ">", threshold: 120, currentValue: 116 },
        },
        {
          id: "boiler-alert",
          type: "action",
          position: { x: 740, y: 120 },
          data: {
            target: "Webhook",
            messageTemplate:
              "Emergency: {{device}} pressure reached {{value}} kPa.",
          },
        },
      ],
      edges: [
        edge(
          "boiler-source-threshold",
          "boiler-source",
          "boiler-threshold",
        ),
        edge(
          "boiler-threshold-alert",
          "boiler-threshold",
          "boiler-alert",
        ),
      ],
    },
  },
  {
    id: "generator-vibration",
    name: "Generator Vibration Watch",
    category: "Predictive maintenance",
    description:
      "Notify the maintenance team when generator vibration exceeds 4.5 mm/s.",
    trigger: "Vibration > 4.5 mm/s",
    graph: {
      nodes: [
        {
          id: "generator-source",
          type: "source",
          position: { x: 40, y: 120 },
          data: { device: "Generator", sensorType: "Vibration" },
        },
        {
          id: "generator-threshold",
          type: "threshold",
          position: { x: 390, y: 120 },
          data: { operator: ">", threshold: 4.5, currentValue: 3.8 },
        },
        {
          id: "generator-alert",
          type: "action",
          position: { x: 740, y: 120 },
          data: {
            target: "Email",
            messageTemplate:
              "Maintenance: {{device}} vibration is {{value}} mm/s.",
          },
        },
      ],
      edges: [
        edge(
          "generator-source-threshold",
          "generator-source",
          "generator-threshold",
        ),
        edge(
          "generator-threshold-alert",
          "generator-threshold",
          "generator-alert",
        ),
      ],
    },
  },
  {
    id: "cooling-flow-drop",
    name: "Cooling Flow Drop Alert",
    category: "Process monitoring",
    description:
      "Raise an alert if cooling flow falls below 20 L/min.",
    trigger: "Flow rate < 20 L/min",
    graph: {
      nodes: [
        {
          id: "cooling-source",
          type: "source",
          position: { x: 40, y: 120 },
          data: { device: "Boiler", sensorType: "Flow rate" },
        },
        {
          id: "cooling-threshold",
          type: "threshold",
          position: { x: 390, y: 120 },
          data: { operator: "<", threshold: 20, currentValue: 24 },
        },
        {
          id: "cooling-alert",
          type: "action",
          position: { x: 740, y: 120 },
          data: {
            target: "SMS",
            messageTemplate:
              "Warning: {{device}} cooling flow is {{value}} L/min.",
          },
        },
      ],
      edges: [
        edge(
          "cooling-source-threshold",
          "cooling-source",
          "cooling-threshold",
        ),
        edge(
          "cooling-threshold-alert",
          "cooling-threshold",
          "cooling-alert",
        ),
      ],
    },
  },
];

export function createRuleTemplateGraph(templateId) {
  const template = RULE_TEMPLATES.find(({ id }) => id === templateId);
  if (!template) {
    throw new Error(`Unknown rule template "${templateId}".`);
  }

  return JSON.parse(JSON.stringify(template.graph));
}
