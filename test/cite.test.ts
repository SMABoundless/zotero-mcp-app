import { test } from "node:test";
import assert from "node:assert/strict";
import { bibEntries, COMMON_STYLES, decodeEntities, htmlToText, safeHtml, styleId } from "../cite.js";

const APA = `<?xml version="1.0"?>
<div class="csl-bib-body" style="line-height: 2; padding-left: 1em; text-indent:-1em;">
  <div class="csl-entry">Kucsko, G., &amp; Lukin, M. D. (2013). Nanometre-scale thermometry in a living cell. <i>Nature</i>, <i>500</i>(7460), 54&#x2013;58. https://doi.org/10.1038/nature12373</div>
  <div class="csl-entry">Zed, A. (2001). <i>A &lt;Book&gt;</i>. Press.</div>
</div>`;
const VANCOUVER = `<div class="csl-bib-body" style="line-height: 1.35; ">
  <div class="csl-entry" style="clear: left; margin-bottom: 1em;">
    <div class="csl-left-margin" style="float: left; padding-right: 0.5em; text-align: right; width: 1em;">1.</div><div class="csl-right-inline" style="margin: 0 .4em 0 1.5em;">Kucsko G, Lukin MD. Nanometre-scale thermometry. Nature. 2013;500(7460):54&#8211;8. </div>
   </div>
  <div class="csl-entry" style="clear: left; ">
    <div class="csl-left-margin" style="float: left;">2.</div><div class="csl-right-inline" style="margin: 0;">Zed A. A Book. Press; 2001. </div>
  </div>
</div>`;

test("a bibliography from Zotero is split into its references, in order", () => {
  assert.deepEqual(bibEntries(APA), [
    {
      text: "Kucsko, G., & Lukin, M. D. (2013). Nanometre-scale thermometry in a living cell. Nature, 500(7460), 54–58. https://doi.org/10.1038/nature12373",
      html: "Kucsko, G., &amp; Lukin, M. D. (2013). Nanometre-scale thermometry in a living cell. <i>Nature</i>, <i>500</i>(7460), 54–58. https://doi.org/10.1038/nature12373",
    },
    { text: "Zed, A. (2001). A <Book>. Press.", html: "Zed, A. (2001). <i>A &lt;Book&gt;</i>. Press." },
  ]);
  assert.deepEqual(bibEntries(""), []);
  assert.deepEqual(bibEntries("An error occurred"), []);
});

test("a numbered style keeps its numbers, joined to the reference by a space", () => {
  assert.deepEqual(bibEntries(VANCOUVER).map(e => e.text), [
    "1. Kucsko G, Lukin MD. Nanometre-scale thermometry. Nature. 2013;500(7460):54–8.",
    "2. Zed A. A Book. Press; 2001.",
  ]);
});

test("only italics, bold, superscript and subscript survive, and nothing that could run", () => {
  assert.equal(safeHtml('<i>Nature</i> <b>12</b> H<sub>2</sub>O 1<sup>st</sup>'), "<i>Nature</i> <b>12</b> H<sub>2</sub>O 1<sup>st</sup>");
  assert.equal(safeHtml('<i onclick="steal()" style="x">Title</i>'), "<i>Title</i>", "attributes are dropped");
  assert.equal(safeHtml('<script>alert(1)</script><img src=x onerror=alert(1)><a href="javascript:x">link</a>'), "alert(1)link");
  assert.equal(safeHtml('<span style="font-variant:small-caps;">Smith</span>'), "Smith");
  assert.equal(safeHtml("a &lt;script&gt; b &amp; c"), "a &lt;script&gt; b &amp; c", "text that looks like a tag stays text");
  assert.equal(safeHtml("&#60;img src=x onerror=alert(1)&#62;"), "&lt;img src=x onerror=alert(1)&gt;");
  assert.equal(safeHtml("<i>open <b>both"), "<i>open <b>both</b></i>", "unclosed tags are closed");
  assert.equal(safeHtml("stray</i> close <i>a<b>b</i>c</b>"), "stray close <i>a<b>b</b></i>c");
  assert.equal(safeHtml("<i"), "");
});

test("character references become characters", () => {
  assert.equal(decodeEntities("54&#x2013;58 &amp; 5&#8211;8 &quot;q&quot; &nbsp;&unknown; &#0;"), '54–58 & 5–8 "q"  &unknown; &#0;');
  assert.equal(htmlToText("<span>(Kucsko &amp; Lukin,\n 2013)</span>"), "(Kucsko & Lukin, 2013)");
});

test("a style is named by its ID, bare or as a zotero.org link", () => {
  assert.equal(styleId(undefined), "apa");
  assert.equal(styleId("  "), "apa");
  assert.equal(styleId("APA"), "apa");
  assert.equal(styleId("https://www.zotero.org/styles/chicago-author-date"), "chicago-author-date");
  assert.equal(styleId("nature.csl"), "nature");
  assert.equal(styleId("apa&format=json"), null);
  assert.equal(styleId("Chicago Manual of Style"), null);
  assert.equal(styleId("../x"), null);
  assert.ok(COMMON_STYLES.every(s => styleId(s.id) === s.id));
});
