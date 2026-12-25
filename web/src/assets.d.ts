// The shared protocol types reach the daemon's Bun text imports.
declare module "*.md" {
  const text: string;
  export default text;
}
