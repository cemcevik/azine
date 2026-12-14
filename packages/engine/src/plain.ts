const escape = 0x1b;
const bell = 0x07;

/** Where an escape sequence starting at `at` (the ESC) ends: after its last character. */
function escapeEnd(text: string, at: number): number {
  const kind = text[at + 1];

  // CSI (`ESC [ … final`) runs to its final byte, @ to ~.
  if (kind === "[") {
    let end = at + 2;

    while (end < text.length && (text.charCodeAt(end) < 0x40 || text.charCodeAt(end) > 0x7e)) end += 1;

    return end + 1;
  }

  // OSC (`ESC ] …`, a title or a link) runs to BEL or ESC \.
  if (kind === "]") {
    let end = at + 2;

    while (end < text.length && text.charCodeAt(end) !== bell && text.charCodeAt(end) !== escape) end += 1;

    return text.charCodeAt(end) === escape ? end + 2 : end + 1;
  }

  // Any other escape is two characters.
  return at + 2;
}

/**
 * Text from Azure or a build with terminal control characters taken out
 * (escape sequences whole, other control characters but tab dropped), so
 * nothing it says can move the cursor, clear the screen or retitle the terminal.
 */
export function plain(text: string): string {
  let kept = "";
  let at = 0;

  while (at < text.length) {
    const code = text.charCodeAt(at);

    if (code === escape) {
      at = escapeEnd(text, at);
      continue;
    }

    // C1 controls (0x80–0x9f) act like escapes in some terminals.
    if ((code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) || code === 0x09) kept += text[at] ?? "";

    at += 1;
  }

  return kept;
}
