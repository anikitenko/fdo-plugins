type Stream = "stdout" | "stderr";
export interface OutputLine {
  stream: Stream;
  time: string;
  text: string;
}

const MAX_LINES = 120;
const MAX_LINE = 2048;

// Assemble each stream before filtering. Never ship a partial credential to the iframe.
export function createOutputConsole(password: string, code: string, lines: OutputLine[]) {
  const buffers = {
    stdout: { fragment: "", discard: false },
    stderr: { fragment: "", discard: false },
  };
  const secrets = [password + code, password, code].filter(Boolean);
  function write(stream: Stream, text: string) {
    lines.push({ stream, time: new Date().toTimeString().slice(0, 8), text });
    if (lines.length > MAX_LINES) lines.shift();
  }
  function append(stream: Stream, raw: string) {
    let text = raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
    if (!text) return;
    if (/--password|\b(?:password|passwd|authorization|cookie|token|secret)\s*[:=]/i.test(text)
      || secrets.some(value => text.includes(value))) {
      text = "[credential hidden]";
    }
    write(stream, text.length > 480 ? text.slice(0, 479) + "…" : text);
  }
  return {
    gap(stream: Stream, bytes: number) {
      buffers[stream] = { fragment: "", discard: true };
      write(stream, "[output gap · " + bytes + " bytes dropped]");
    },
    consume(stream: Stream, data: string): void {
      const buffer = buffers[stream];
      let start = 0;
      while (start < data.length) {
        const end = data.indexOf("\n", start);
        const stop = end < 0 ? data.length : end;
        if (!buffer.discard) {
          if (buffer.fragment.length + stop - start > MAX_LINE) {
            write(stream, "[long line omitted]");
            buffer.discard = true;
            buffer.fragment = "";
          } else {
            buffer.fragment += data.slice(start, stop);
          }
        }
        if (end < 0) break;
        if (!buffer.discard) {
          const line = buffer.fragment.replace(/\r$/, "");
          append(stream, line);
        }
        buffer.fragment = "";
        buffer.discard = false;
        start = end + 1;
      }
    },
    finish() {
      for (const stream of ["stdout", "stderr"] as const) {
        if (!buffers[stream].discard) append(stream, buffers[stream].fragment);
        buffers[stream] = {fragment: "", discard: true};
      }
      secrets.length = 0;
    },
  };
}
