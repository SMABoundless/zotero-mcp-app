// Putting text on the clipboard from inside a sandboxed frame.
//
// Hosts differ: some grant the modern clipboard permission, and some withhold
// it while still letting the reader copy a selection with the keyboard. So the
// copy is tried the older way first, which is the one that works wherever a
// selection can be copied by hand, and the modern way second.

/** The few browser pieces the copy needs, so it can be tested without a browser. */
export interface CopyEnv {
  /** Copies by selecting the text in a hidden box; true when the browser says it copied */
  bySelection: (text: string) => boolean;
  /** The modern clipboard call, when the browser has one */
  byClipboard?: (text: string) => Promise<void>;
}

/** True when the text reached the clipboard by either route. */
export async function copyText(text: string, env: CopyEnv = browserEnv()): Promise<boolean> {
  try {
    if (env.bySelection(text)) return true;
  } catch {
    // fall through to the modern route
  }
  if (!env.byClipboard) return false;
  try {
    await env.byClipboard(text);
    return true;
  } catch {
    return false;
  }
}

function selectAndCopy(text: string): boolean {
  const box = document.createElement("textarea");
  box.value = text;
  box.setAttribute("readonly", "");
  box.setAttribute("aria-hidden", "true");
  // Off screen, but still rendered: a hidden box cannot be selected
  box.style.cssText = "position:fixed;top:0;left:-9999px;opacity:0;";
  const focused = document.activeElement as HTMLElement | null;
  document.body.appendChild(box);
  try {
    box.select();
    box.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } finally {
    box.remove();
    focused?.focus?.();
  }
}

/**
 * Copies what an element shows, keeping its italics and bold, so that a
 * bibliography pasted into a word processor is still formatted. Falls back to
 * the plain text when the selection cannot be copied.
 */
export async function copyRich(element: HTMLElement | null, plain: string): Promise<boolean> {
  if (element) {
    const selection = window.getSelection();
    try {
      const range = document.createRange();
      range.selectNodeContents(element);
      selection?.removeAllRanges();
      selection?.addRange(range);
      if (document.execCommand("copy")) return true;
    } catch {
      // fall through to plain text
    } finally {
      selection?.removeAllRanges();
    }
  }
  return copyText(plain);
}

function browserEnv(): CopyEnv {
  const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
  return {
    bySelection: selectAndCopy,
    byClipboard: clipboard?.writeText ? (text) => clipboard.writeText(text) : undefined,
  };
}
