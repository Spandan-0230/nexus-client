import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronUp, Code2, Copy, FileText } from "lucide-react";
import { LinkPreviewCard } from "./LinkPreviewCard";

interface RichMessageBodyProps {
  text: string;
  forceRaw?: boolean;
  disableLinkPreviews?: boolean;
}

interface CodeBlockCardProps {
  code: string;
  language: string;
  label?: string;
  autoDetected?: boolean;
  onTogglePlain?: () => void;
}

const FENCE_REGEX = /```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g;

const KEYWORDS = new Set([
  "const", "let", "var", "function", "return", "if", "else", "for", "while", "switch",
  "case", "break", "continue", "import", "export", "from", "default", "class", "extends",
  "interface", "type", "enum", "async", "await", "try", "catch", "finally", "throw",
  "new", "true", "false", "null", "undefined", "def", "elif", "lambda", "with", "as",
  "pass", "None", "True", "False", "fn", "pub", "mut", "struct", "impl", "match", "use",
  "mod", "val", "fun", "object", "package", "public", "private", "protected", "static",
  "void", "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "DELETE",
  "JOIN", "ON", "ORDER", "BY", "GROUP", "LIMIT", "CREATE", "TABLE", "select", "from",
  "where", "insert", "update", "delete", "join", "create", "table",
]);

function detectCodeLanguage(text: string): string | null {
  const trimmed = text.trim();
  const lines = trimmed.split(/\r?\n/);
  if (lines.length < 2) return null;

  // JSON object or array
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      JSON.parse(trimmed);
      return "json";
    } catch {
      // fall through
    }
  }

  let score = 0;
  let hint = "code";

  if (/^\s*(import|export)\s+.+(from\s+['"]|[{*])/m.test(trimmed)) {
    score += 2;
    hint = /\b(interface|type|ReactNode|:\s*(string|number|boolean|void))\b/.test(trimmed)
      ? "typescript"
      : "javascript";
  }
  if (/^\s*(const|let|var|function|async function)\s+[A-Za-z_$]/m.test(trimmed)) {
    score += 2;
    if (hint === "code") hint = "javascript";
  }
  if (/^\s*def\s+[A-Za-z_]\w*\s*\(|^\s*from\s+\w+\s+import\s+/m.test(trimmed)) {
    score += 3;
    hint = "python";
  }
  if (/^\s*(pub\s+)?fn\s+[a-z_]\w*\s*\(|^\s*let\s+mut\s+/m.test(trimmed)) {
    score += 3;
    hint = "rust";
  }
  if (/^\s*(SELECT|INSERT|UPDATE|DELETE|CREATE TABLE)\b/im.test(trimmed) && /\b(FROM|WHERE|VALUES|SET)\b/i.test(trimmed)) {
    score += 3;
    hint = "sql";
  }
  if (/^\s*<[a-zA-Z][\w-]*(\s+[^>]*)?>[\s\S]*<\/[a-zA-Z][\w-]*>\s*$/m.test(trimmed)) {
    score += 3;
    hint = "html";
  }
  if (/^\s*([.#]?[a-zA-Z][\w-]*)\s*\{[^}]*:[^}]+;\s*\}/m.test(trimmed)) {
    score += 3;
    hint = "css";
  }
  if (/[{};]\s*$/m.test(trimmed)) score += 1;
  if (/=>/.test(trimmed)) score += 1;
  if (/^\s*(\/\/|#|\/\*)/m.test(trimmed)) score += 1;

  // Avoid misclassifying normal prose that happens to contain punctuation
  if (score >= 3 && lines.length >= 2) {
    return hint;
  }
  return null;
}

function highlightCodeLine(line: string, lineIdx: number): ReactNode {
  const tokenRegex =
    /(\/\/.*$|#.*$|\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b)/g;

  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let tokenIdx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("//") || token.startsWith("/*") || (token.startsWith("#") && !line.trimStart().startsWith("#include"))) {
      nodes.push(
        <span key={`${lineIdx}-${tokenIdx}`} className="code-tok-comment">
          {token}
        </span>
      );
    } else if (token.startsWith('"') || token.startsWith("'") || token.startsWith("`")) {
      nodes.push(
        <span key={`${lineIdx}-${tokenIdx}`} className="code-tok-string">
          {token}
        </span>
      );
    } else if (/^\d/.test(token)) {
      nodes.push(
        <span key={`${lineIdx}-${tokenIdx}`} className="code-tok-number">
          {token}
        </span>
      );
    } else if (KEYWORDS.has(token)) {
      nodes.push(
        <span key={`${lineIdx}-${tokenIdx}`} className="code-tok-keyword">
          {token}
        </span>
      );
    } else {
      nodes.push(token);
    }
    lastIndex = match.index + token.length;
    tokenIdx += 1;
  }

  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }

  return nodes.length > 0 ? nodes : "\n";
}

export function CodeBlockCard({
  code,
  language,
  label,
  autoDetected = false,
  onTogglePlain,
}: CodeBlockCardProps) {
  const [copied, setCopied] = useState(false);
  const lines = useMemo(() => code.replace(/\n$/, "").split(/\r?\n/), [code]);
  const isLong = lines.length > 14;
  const [expanded, setExpanded] = useState(!isLong);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const visibleLines = expanded ? lines : lines.slice(0, 12);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      if (timerRef.current) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="rich-code-card">
      <div className="rich-code-head">
        <div className="rich-code-meta">
          <Code2 size={12} strokeWidth={2} aria-hidden="true" />
          <span className="rich-code-lang">{label || language || "code"}</span>
          <span className="rich-code-lines">{lines.length}L</span>
        </div>
        <div className="rich-code-actions">
          {autoDetected && onTogglePlain && (
            <button type="button" className="rich-code-btn" onClick={onTogglePlain}>
              Plain text
            </button>
          )}
          <button
            type="button"
            className="rich-code-btn"
            onClick={() => void handleCopy()}
            aria-label="Copy code"
          >
            {copied ? <Check size={11} strokeWidth={2.4} /> : <Copy size={11} strokeWidth={2} />}
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
        </div>
      </div>
      <pre className="rich-code-pre">
        <code>
          {visibleLines.map((line, i) => (
            <div key={i} className="rich-code-line">
              <span className="rich-code-ln" aria-hidden="true">
                {i + 1}
              </span>
              <span className="rich-code-src">{highlightCodeLine(line, i)}</span>
            </div>
          ))}
        </code>
      </pre>
      {isLong && (
        <button
          type="button"
          className="rich-code-expand"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          <span>{expanded ? "Collapse" : `Show all ${lines.length} lines`}</span>
        </button>
      )}
    </div>
  );
}

function renderInlineMarkdown(text: string, keyPrefix: string): ReactNode[] {
  const inlineRegex =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\*[^*\n]+\*|https?:\/\/[^\s<>"']+)/g;
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let i = 0;

  while ((match = inlineRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${i++}`;

    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code key={key} className="rich-inline-code">
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("__") && token.endsWith("__")) {
      nodes.push(
        <u key={key} className="rich-underline">
          {token.slice(2, -2)}
        </u>
      );
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      nodes.push(
        <s key={key} className="rich-strike">
          {token.slice(2, -2)}
        </s>
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    } else if (token.startsWith("http://") || token.startsWith("https://")) {
      const urlMatch = token.match(/^(.*?)([.,;:!?)]*)$/);
      let cleanUrl = urlMatch ? urlMatch[1] : token;
      let trailing = urlMatch ? urlMatch[2] : "";
      // Keep balanced closing parentheses in URLs such as Wikipedia links.
      while (trailing.startsWith(")")) {
        const openCount = (cleanUrl.match(/\(/g) || []).length;
        const closeCount = (cleanUrl.match(/\)/g) || []).length;
        if (closeCount < openCount) {
          cleanUrl += ")";
          trailing = trailing.slice(1);
        } else {
          break;
        }
      }
      nodes.push(
        <span key={key}>
          <a href={cleanUrl} target="_blank" rel="noopener noreferrer" className="dash-dm-link">
            {cleanUrl}
          </a>
          {trailing}
        </span>
      );
    } else {
      nodes.push(token);
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function renderMarkdownBlocks(rawText: string, keyPrefix: string): ReactNode[] {
  const lines = rawText.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip empty spacer lines cleanly
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) {
      blocks.push(<hr key={`${keyPrefix}-hr-${i}`} className="rich-hr" />);
      i += 1;
      continue;
    }

    // Headings (#, ##, ###)
    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const content = renderInlineMarkdown(headingMatch[2], `${keyPrefix}-h-${i}`);
      blocks.push(
        <div key={`${keyPrefix}-h-${i}`} className={`rich-heading rich-h${level}`}>
          {content}
        </div>
      );
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      const start = i;
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      blocks.push(
        <blockquote key={`${keyPrefix}-bq-${start}`} className="rich-quote">
          {quoteLines.map((ql, idx) => (
            <div key={idx}>{renderInlineMarkdown(ql, `${keyPrefix}-bq-${start}-${idx}`)}</div>
          ))}
        </blockquote>
      );
      continue;
    }

    // Pipe table
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|[\s|:-]*\|?\s*$/.test(lines[i + 1])
    ) {
      const start = i;
      const parseRow = (r: string) =>
        r
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
      const headers = parseRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(parseRow(lines[i]));
        i += 1;
      }
      blocks.push(
        <div key={`${keyPrefix}-tbl-${start}`} className="rich-table-wrap">
          <table className="rich-table">
            <thead>
              <tr>
                {headers.map((h, ci) => (
                  <th key={ci}>{renderInlineMarkdown(h, `${keyPrefix}-th-${start}-${ci}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {row.map((cell, ci) => (
                    <td key={ci}>{renderInlineMarkdown(cell, `${keyPrefix}-td-${start}-${ri}-${ci}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Checklist / Bullet list
    if (/^\s*[-*]\s+/.test(line)) {
      const start = i;
      const items: { checked?: boolean; text: string }[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const body = lines[i].replace(/^\s*[-*]\s+/, "");
        const checkMatch = body.match(/^\[( |x|X)\]\s+(.*)$/);
        if (checkMatch) {
          items.push({ checked: checkMatch[1].toLowerCase() === "x", text: checkMatch[2] });
        } else {
          items.push({ text: body });
        }
        i += 1;
      }
      blocks.push(
        <ul key={`${keyPrefix}-ul-${start}`} className="rich-list">
          {items.map((item, idx) => (
            <li
              key={idx}
              className={item.checked !== undefined ? `rich-check-item ${item.checked ? "is-done" : ""}` : ""}
            >
              {item.checked !== undefined && (
                <span className={`rich-check-dot ${item.checked ? "is-done" : ""}`} aria-hidden="true">
                  {item.checked && <Check size={9} strokeWidth={3} />}
                </span>
              )}
              <span>{renderInlineMarkdown(item.text, `${keyPrefix}-li-${start}-${idx}`)}</span>
            </li>
          ))}
        </ul>
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const start = i;
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ol key={`${keyPrefix}-ol-${start}`} className="rich-list rich-ol">
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item, `${keyPrefix}-oli-${start}-${idx}`)}</li>
          ))}
        </ol>
      );
      continue;
    }

    // Standard paragraph (preserve line breaks cleanly)
    const paraStart = i;
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,3})\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*(---|\*\*\*|___)\s*$/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }

    blocks.push(
      <p key={`${keyPrefix}-p-${paraStart}`} className="rich-para">
        {paraLines.map((pl, idx) => (
          <span key={idx}>
            {idx > 0 && <br />}
            {renderInlineMarkdown(pl, `${keyPrefix}-p-${paraStart}-${idx}`)}
          </span>
        ))}
      </p>
    );
  }

  return blocks;
}

export function RichMessageBody({
  text,
  forceRaw = false,
  disableLinkPreviews = false,
}: RichMessageBodyProps) {
  const [preferPlain, setPreferPlain] = useState(forceRaw);

  useEffect(() => {
    setPreferPlain(forceRaw);
  }, [forceRaw]);

  const hasFence = useMemo(() => /```[\s\S]*?```/.test(text), [text]);
  const previewText = useMemo(
    () => (hasFence ? text.replace(/```[\s\S]*?```/g, " ") : text),
    [hasFence, text]
  );
  const detectedLang = useMemo(
    () => (!hasFence && !preferPlain ? detectCodeLanguage(text) : null),
    [hasFence, preferPlain, text]
  );

  if (!text) return null;

  if (detectedLang && !preferPlain) {
    return (
      <div className="rich-body">
        <CodeBlockCard
          code={text}
          language={detectedLang}
          label={detectedLang}
          autoDetected
          onTogglePlain={() => setPreferPlain(true)}
        />
      </div>
    );
  }

  if (preferPlain) {
    return (
      <div className="rich-body">
        <p className="rich-para rich-plain">{text}</p>
        {!forceRaw && (
          <button
            type="button"
            className="rich-reformat-btn"
            onClick={() => setPreferPlain(false)}
          >
            <FileText size={11} />
            <span>Format as code</span>
          </button>
        )}
      </div>
    );
  }

  const segments: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let segIdx = 0;
  FENCE_REGEX.lastIndex = 0;

  while ((match = FENCE_REGEX.exec(text)) !== null) {
    if (match.index > lastIndex) {
      const mdPart = text.slice(lastIndex, match.index);
      segments.push(...renderMarkdownBlocks(mdPart, `seg-${segIdx++}`));
    }
    const lang = match[1] || "code";
    const code = match[2] || "";
    segments.push(<CodeBlockCard key={`code-${segIdx++}`} code={code} language={lang} />);
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    segments.push(...renderMarkdownBlocks(text.slice(lastIndex), `seg-${segIdx++}`));
  }

  return (
    <div className="rich-body">
      {segments}
      {!disableLinkPreviews && <LinkPreviewCard text={previewText} />}
    </div>
  );
}
