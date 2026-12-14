import { marked, type Token, type Tokens } from "marked";

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isSafeHref(href: string): boolean {
  const lower = href.trim().toLowerCase();
  return (
    lower.startsWith("http://") ||
    lower.startsWith("https://") ||
    lower.startsWith("mailto:") ||
    lower.startsWith("tg://")
  );
}

function renderInline(tokens: Token[] | undefined): string {
  if (!tokens || tokens.length === 0) return "";
  let out = "";

  for (const token of tokens) {
    switch (token.type) {
      case "text": {
        const t = token as Tokens.Text;
        if (t.tokens && t.tokens.length > 0) {
          out += renderInline(t.tokens);
        } else {
          out += escapeHtml(t.text);
        }
        break;
      }
      case "escape": {
        const t = token as Tokens.Escape;
        out += escapeHtml(t.text);
        break;
      }
      case "strong": {
        const t = token as Tokens.Strong;
        out += `<b>${renderInline(t.tokens)}</b>`;
        break;
      }
      case "em": {
        const t = token as Tokens.Em;
        out += `<i>${renderInline(t.tokens)}</i>`;
        break;
      }
      case "del": {
        const t = token as Tokens.Del;
        out += `<s>${renderInline(t.tokens)}</s>`;
        break;
      }
      case "codespan": {
        const t = token as Tokens.Codespan;
        out += `<code>${escapeHtml(t.text)}</code>`;
        break;
      }
      case "br": {
        out += "\n";
        break;
      }
      case "link": {
        const t = token as Tokens.Link;
        const label = renderInline(t.tokens) || escapeHtml(t.text || t.href);
        if (t.href && isSafeHref(t.href)) {
          out += `<a href="${escapeHtml(t.href)}">${label}</a>`;
        } else {
          out += label;
        }
        break;
      }
      case "image": {
        const t = token as Tokens.Image;
        const alt = escapeHtml(t.text || "image");
        if (t.href && isSafeHref(t.href)) {
          out += `<a href="${escapeHtml(t.href)}">[${alt}]</a>`;
        } else {
          out += `[${alt}]`;
        }
        break;
      }
      case "html": {
        const t = token as Tokens.HTML;
        out += escapeHtml(t.text);
        break;
      }
      default: {
        if ("raw" in token && typeof token.raw === "string") {
          out += escapeHtml(token.raw);
        }
        break;
      }
    }
  }
  return out;
}

function stripInlineToPlain(tokens: Token[] | undefined, fallback = ""): string {
  if (!tokens || tokens.length === 0) return fallback;
  let out = "";
  for (const token of tokens) {
    switch (token.type) {
      case "text": {
        const t = token as Tokens.Text;
        out += t.tokens ? stripInlineToPlain(t.tokens, t.text) : t.text;
        break;
      }
      case "codespan":
      case "escape":
      case "html": {
        out += (token as Tokens.Codespan).text;
        break;
      }
      case "strong":
      case "em":
      case "del":
      case "link": {
        const t = token as Tokens.Strong;
        out += stripInlineToPlain(t.tokens, t.text);
        break;
      }
      case "br": {
        out += " ";
        break;
      }
      default: {
        if ("text" in token && typeof token.text === "string") {
          out += token.text;
        } else if ("raw" in token && typeof token.raw === "string") {
          out += token.raw;
        }
        break;
      }
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

function renderTableAsPre(table: Tokens.Table): string {
  const headers = table.header.map((cell) => stripInlineToPlain(cell.tokens, cell.text));
  const rows = table.rows.map((row) =>
    row.map((cell) => stripInlineToPlain(cell.tokens, cell.text)),
  );

  const colCount = Math.max(
    headers.length,
    ...rows.map((r) => r.length),
  );

  const widths = new Array<number>(colCount).fill(1);
  for (let c = 0; c < colCount; c++) {
    widths[c] = Math.max(widths[c], (headers[c] || "").length);
    for (const r of rows) {
      widths[c] = Math.max(widths[c], (r[c] || "").length);
    }
  }

  const formatRow = (cells: string[]): string => {
    const padded: string[] = [];
    for (let c = 0; c < colCount; c++) {
      const val = cells[c] || "";
      const align = table.align[c];
      const w = widths[c];
      if (align === "right") {
        padded.push(val.padStart(w, " "));
      } else if (align === "center") {
        const left = Math.floor((w - val.length) / 2);
        const right = w - val.length - left;
        padded.push(" ".repeat(Math.max(0, left)) + val + " ".repeat(Math.max(0, right)));
      } else {
        padded.push(val.padEnd(w, " "));
      }
    }
    return `| ${padded.join(" | ")} |`;
  };

  const sep = `|-${widths.map((w) => "-".repeat(w)).join("-|-")}-|`;
  const lines = [formatRow(headers), sep, ...rows.map(formatRow)];
  return `<pre>${escapeHtml(lines.join("\n"))}</pre>`;
}

function renderList(list: Tokens.List, depth: number): string {
  const indent = "  ".repeat(depth);
  const start = typeof list.start === "number" ? list.start : 1;
  const lines: string[] = [];

  list.items.forEach((item, idx) => {
    let prefix = list.ordered ? `${start + idx}. ` : "• ";
    if (item.task) {
      prefix = item.checked ? "☑ " : "☐ ";
    }

    const parts: string[] = [];
    const nestedLists: string[] = [];

    for (const sub of item.tokens) {
      if (sub.type === "list") {
        nestedLists.push(renderList(sub as Tokens.List, depth + 1));
      } else if (sub.type === "text") {
        const t = sub as Tokens.Text;
        parts.push(t.tokens ? renderInline(t.tokens) : escapeHtml(t.text));
      } else if (sub.type === "paragraph") {
        const p = sub as Tokens.Paragraph;
        parts.push(renderInline(p.tokens));
      } else {
        const block = renderBlocks([sub], depth + 1).trim();
        if (block) parts.push(block);
      }
    }

    const head = parts.join("\n").trim();
    lines.push(`${indent}${prefix}${head}`);
    for (const nl of nestedLists) {
      lines.push(nl);
    }
  });

  return lines.join("\n");
}

function renderBlocks(tokens: Token[], listDepth = 0): string {
  const blocks: string[] = [];

  for (const token of tokens) {
    switch (token.type) {
      case "space":
        break;
      case "heading": {
        const t = token as Tokens.Heading;
        blocks.push(`<b>${renderInline(t.tokens)}</b>`);
        break;
      }
      case "paragraph": {
        const t = token as Tokens.Paragraph;
        blocks.push(renderInline(t.tokens));
        break;
      }
      case "text": {
        const t = token as Tokens.Text;
        blocks.push(t.tokens ? renderInline(t.tokens) : escapeHtml(t.text));
        break;
      }
      case "code": {
        const t = token as Tokens.Code;
        const lang = (t.lang || "").trim().split(/\s+/)[0].replace(/[^a-zA-Z0-9_+-]/g, "");
        const escapedCode = escapeHtml(t.text);
        if (lang) {
          blocks.push(`<pre><code class="language-${lang}">${escapedCode}</code></pre>`);
        } else {
          blocks.push(`<pre><code>${escapedCode}</code></pre>`);
        }
        break;
      }
      case "blockquote": {
        const t = token as Tokens.Blockquote;
        const inner = renderBlocks(t.tokens, listDepth).trim();
        blocks.push(`<blockquote>${inner}</blockquote>`);
        break;
      }
      case "list": {
        const t = token as Tokens.List;
        blocks.push(renderList(t, listDepth));
        break;
      }
      case "table": {
        const t = token as Tokens.Table;
        blocks.push(renderTableAsPre(t));
        break;
      }
      case "hr": {
        blocks.push("──────────");
        break;
      }
      case "html": {
        const t = token as Tokens.HTML;
        const trimmed = t.text.trim();
        if (trimmed) blocks.push(escapeHtml(trimmed));
        break;
      }
      default: {
        if ("raw" in token && typeof token.raw === "string") {
          const trimmed = token.raw.trim();
          if (trimmed) blocks.push(escapeHtml(trimmed));
        }
        break;
      }
    }
  }

  return blocks.join("\n\n");
}

/**
 * Converts GitHub-Flavored Markdown to Telegram-safe HTML using the `marked` AST.
 */
export function markdownToTelegramHtml(markdown: string): string {
  if (!markdown || !markdown.trim()) return "";
  const tokens = marked.lexer(markdown, { gfm: true, breaks: false });
  return renderBlocks(tokens).trim();
}
