/**
 * Secrets written into code that have no shape of their own: a password, an API key from a small
 * provider, the string a JWT is signed with.
 *
 * secretlint (redact.ts) knows what an AWS key or a GitHub token LOOKS like. Nothing about
 * "hunter2" looks like a password; what gives it away is the name beside it. So this reads
 * names, and is used beside secretlint, never instead of it.
 *
 * It would rather ask about a harmless value than let a real one through: a developer can say
 * "this is not a secret", and nobody can take back a password that was sent.
 *
 * Known limits: a secret under a name that says nothing (`const x = "..."`), and one put
 * together from pieces while the program runs.
 */
import ts from "typescript";

export type Hit = { range: readonly [number, number]; type: string };

const PASSWORD = new Set(["password", "passwd", "pwd", "passphrase", "passcode"]);
const KEY_OF = new Set(
  "api app access private signing sign encryption encrypt auth master service session cookie hmac client license admin".split(
    " ",
  ),
);
/** `passwordField` and `tokenUrl` are about a secret; they do not hold one. */
const ABOUT = new Set(
  "name header field type url uri path endpoint id ids label prefix suffix length size min max expiry expires expiration ttl algorithm column placeholder message hint error regex pattern format version count file dir policy rules strength title text description".split(
    " ",
  ),
);
/** What a schema, a type or a setting says where a secret would be. */
const NOT_A_VALUE =
  /^(string|text|hidden|required|optional|none|null|undefined|true|false|boolean|number|object|any|unknown|bearer|basic|include|omit|same-origin)$/i;
/** Something to be filled in: <your key>, ${KEY}, {{key}}, xxxx, ****, your-api-key. */
const PLACEHOLDER = /^(<.*>|\$\{[^}]*\}|\{\{.*\}\}|%\w+%|[x*.\-_]+|your[-_ ].*|replace[-_ ]?(me|this).*)$/i;

/** What a name says it holds, or undefined when it does not say it holds a secret. */
export function secretNamed(name: string): string | undefined {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((w) => w.replace(/\d+$/, ""))
    .filter(Boolean);
  const last = words.at(-1) ?? "";
  if (ABOUT.has(last)) return undefined;
  const has = (w: string) => words.includes(w);
  if (words.some((w) => PASSWORD.has(w)) || last === "pass") return "password";
  if (has("jwt") && (has("secret") || last === "key")) return "JWT secret";
  if (has("secret") || has("secrets")) return "secret";
  if (last === "apikey" || (last === "key" && has("api"))) return "API key";
  if (last === "key" && words.some((w) => KEY_OF.has(w))) return "key";
  if (last === "token") return "token";
  return undefined;
}

/** Whether a value under such a name could be the secret itself. */
function couldBe(type: string, value: string, isLabel: boolean): boolean {
  const v = value.trim();
  if (NOT_A_VALUE.test(v) || PLACEHOLDER.test(v)) return false;
  // `password: "Enter your password"` is a label. `const password = "two words"` is not.
  if (isLabel && /\s/.test(v)) return false;
  if (type === "password") return v.length >= 4;
  if (/^(https?:\/\/|\.{0,2}\/)/.test(v)) return false;
  return v.length >= (type === "secret" || type === "JWT secret" ? 4 : 8);
}

/** Every string a value could turn out to be: `process.env.X ?? "this"`, `encode("this")`, "a" + "b". */
function stringsIn(node: ts.Node | undefined): ts.Node[] {
  if (!node) return [];
  if (ts.isStringLiteralLike(node)) return [node];
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node)
  ) {
    return stringsIn(node.expression);
  }
  if (ts.isConditionalExpression(node)) return [...stringsIn(node.whenTrue), ...stringsIn(node.whenFalse)];
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (
      op === ts.SyntaxKind.QuestionQuestionToken ||
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.PlusToken
    ) {
      return [...stringsIn(node.left), ...stringsIn(node.right)];
    }
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    // new TextEncoder().encode("..."), Buffer.from("...")
    if (["encode", "from"].includes(node.expression.name.text)) return stringsIn(node.arguments[0]);
  }
  return [];
}

const nameOf = (node: ts.Node): string | undefined => {
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) return nameOf(node.argumentExpression);
  if (ts.isComputedPropertyName(node)) return nameOf(node.expression);
  return undefined;
};

/** JavaScript and TypeScript, read by the parser. Never run. */
function inCode(path: string, text: string): Hit[] {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const hits: Hit[] = [];
  const report = (type: string, strings: ts.Node[], isLabel = false) => {
    for (const s of strings) {
      if (!couldBe(type, (s as ts.StringLiteralLike).text, isLabel)) continue;
      hits.push({ type, range: [s.getStart(sf) + 1, s.end - 1] }); // inside the quotes
    }
  };
  const named = (name: ts.Node, value: ts.Node | undefined, isLabel = false) => {
    const type = secretNamed(nameOf(name) ?? "");
    if (type) report(type, stringsIn(value), isLabel);
  };
  const COMPARES = new Set([
    ts.SyntaxKind.EqualsEqualsToken,
    ts.SyntaxKind.EqualsEqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsToken,
    ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ]);
  const visit = (n: ts.Node) => {
    if (ts.isJsxAttribute(n)) {
      named(n.name, n.initializer, true);
    } else if (
      ts.isVariableDeclaration(n) ||
      ts.isPropertyDeclaration(n) ||
      ts.isParameter(n) ||
      ts.isBindingElement(n)
    ) {
      named(n.name, n.initializer);
    } else if (ts.isPropertyAssignment(n)) {
      named(n.name, n.initializer, true);
    } else if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken.kind;
      if (
        op === ts.SyntaxKind.EqualsToken ||
        op === ts.SyntaxKind.QuestionQuestionEqualsToken ||
        op === ts.SyntaxKind.BarBarEqualsToken
      ) {
        named(n.left, n.right);
      } else if (COMPARES.has(op)) {
        named(n.left, n.right);
        named(n.right, n.left);
      }
    } else if (ts.isCallExpression(n)) {
      const called = n.expression.getText(sf);
      if (/(jwt|jsonwebtoken)\w*\.(sign|verify)(Async)?$/i.test(called)) {
        report("JWT secret", stringsIn(n.arguments[1]));
      }
      if (/(^|\.)createHmac$/.test(called)) report("signing key", stringsIn(n.arguments[1]));
    }
    n.forEachChild(visit);
  };
  visit(sf);
  // The parser has read the code itself; only its comments are left to read as text. Reading the
  // code as text too would take `ok ? "PASS" : "FAIL"` for a password.
  const comments = (n: ts.Node) => {
    const children = n.getChildren(sf);
    if (children.length > 0) return children.forEach(comments);
    const from = n.getFullStart();
    for (const h of inText(text.slice(from, n.getStart(sf)), false)) {
      hits.push({ type: h.type, range: [from + h.range[0], from + h.range[1]] });
    }
  };
  comments(sf);
  return hits;
}

/** `name: "value"` and `NAME=value`, in settings files, documents and comments. */
const QUOTED = /(?<![\w$@/.-])([A-Za-z_$][\w$.-]*)["']?\s*(=|:)\s*(["'`])([^"'`\r\n]+)\3/g;
const UNQUOTED =
  /^[ \t]*(?:[-#*>]+[ \t]+|\/\/+[ \t]*)?(?:export[ \t]+)?([A-Za-z_][\w.-]*)[ \t]*(=|:)[ \t]*([^\s"'`#,;{}[\]]+)[ \t]*(?:#.*)?$/gm;

function inText(text: string, unquoted: boolean): Hit[] {
  const hits: Hit[] = [];
  const look = (m: RegExpMatchArray, value: string, quote: number, isLabel: boolean) => {
    const type = secretNamed(m[1] as string);
    if (!type || !couldBe(type, value, isLabel)) return;
    const from = (m.index ?? 0) + m[0].lastIndexOf(value + (quote ? m[3] : ""));
    hits.push({ type, range: [from, from + value.length] });
  };
  for (const m of text.matchAll(QUOTED)) look(m, m[4] as string, 1, m[2] === ":");
  if (unquoted) for (const m of text.matchAll(UNQUOTED)) look(m, m[3] as string, 0, true);
  return hits;
}

export function hardcodedSecrets(path: string, text: string): Hit[] {
  const isCode = /\.(ts|tsx|js|mjs|cjs)$/i.test(path);
  return isCode ? inCode(path, text) : inText(text, /\.(ya?ml|md)$/i.test(path));
}
