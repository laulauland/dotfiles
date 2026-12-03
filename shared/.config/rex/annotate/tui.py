#!/usr/bin/env -S uv run --script --quiet
# /// script
# requires-python = ">=3.11"
# ///
"""Floating annotation prompt for rex-annotate.

Usage: tui.py SESSION_ID BLOCK_ID EXCERPT

Shows EXCERPT and asks for a note. On Enter, pastes the quoted excerpt and the
note into BLOCK_ID with the local `rex`, then focuses BLOCK_ID. Esc cancels.
Runs on the machine whose Rex server owns the pane.
"""

import json
import os
import select
import shutil
import signal
import subprocess
import sys
import termios
import tty
import unicodedata

RESET, BOLD, DIM = "\x1b[0m", "\x1b[1m", "\x1b[2m"
CYAN, YELLOW, GREEN = "\x1b[36m", "\x1b[33m", "\x1b[32m"
ENTER_UI = "\x1b[?1049h\x1b[?2004h\x1b[>1u\x1b[2J"
LEAVE_UI = "\x1b[<u\x1b[?2004l\x1b[?25h\x1b[?1049l"


def char_width(ch: str) -> int:
    if ord(ch) < 32 or ord(ch) == 127 or unicodedata.combining(ch):
        return 0
    return 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1


def width(text: str) -> int:
    return sum(char_width(c) for c in text)


def clip(text: str, cols: int) -> str:
    if width(text) <= cols:
        return text
    out, used = [], 0
    for c in text:
        if used + char_width(c) > cols - 1:
            break
        out.append(c)
        used += char_width(c)
    return "".join(out) + "…"


def wrap(text: str, cols: int) -> list[str]:
    """Wrap text to cols. Returns the lines and keeps empty lines."""
    lines: list[str] = []
    for raw in text.split("\n"):
        cur, used = [], 0
        for c in raw.replace("\t", "  "):
            w = char_width(c)
            if w == 0 and ord(c) < 32:
                continue
            if used + w > cols and cur:
                lines.append("".join(cur))
                cur, used = [], 0
            cur.append(c)
            used += w
        lines.append("".join(cur))
    return lines


class Editor:
    def __init__(self) -> None:
        self.text = ""
        self.cur = 0

    def insert(self, s: str) -> None:
        s = s.replace("\r\n", "\n").replace("\r", "\n")
        self.text = self.text[: self.cur] + s + self.text[self.cur :]
        self.cur += len(s)

    def backspace(self) -> None:
        if self.cur:
            self.text = self.text[: self.cur - 1] + self.text[self.cur :]
            self.cur -= 1

    def delete(self) -> None:
        self.text = self.text[: self.cur] + self.text[self.cur + 1 :]

    def delete_word(self) -> None:
        i = self.cur
        while i and self.text[i - 1] in " \t":
            i -= 1
        while i and self.text[i - 1] not in " \t\n":
            i -= 1
        if i == self.cur and i:
            i -= 1
        self.text = self.text[:i] + self.text[self.cur :]
        self.cur = i

    def line_start(self) -> int:
        return self.text.rfind("\n", 0, self.cur) + 1

    def line_end(self) -> int:
        end = self.text.find("\n", self.cur)
        return len(self.text) if end == -1 else end

    def kill_start(self) -> None:
        start = self.line_start()
        self.text = self.text[:start] + self.text[self.cur :]
        self.cur = start

    def kill_end(self) -> None:
        self.text = self.text[: self.cur] + self.text[self.line_end() :]

    def vertical(self, delta: int) -> None:
        start = self.line_start()
        col = self.cur - start
        if delta < 0:
            if start == 0:
                self.cur = 0
                return
            prev_start = self.text.rfind("\n", 0, start - 1) + 1
            self.cur = min(prev_start + col, start - 1)
        else:
            end = self.line_end()
            if end == len(self.text):
                self.cur = end
                return
            next_end = self.text.find("\n", end + 1)
            next_end = len(self.text) if next_end == -1 else next_end
            self.cur = min(end + 1 + col, next_end)

    def layout(self, cols: int) -> tuple[list[str], int, int]:
        """Wrap the text to cols. Return the lines and the cursor row and column."""
        lines = wrap(self.text, cols)
        before = wrap(self.text[: self.cur], cols)
        row, col = len(before) - 1, width(before[-1])
        if col >= cols:
            row, col = row + 1, 0
            if row >= len(lines):
                lines.append("")
        return lines, row, col


def read_byte(fd: int, timeout: float | None = None) -> bytes:
    if timeout is not None and not select.select([fd], [], [], timeout)[0]:
        return b""
    return os.read(fd, 1)


CTRL = {b"\x03": "cancel", b"\x04": "cancel", b"\r": "submit", b"\n": "newline",
        b"\x7f": "backspace", b"\x08": "backspace", b"\x01": "home", b"\x05": "end",
        b"\x15": "kill_start", b"\x0b": "kill_end", b"\x17": "del_word"}
KITTY_CTRL = {"99": "cancel", "100": "cancel", "106": "newline", "97": "home",
              "101": "end", "117": "kill_start", "107": "kill_end", "119": "del_word"}
CSI = {"A": "up", "B": "down", "C": "right", "D": "left", "H": "home", "1~": "home",
       "7~": "home", "F": "end", "4~": "end", "8~": "end", "3~": "delete",
       "13;2~": "newline", "13;3~": "newline", "13;5~": "newline"}


def read_event(fd: int) -> tuple[str, str]:
    b = read_byte(fd)
    if not b:
        return "cancel", ""
    if b in CTRL:
        return CTRL[b], ""
    if b == b"\x1b":
        nxt = read_byte(fd, 0.025)
        if not nxt:
            return "cancel", ""
        if nxt in (b"\r", b"\n"):
            return "newline", ""
        if nxt != b"[":
            return "noop", ""
        seq = bytearray()
        while len(seq) < 32:
            c = read_byte(fd, 0.02)
            if not c:
                break
            seq += c
            if 0x40 <= c[0] <= 0x7E:
                break
        s = seq.decode("ascii", "ignore")
        if s == "200~":
            buf = bytearray()
            while not buf.endswith(b"\x1b[201~"):
                c = read_byte(fd, 5.0)
                if not c:
                    break
                buf += c
            return "paste", buf.removesuffix(b"\x1b[201~").decode("utf-8", "ignore")
        if s.endswith("u"):
            parts = s[:-1].split(";")
            code = parts[0].split(":")[0]
            mod = int(parts[1].split(":")[0]) if len(parts) > 1 and parts[1] else 1
            if code == "27":
                return "cancel", ""
            if code == "13":
                return ("newline" if mod > 1 else "submit"), ""
            if code == "127":
                return "backspace", ""
            if (mod - 1) & 4 and code in KITTY_CTRL:
                return KITTY_CTRL[code], ""
            if mod == 1 and code.isdigit() and int(code) >= 32:
                return "char", chr(int(code))
            return "noop", ""
        return CSI.get(s, "noop"), ""
    need = 1 if b[0] >> 5 == 0b110 else 2 if b[0] >> 4 == 0b1110 else 3 if b[0] >> 3 == 0b11110 else 0
    buf = bytearray(b)
    for _ in range(need):
        buf += read_byte(fd, 0.02)
    ch = buf.decode("utf-8", "ignore")
    return ("char", ch) if ch and ord(ch[0]) >= 32 else ("noop", "")


def render(excerpt: str, ed: Editor) -> None:
    size = shutil.get_terminal_size((72, 18))
    cols, rows = max(30, size.columns), max(10, size.lines)
    inner = cols - 2

    def row(plain: str, styled: str | None = None) -> str:
        return f"{DIM}│{RESET}{styled or plain}{' ' * max(0, inner - width(plain))}{DIM}│{RESET}"

    title = " Annotate selection "
    out = [f"{DIM}╭{RESET}{BOLD}{CYAN}{title}{RESET}{DIM}{'─' * (inner - width(title))}╮{RESET}"]

    body_rows = rows - 5
    quoted = wrap(excerpt, inner - 4)
    quote_rows = max(1, min(len(quoted), body_rows // 2))
    note_rows = max(2, body_rows - quote_rows - 1)
    for i, line in enumerate(quoted[:quote_rows]):
        more = len(quoted) - quote_rows
        if i == quote_rows - 1 and more > 0:
            tag = f" (+{more} lines)"
            line = clip(line, inner - 4 - len(tag))
            out.append(row(f" > {line}{tag}", f" {DIM}> {line}{YELLOW}{tag}{RESET}"))
        else:
            line = clip(line, inner - 4)
            out.append(row(f" > {line}", f" {DIM}> {line}{RESET}"))
    out.append(f"{DIM}├{'─' * inner}┤{RESET}")

    lines, cur_row, cur_col = ed.layout(inner - 2)
    top = max(0, cur_row - note_rows + 1)
    first_note_row = len(out) + 1
    for i in range(note_rows):
        idx = top + i
        if not ed.text and i == 0:
            hint = "Write your annotation…"
            out.append(row(f" {hint}", f" {DIM}{hint}{RESET}"))
        else:
            out.append(row(" " + lines[idx] if idx < len(lines) else ""))

    out.append(f"{DIM}├{'─' * inner}┤{RESET}")
    footer = " [Enter] Add to prompt   [Alt/Shift+Enter] New line   [Esc] Cancel"
    if width(footer) > inner:
        footer = " [Enter] Add   [Esc] Cancel"
    styled = footer.replace("[Enter]", f"{GREEN}{BOLD}[Enter]{RESET}{DIM}").replace("[Esc]", f"{YELLOW}[Esc]{RESET}{DIM}")
    out.append(row(footer, f"{DIM}{styled}{RESET}"))
    out.append(f"{DIM}╰{'─' * inner}╯{RESET}")

    sys.stdout.write("\x1b[?25l\x1b[H" + "\r\n".join(out)
                     + f"\x1b[{first_note_row + cur_row - top};{3 + cur_col}H\x1b[?25h")
    sys.stdout.flush()


def compose(excerpt: str, note: str) -> str:
    quoted = "\n".join("> " + line if line else ">" for line in excerpt.split("\n"))
    text = quoted + ("\n\n" + note if note else "") + "\n\n"
    # Remove control bytes (ESC included) so the text can't end the paste early.
    return "".join(c for c in text if c in "\t\n" or not (ord(c) < 32 or ord(c) == 127))


def rex_call(method: str, payload: dict) -> None:
    subprocess.run(["rex", "api", "call", method, json.dumps(payload)],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)


def deliver(session_id: str, block_id: str, text: str | None) -> None:
    target = {"session_id": session_id, "block_id": block_id}
    if text is not None:
        paste = "\x1b[200~" + text + "\x1b[201~"
        rex_call("com.superlogical.terminal.write", {**target, "args": {"data": paste}})
    rex_call("session.focus_block", target)


def main() -> int:
    session_id, block_id, excerpt = sys.argv[1], sys.argv[2], sys.argv[3]
    ed = Editor()
    text: str | None = None
    fd = sys.stdin.fileno()
    saved = termios.tcgetattr(fd)
    signal.signal(signal.SIGWINCH, lambda *_: (sys.stdout.write("\x1b[2J"), render(excerpt, ed)))
    try:
        tty.setraw(fd)
        sys.stdout.write(ENTER_UI)
        while True:
            render(excerpt, ed)
            ev, data = read_event(fd)
            if ev == "cancel":
                break
            if ev == "submit":
                text = compose(excerpt, ed.text.strip())
                break
            actions = {
                "newline": lambda: ed.insert("\n"), "char": lambda: ed.insert(data),
                "paste": lambda: ed.insert(data), "backspace": ed.backspace,
                "delete": ed.delete, "del_word": ed.delete_word,
                "kill_start": ed.kill_start, "kill_end": ed.kill_end,
                "left": lambda: setattr(ed, "cur", max(0, ed.cur - 1)),
                "right": lambda: setattr(ed, "cur", min(len(ed.text), ed.cur + 1)),
                "up": lambda: ed.vertical(-1), "down": lambda: ed.vertical(1),
                "home": lambda: setattr(ed, "cur", ed.line_start()),
                "end": lambda: setattr(ed, "cur", ed.line_end()),
            }
            if ev in actions:
                actions[ev]()
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, saved)
        sys.stdout.write(LEAVE_UI)
        sys.stdout.flush()
        deliver(session_id, block_id, text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
