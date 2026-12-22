/*
 * Exports:
 * - No production exports; regression ward for the ui invariant that client hover text never uses HTML `title`: no
 *   `title` attribute on an HTML element, `.title` write, `setAttribute("title")` or title attribute in an HTML string.
 *   JSX binds hover content with `tooltip()`, never raw `data-tooltip` attributes. Parse-only: a `title` forwarded through
 *   a component would need a whole-client type check, which costs more than that rare, cosmetic slip.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const clientRoot = path.join(appRoot, "client");
/** An iframe's title is its accessible name, not hover text. */
const TITLED_ELEMENTS = new Set(["iframe"]);
/** An HTML tag with a title attribute; Workbench `<notice title>` markup is Markdown, not HTML. */
const HTML_TITLE = /<(?!notice\b)[a-z][\w-]*\b[^<>]*\stitle=["']/u;

/** A string or template's literal text, with interpolations as one opaque character. */
function literalText(node: ts.Node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span => `\u0000${span.literal.text}`).join("");
  return "";
}

function clientFiles() {
  const config = ts.getParsedCommandLineOfConfigFile(path.join(appRoot, "tsconfig.json"), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: diagnostic => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")); },
  });
  assert.ok(config, "app tsconfig did not parse");
  return config.fileNames.filter(file => {
    const relative = path.relative(clientRoot, file);
    return !relative.startsWith("..") && /\.tsx?$/u.test(file) && !/\.test\.tsx?$/u.test(file);
  });
}

/** HTML elements (`div`, `my-element`) put `title` on the DOM; capitalised tags are components. */
const isHtmlElement = (tag: string) => /^[a-z]/u.test(tag) && !TITLED_ELEMENTS.has(tag);

/** An object literal spread that names `title` itself. */
const spreadsTitle = (node: ts.JsxSpreadAttribute) => ts.isObjectLiteralExpression(node.expression)
  && node.expression.properties.some(property => property.name?.getText() === "title");

function titleUses(source: ts.SourceFile) {
  const found: string[] = [];
  const report = (node: ts.Node, what: string) => {
    const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    found.push(`${path.relative(clientRoot, source.fileName).replaceAll("\\", "/")}:${line} ${what}`);
  };
  const visit = (node: ts.Node) => {
    if (ts.isJsxAttribute(node) && node.name.getText() === "title") {
      const tag = node.parent.parent.tagName.getText();
      if (isHtmlElement(tag)) report(node, `<${tag} title>`);
    } else if (ts.isJsxSpreadAttribute(node) && spreadsTitle(node)) {
      const tag = node.parent.parent.tagName.getText();
      if (isHtmlElement(tag)) report(node, `<${tag} {...title}>`);
    } else if (ts.isJsxAttribute(node) && ["data-tooltip", "data-tooltip-placement"].includes(node.name.getText())) {
      report(node, `<${node.parent.parent.tagName.getText()} ${node.name.getText()}>; spread tooltip() instead`);
    } else if (
      ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(node.left) && node.left.name.text === "title"
      && node.left.expression.getText() !== "document"
    ) {
      report(node, "`.title =`");
    } else if (HTML_TITLE.test(literalText(node))) {
      report(node, "HTML string title attribute");
    } else if (
      ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "setAttribute"
      && node.arguments[0] && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === "title"
    ) {
      report(node, "setAttribute(\"title\")");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test("client hover text never uses HTML title or raw data-tooltip attributes", () => {
  const uses = clientFiles().flatMap(file => titleUses(ts.createSourceFile(file, ts.sys.readFile(file) ?? "", ts.ScriptTarget.Latest, true)));
  assert.ok(!uses.length, `Hover content must spread tooltip():\n${uses.join("\n")}`);
});
