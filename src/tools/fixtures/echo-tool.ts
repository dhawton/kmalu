// Test script tool: reads JSON on stdin, prints a line. Exits 3 when input.fail is set.
const input = JSON.parse(await Bun.stdin.text());
if (input.fail) {
  console.error("asked to fail");
  process.exit(3);
}
console.log(`hello ${input.name} as ${process.env.KMALU_ROLE}`);
export {};
