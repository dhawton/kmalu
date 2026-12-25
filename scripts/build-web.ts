import { build } from "vite";

const output = "src/web/assets.generated.ts";
const header = "// Written by scripts/build-web.ts. The committed copy is empty: the page is not built.";
const declaration = "export const assets: Record<string, { file: string; type: string }> =";

if (Bun.argv.includes("--reset")) {
  await Bun.write(output, `${header}\n${declaration} {};\n`);
} else {
  await build({ root: "web" });
  const dir = "web/dist";
  const imports: string[] = [];
  const entries: string[] = [];
  const files = new Bun.Glob("**/*").scanSync({ cwd: dir, onlyFiles: true });
  for (const file of [...files].sort()) {
    const path = `${dir}/${file}`;
    const name = `file${imports.length}`;
    imports.push(`import ${name} from ${JSON.stringify("../../" + path)} with { type: "file" };`);
    entries.push(`  ${JSON.stringify("/" + file)}: { file: ${name}, type: ${JSON.stringify(Bun.file(path).type)} },`);
  }
  // vue-tsc follows the protocol types here, but TypeScript 6 cannot type Bun file imports.
  await Bun.write(output, [header, "// @ts-nocheck", ...imports, `${declaration} {`, ...entries, "};", ""].join("\n"));
}
