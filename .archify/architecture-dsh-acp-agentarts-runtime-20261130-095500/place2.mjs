import fs from "node:fs";
const file = ".archify/architecture-dsh-acp-agentarts-runtime-20261130-095500/candidate.json";
const doc = JSON.parse(fs.readFileSync(file, "utf8"));
const gw = doc.components.find((c) => c.id === "gatewayMcp");
gw.pos = [1560, 700];
fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
console.log("moved gatewayMcp to", gw.pos);
