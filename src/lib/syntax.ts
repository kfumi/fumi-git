// 轻量零依赖单行语法高亮（供 DiffView 使用；颜色走 index.css 的 --syn-* 令牌）

export type SyntaxKind = "plain" | "keyword" | "string" | "comment" | "number" | "type";

export interface SyntaxToken {
  text: string;
  kind: SyntaxKind;
}

export type SyntaxLang =
  | "js"
  | "rust"
  | "python"
  | "go"
  | "c"
  | "json"
  | "css"
  | "shell"
  | "yaml"
  | "sql"
  | "plain";

const EXT_MAP: Record<string, SyntaxLang> = {
  js: "js",
  mjs: "js",
  cjs: "js",
  jsx: "js",
  ts: "js",
  tsx: "js",
  rs: "rust",
  py: "python",
  go: "go",
  c: "c",
  h: "c",
  cc: "c",
  cpp: "c",
  hpp: "c",
  java: "c",
  cs: "c",
  kt: "c",
  swift: "c",
  json: "json",
  jsonc: "json",
  css: "css",
  scss: "css",
  less: "css",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  ps1: "shell",
  yml: "yaml",
  yaml: "yaml",
  toml: "yaml",
  sql: "sql",
};

const KEYWORDS: Record<SyntaxLang, ReadonlySet<string>> = {
  js: new Set([
    "async", "await", "break", "case", "catch", "class", "const", "continue",
    "default", "delete", "do", "else", "enum", "export", "extends", "false",
    "finally", "for", "from", "function", "if", "implements", "import", "in",
    "instanceof", "interface", "let", "new", "null", "of", "private", "protected",
    "public", "readonly", "return", "static", "super", "switch", "this", "throw",
    "true", "try", "type", "typeof", "undefined", "var", "void", "while", "yield",
  ]),
  rust: new Set([
    "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else",
    "enum", "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop",
    "match", "mod", "move", "mut", "pub", "ref", "return", "self", "Self",
    "static", "struct", "super", "trait", "true", "type", "unsafe", "use",
    "where", "while",
  ]),
  python: new Set([
    "and", "as", "assert", "async", "await", "break", "class", "continue", "def",
    "del", "elif", "else", "except", "False", "finally", "for", "from", "global",
    "if", "import", "in", "is", "lambda", "None", "nonlocal", "not", "or", "pass",
    "raise", "return", "True", "try", "while", "with", "yield",
  ]),
  go: new Set([
    "break", "case", "chan", "const", "continue", "default", "defer", "else",
    "fallthrough", "false", "for", "func", "go", "goto", "if", "import",
    "interface", "map", "nil", "package", "range", "return", "select", "struct",
    "switch", "true", "type", "var",
  ]),
  c: new Set([
    "auto", "bool", "break", "case", "catch", "class", "const", "continue",
    "default", "delete", "do", "else", "enum", "explicit", "extern", "false",
    "final", "for", "if", "import", "inline", "namespace", "new", "null",
    "nullptr", "override", "package", "private", "protected", "public", "return",
    "sizeof", "static", "struct", "switch", "template", "this", "throw", "true",
    "try", "typedef", "typename", "using", "virtual", "void", "while",
  ]),
  json: new Set(["true", "false", "null"]),
  css: new Set([
    "@import", "@media", "@theme", "@keyframes", "@layer", "important", "from", "to",
  ]),
  shell: new Set([
    "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while",
    "case", "esac", "function", "return", "export", "local", "true", "false",
  ]),
  yaml: new Set(["true", "false", "null", "yes", "no"]),
  sql: new Set([
    "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET",
    "DELETE", "CREATE", "TABLE", "INDEX", "DROP", "ALTER", "JOIN", "LEFT",
    "RIGHT", "INNER", "ON", "AND", "OR", "NOT", "NULL", "AS", "ORDER", "BY",
    "GROUP", "LIMIT", "DISTINCT", "select", "from", "where", "insert", "into",
    "values", "update", "set", "delete", "create", "table", "join", "on",
    "and", "or", "not", "null", "as", "order", "by", "group", "limit",
  ]),
  plain: new Set(),
};

const HASH_COMMENT_LANGS = new Set<SyntaxLang>(["python", "shell", "yaml"]);
const SLASH_COMMENT_LANGS = new Set<SyntaxLang>(["js", "rust", "go", "c", "json", "css"]);

export function detectLanguage(filePath?: string | null): SyntaxLang {
  if (!filePath) return "plain";
  const base = filePath.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "plain";
  const ext = base.slice(dot + 1).toLowerCase();
  return EXT_MAP[ext] ?? "plain";
}

export function tokenizeLine(line: string, lang: SyntaxLang): SyntaxToken[] {
  if (!line || lang === "plain" || line.length > 600) {
    return line ? [{ text: line, kind: "plain" }] : [];
  }

  const tokens: SyntaxToken[] = [];
  const kws = KEYWORDS[lang];
  const n = line.length;
  let i = 0;

  const push = (text: string, kind: SyntaxKind) => {
    if (!text) return;
    const last = tokens[tokens.length - 1];
    if (last && last.kind === kind) {
      last.text += text;
    } else {
      tokens.push({ text, kind });
    }
  };

  while (i < n) {
    const ch = line[i];

    // 行注释
    if (
      (SLASH_COMMENT_LANGS.has(lang) && ch === "/" && line[i + 1] === "/") ||
      (lang === "sql" && ch === "-" && line[i + 1] === "-") ||
      (HASH_COMMENT_LANGS.has(lang) && ch === "#")
    ) {
      push(line.slice(i), "comment");
      break;
    }

    // 单行块注释 /* ... */
    if (SLASH_COMMENT_LANGS.has(lang) && ch === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      const stop = end >= 0 ? end + 2 : n;
      push(line.slice(i, stop), "comment");
      i = stop;
      continue;
    }

    // 字符串字面量（单/双/反引号）
    if (ch === '"' || ch === "'" || (ch === "`" && (lang === "js" || lang === "go"))) {
      let j = i + 1;
      while (j < n) {
        if (line[j] === "\\" && j + 1 < n) {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j++;
          break;
        }
        j++;
      }
      push(line.slice(i, j), "string");
      i = j;
      continue;
    }

    // 数字
    if (
      (ch >= "0" && ch <= "9") &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))
    ) {
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxXoObB_.]/.test(line[j])) j++;
      push(line.slice(i, j), "number");
      i = j;
      continue;
    }

    // 标识符 / 关键字 / 大写开头类型名
    if (/[A-Za-z_@$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$-]/.test(line[j])) {
        if (line[j] === "-" && lang !== "css") break;
        j++;
      }
      const word = line.slice(i, j);
      if (kws.has(word)) {
        push(word, "keyword");
      } else if (
        (lang === "js" || lang === "rust" || lang === "go" || lang === "c") &&
        /^[A-Z][A-Za-z0-9_]*$/.test(word) &&
        word.length > 1
      ) {
        push(word, "type");
      } else {
        push(word, "plain");
      }
      i = j;
      continue;
    }

    push(ch, "plain");
    i++;
  }

  return tokens;
}
