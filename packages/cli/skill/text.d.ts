// A Markdown file imported `with { type: "text" }`: Bun hands over its text, and a compiled binary carries it.
declare module "*.md" {
  const text: string;
  export default text;
}
