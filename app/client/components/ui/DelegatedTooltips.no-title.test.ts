/*
 * Exports:
 * - No production exports; regression ward for the ui invariant that client hover text never uses HTML `title`: no JSX
 *   `title` reaching React's HTML attribute (directly or through a component forwarding it), `.title` write,
 *   `setAttribute("title")` or title attribute in an HTML string. JSX binds hover content with `tooltip()`, never raw
 *   `data-tooltip` attributes.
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
const REACT_TYPES = /[\\/]@types[\\/]react[\\/]/u;
/** An HTML tag with a title attribute; Workbench `<notice title>` markup is Markdown, not HTML. */
const HTML_TITLE = /<(?!notice\b)[a-z][\w-]*\b[^<>]*\stitle=["']/u;

/** A string or template's literal text, with interpolations as one opaque character. */
function literalText(node: ts.Node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span => `\u0000${span.literal.text}`).join("");
  return "";
}

function clientProgram() {
  const config = ts.getParsedCommandLineOfConfigFile(path.join(appRoot, "tsconfig.json"), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: diagnostic => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")); },
  });
  assert.ok(config, "app tsconfig did not parse");
  const files = config.fileNames.filter(file => {
    const relative = path.relative(clientRoot, file);
    return !relative.startsWith("..") && /\.tsx?$/u.test(file) && !/\.test\.tsx?$/u.test(file);
  });
  return { files: new Set(files.map(file => path.resolve(file))), program: ts.createProgram(files, config.options) };
}

/** A `title` prop whose only declarations are React's HTML attribute lands on the DOM as a browser tooltip. */
function takesHtmlTitle(checker: ts.TypeChecker, attributes: ts.JsxAttributes) {
  const props = checker.getContextualType(attributes);
  const declarations = (props && checker.getPropertyOfType(props, "title")?.declarations) || [];
  return declarations.length > 0 && declarations.every(declaration => REACT_TYPES.test(declaration.getSourceFile().fileName));
}

/** A spread that sets `title` itself, rather than forwarding React's HTML props it was given. */
function setsOwnTitle(type: ts.Type): boolean {
  if (type.isUnion()) return type.types.some(setsOwnTitle);
  const declarations = type.getProperty("title")?.declarations ?? [];
  return declarations.some(declaration => !REACT_TYPES.test(declaration.getSourceFile().fileName));
}

function titleUses(checker: ts.TypeChecker, source: ts.SourceFile) {
  const found: string[] = [];
  const report = (node: ts.Node, what: string) => {
    const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    found.push(`${path.relative(clientRoot, source.fileName).replaceAll("\\", "/")}:${line} ${what}`);
  };
  const visit = (node: ts.Node) => {
    if (ts.isJsxAttribute(node) && node.name.getText() === "title") {
      const tag = node.parent.parent.tagName.getText();
      if (!TITLED_ELEMENTS.has(tag) && takesHtmlTitle(checker, node.parent)) report(node, `<${tag} title>`);
    } else if (ts.isJsxSpreadAttribute(node) && setsOwnTitle(checker.getTypeAtLocation(node.expression))) {
      const tag = node.parent.parent.tagName.getText();
      if (!TITLED_ELEMENTS.has(tag) && takesHtmlTitle(checker, node.parent)) report(node, `<${tag} {...title}>`);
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
  const { files, program } = clientProgram();
  const checker = program.getTypeChecker();
  const uses = program.getSourceFiles()
    .filter(source => files.has(path.resolve(source.fileName)))
    .flatMap(source => titleUses(checker, source));
  assert.ok(!uses.length, `Hover content must spread tooltip():\n${uses.join("\n")}`);
});
