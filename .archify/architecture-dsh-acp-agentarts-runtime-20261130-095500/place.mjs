import fs from "node:fs";
const file = ".archify/architecture-dsh-acp-agentarts-runtime-20261130-095500/candidate.json";
const doc = JSON.parse(fs.readFileSync(file, "utf8"));
const layout = {
  client: [[40, 320], [160, 66]],
  app: [[260, 320], [170, 66]],
  agent: [[480, 320], [170, 66]],
  sessions: [[700, 320], [170, 66]],
  acp: [[920, 320], [150, 66]],
  dsh: [[1160, 320], [170, 70]],
  gateway: [[480, 180], [190, 70]],
  controlPlane: [[480, 40], [190, 66]],
  run: [[700, 520], [150, 70]],
  prompts: [[700, 720], [170, 66]],
  broker: [[300, 520], [150, 66]],
  approval: [[40, 520], [150, 66]],
  tokenPlugin: [[1160, 520], [170, 70]],
  promptPlugin: [[1360, 320], [170, 70]],
  sseBridge: [[1360, 520], [170, 70]],
  gatewayMcp: [[1560, 560], [190, 70]],
};
for (const c of doc.components) {
  const v = layout[c.id];
  if (!v) throw new Error("missing layout " + c.id);
  c.pos = v[0];
  c.size = v[1];
}
fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
console.log("placed", doc.components.length, "components");
