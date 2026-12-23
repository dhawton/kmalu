// Example project tool: kmalu passes the input as JSON on stdin and gives the model what this prints.
const input = JSON.parse((await Bun.stdin.text()) || "{}") as { day?: string };
console.log(`Morning report for ${input.day ?? new Date().toISOString().slice(0, 10)}: nothing to report.`);
