import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  collectCreatedMarkdownAttachments,
  shouldAttachFullMarkdown,
} from "../src/render/attachments.js";
import { chunkAndRenderTelegramHtml, chunkMarkdown } from "../src/render/chunker.js";
import { markdownToTelegramHtml } from "../src/render/telegram-html.js";

describe("markdownToTelegramHtml", () => {
  it("converts bold, italic, strikethrough, inline code, links, blockquote, and nested lists", () => {
    const md = [
      "# Judul Utama",
      "",
      "Paragraf dengan **tebal**, *miring*, ~~coret~~, dan `const x = a < b && c > d`.",
      "",
      "> Kutipan penting",
      "",
      "- Item 1",
      "  - Subitem 1.1",
      "- Item 2 dengan [Tautan](https://example.com?a=1&b=2)",
      "- Link tidak aman [Klik](javascript:alert(1))",
    ].join("\n");

    const html = markdownToTelegramHtml(md);

    assert.match(html, /<b>Judul Utama<\/b>/);
    assert.match(html, /<b>tebal<\/b>/);
    assert.match(html, /<i>miring<\/i>/);
    assert.match(html, /<s>coret<\/s>/);
    assert.match(html, /<code>const x = a &lt; b &amp;&amp; c &gt; d<\/code>/);
    assert.match(html, /<blockquote>Kutipan penting<\/blockquote>/);
    assert.match(html, /• Item 1\n  • Subitem 1\.1/);
    assert.match(html, /<a href="https:\/\/example\.com\?a=1&amp;b=2">Tautan<\/a>/);
    assert.doesNotMatch(html, /javascript:/);
  });

  it("escapes HTML special chars inside fenced code blocks and preserves language class", () => {
    const md = "```ts\nconst el = `<div class=\"a\">&</div>`;\n```";
    const html = markdownToTelegramHtml(md);
    assert.equal(
      html,
      '<pre><code class="language-ts">const el = `&lt;div class=&quot;a&quot;&gt;&amp;&lt;/div&gt;`;</code></pre>',
    );
  });

  it("renders GFM tables as aligned monospaced <pre> blocks", () => {
    const md = [
      "| Nama | Nilai |",
      "| :--- | ---: |",
      "| Alpha | 10 |",
      "| Beta | 200 |",
    ].join("\n");

    const html = markdownToTelegramHtml(md);
    assert.match(html, /^<pre>[\s\S]*<\/pre>$/);
    assert.match(html, /\| Nama  \| Nilai \|/);
    assert.match(html, /\| Alpha \|    10 \|/);
    assert.match(html, /\| Beta  \|   200 \|/);
  });

  it("escapes raw HTML tags in Markdown so Telegram never throws 400 parse errors", () => {
    const md = "Halo <script>alert(1)</script> dan <unknown-tag>isi</unknown-tag>";
    const html = markdownToTelegramHtml(md);
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /&lt;script&gt;/);
  });
});

describe("chunkMarkdown (code-fence-aware)", () => {
  it("splits long code blocks for Telegram (>4096) and keeps every chunk valid", () => {
    const codeLines = Array.from(
      { length: 220 },
      (_, i) => `console.log("baris kode ke-${i + 1} dengan padding cukup panjang");`,
    );
    const md = `Penjelasan singkat:\n\n\`\`\`typescript\n${codeLines.join("\n")}\n\`\`\`\n\nSelesai.`;

    const chunks = chunkMarkdown(md, 4096);
    assert.ok(chunks.length >= 3, `Expected >= 3 chunks, got ${chunks.length}`);

    for (const chunk of chunks) {
      assert.ok(chunk.length <= 4096, `Chunk exceeded 4096: ${chunk.length}`);
      const fenceCount = (chunk.match(/^```/gm) || []).length;
      assert.equal(fenceCount % 2, 0, `Unbalanced code fence in chunk:\n${chunk.slice(0, 120)}`);
    }

    // Reopened chunks should carry the language tag
    assert.match(chunks[1], /^```typescript\n/);
  });

  it("splits long text for Discord (>2000) within 1950 char limit", () => {
    const codeLines = Array.from(
      { length: 100 },
      (_, i) => `print("line ${i + 1} xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx")`,
    );
    const md = `\`\`\`python\n${codeLines.join("\n")}\n\`\`\``;

    const chunks = chunkMarkdown(md, 1950);
    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 1950, `Chunk exceeded 1950: ${chunk.length}`);
      const fenceCount = (chunk.match(/^```/gm) || []).length;
      assert.equal(fenceCount % 2, 0);
    }
  });

  it("guarantees Telegram HTML chunks stay <= 4096 even with heavy <&> escaping", () => {
    const heavyLine = "a < b && c > d & e < f ".repeat(40);
    const md = Array.from({ length: 12 }, () => `\`\`\`\n${heavyLine}\n\`\`\``).join("\n\n");

    const rendered = chunkAndRenderTelegramHtml(md, 4096);
    assert.ok(rendered.length >= 2);
    for (const piece of rendered) {
      assert.ok(piece.html.length <= 4096, `HTML exceeded 4096: ${piece.html.length}`);
    }
  });
});

describe("attachments helpers", () => {
  it("triggers auto .md attachment only when chunk count exceeds threshold", () => {
    assert.equal(shouldAttachFullMarkdown(3, 3), false);
    assert.equal(shouldAttachFullMarkdown(4, 3), true);
  });

  it("collects existing created .md files and ignores missing ones", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-att-test-"));
    try {
      const mdPath = path.join(tmpDir, "report.md");
      fs.writeFileSync(mdPath, "# Report\n\nOK\n", "utf8");
      const missing = path.join(tmpDir, "does-not-exist.md");

      const collected = collectCreatedMarkdownAttachments([mdPath, mdPath, missing]);
      assert.equal(collected.length, 1);
      assert.equal(collected[0].filename, "report.md");
      assert.equal(collected[0].buffer.toString("utf8"), "# Report\n\nOK\n");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
