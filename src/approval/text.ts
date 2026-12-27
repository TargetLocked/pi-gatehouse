/** Make text from a tool call safe to show in a dialog. */

const INVISIBLE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/**
 * Spell out control characters and invisible or direction-changing Unicode, so
 * that a command cannot repaint the dialog or read differently from what runs.
 */
export function visible(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(INVISIBLE, (char) => {
    if (char === "\t") return "    ";
    const code = char.charCodeAt(0);
    return code < 0x100 ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

export function oneLine(text: string, limit = 160): string {
  const flat = visible(text).replace(/\n/g, "⏎");
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`;
}
