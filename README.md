# NexusFlow: Visual IoT Telemetry & Rule Engine

> Enterprise-grade real-time IoT sensor telemetry ingestion platform, visual drag-and-drop rule engine, and interactive device monitoring dashboard.

---

## 📌 Project Overview
- **Project**: NexusFlow - Visual IoT Telemetry & Rule Engine
- **Organization**: Infotact Solutions (Internship Project - Month 2)
- **Role**: Associate L1. Intern (Web Development)
- **Team Lead**: Shaikh Mohd Mujtaba Sadique Ahmed
- **Duration**: 10 November 2026 – 10 December 2026

---

## 👥 Development Pod Branches
- **`main`**: Production-ready, verified releases and merged stable builds.
- **`lead-mujtaba`**: Architectural core, real-time ingestion pipelines, rule execution coordinator, DevOps.
- **`dev-santosh`**: Telemetry ingestion gateway, MQTT/WebSocket sensor adapters, data stream parsers.
- **`dev-akhila`**: Interactive visual rule builder canvas, drag-and-drop node graph UI, telemetry charts.
- **`dev-kuldeep`**: Time-series database schemas, historical sensor logging, device registry, alert persistence.

---

## 🛠️ Technology Stack (Planned)
- **Backend**: Node.js, Express, WebSockets, MQTT Protocol Bridge
- **Rule Engine**: Abstract Syntax Tree (AST) evaluator, condition threshold processors, action dispatchers
- **Frontend**: Responsive Telemetry Dashboard, Canvas/SVG Node Graph Rule Builder, Real-Time Gauges & Charts
- **Database**: MongoDB / Time-Series Database, Redis Event Queue
- **DevOps**: Docker, Health Monitoring, Automated Verification Test Suite

---

## Run It Locally
```bash
npm install
npm test                 # full test suite (uses a throwaway mongod when mongodb-memory-server is installed)
npm run test:db          # connection manager tests only
npm run smoke:db         # manual check against MONGODB_URI (falls back to in-memory if MongoDB is unreachable)
npm run bench:ingest     # ingestion stress test
npm run audit:ingest     # ingestion audit, writes docs/audit/mid-project-ingestion-scorecard.json
npm run bench:compression
```
Copy `.env.example` to `.env` to change the database URI or the batch and retention settings. Day 1 database details are in `NEXUSFLOW_DB_SETUP.md`.

---

## 📄 License
This project is proprietary and confidential to **Infotact Solutions**.
