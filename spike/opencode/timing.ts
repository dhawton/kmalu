import { runOnce } from "./run.ts";
const med = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const out: any = {};
for (const m of ["opencode-go/deepseek-v4.1-flash", "opencode-go/glm-5.3-flash"]) {
  const rs = [];
  for (let i = 0; i < 3; i++) rs.push(await runOnce(m));
  out[m] = { firstMs: rs.map((r) => r.firstMs), totalMs: rs.map((r) => r.totalMs), medFirst: med(rs.map((r) => r.firstMs ?? 0)), medTotal: med(rs.map((r) => r.totalMs)), mcpCalls: rs.map((r) => r.mcpCalls.join("+")), reports: rs.map((r) => r.reports.length), stop: rs.map((r) => r.stopReason) };
}
console.log(JSON.stringify(out, null, 1));
