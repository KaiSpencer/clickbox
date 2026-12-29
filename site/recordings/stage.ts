import hljs from "highlight.js";
import type { Page } from "playwright";

export type Pane = {
  file: string;
  code: string;
  // Character offsets into the code. Equal offsets draw a caret.
  selection?: [number, number];
  // Shown instead of code.
  batches?: { label: string; state: "waiting" | "copying" | "verified" }[];
  problem?: { line: number; column: number; length: number; message: string };
};
export type Line = {
  text: string;
  kind?: "command" | "dim" | "error" | "ok";
};
export type State = {
  step: number;
  caption: string;
  focus: "left" | "right" | "terminal";
  left: Pane;
  right: Pane;
  terminal: Line[];
};
export type Frame = { state: State; ms: number };

const types = /\b(U?Int\d+|String|DateTime|MergeTree)\b/g;
function highlight({ file, code }: Pane) {
  const language = file.endsWith(".sql") ? "sql" : "typescript";
  const { value } = hljs.highlight(code, { language });
  if (language !== "sql") return value;
  // The SQL grammar misses ClickHouse types and some keywords.
  return (
    value
      .replace(/<span class="hljs-(?:type|built_in)">(.*?)<\/span>/g, "$1")
      // It also takes the column name day for a keyword.
      .replace(/<span class="hljs-keyword">([a-z]+)<\/span>/g, "$1")
      .replace(/\bMATERIALIZED\b/g, '<span class="hljs-keyword">$&</span>')
      .replace(types, '<span class="hljs-type">$1</span>')
      .replace(/^(ENGINE|LIMIT)\b/gm, '<span class="hljs-keyword">$1</span>')
  );
}

// Collects one frame for every visible change, with how long it stays up.
export class Stage {
  readonly frames: Frame[] = [];
  readonly state: State;
  constructor(state: State) {
    this.state = state;
  }
  hold(ms: number) {
    this.frames.push({ state: structuredClone(this.state), ms });
  }
  say(step: number, caption: string) {
    Object.assign(this.state, { step, caption });
  }
  // Selects some text and types over it, as in an editor.
  edit(side: "left" | "right", from: string, to: string) {
    const pane = this.state[side];
    const start = pane.code.indexOf(from);
    if (start < 0) throw Error(`${pane.file} does not contain ${from}`);
    this.state.focus = side;
    pane.selection = [start, start + from.length];
    this.hold(700);
    // The old error no longer matches the text once typing starts.
    delete pane.problem;
    const [head, tail] = [
      pane.code.slice(0, start),
      pane.code.slice(start + from.length),
    ];
    for (let i = 1; i <= to.length; i++) {
      pane.code = head + to.slice(0, i) + tail;
      pane.selection = [start + i, start + i];
      this.hold(70);
    }
  }
  // Types at the end of the last terminal line.
  type(text: string, ms = 32) {
    this.state.focus = "terminal";
    const line = this.state.terminal.at(-1)!;
    for (const character of text) {
      line.text += character;
      this.hold(ms);
    }
  }
  command(text: string) {
    this.state.terminal.push({ text: "", kind: "command" });
    this.type(text);
    this.hold(350);
  }
  print(...lines: Line[]) {
    this.state.terminal.push(...lines);
  }
}

export async function draw(page: Page, state: State) {
  const html = { left: highlight(state.left), right: highlight(state.right) };
  await page.evaluate(
    ({ state, html }) => {
      const element = (tag: string, className = "", text = "") =>
        Object.assign(document.createElement(tag), {
          className,
          textContent: text,
        });
      const caption = document.querySelector("#caption")!;
      caption.replaceChildren(
        element("b", "", state.step ? String(state.step) : "✓"),
        state.caption,
      );
      const panes = document.querySelectorAll(".pane");
      for (const [i, side] of (["left", "right"] as const).entries()) {
        const { file, code, selection, problem, batches } = state[side];
        const pane = panes[i]!;
        pane.classList.toggle("focus", state.focus === side);
        pane.querySelector("header")!.textContent = file;
        const target = pane.querySelector(".code")!;
        const text = element("span");
        text.innerHTML = html[side];
        target.replaceChildren(text);
        for (const { label, state } of batches ?? []) {
          const row = element("div", "batch " + state);
          row.append(label, element("b"), element("em", "", state));
          target.append(row);
        }
        // Lines are 21px high and characters are 1ch wide.
        const mark = (
          className: string,
          line: number,
          column: number,
          content = "",
        ) => {
          const node = element("i", className, content);
          node.style.top = line * 21 + "px";
          node.style.left = column + "ch";
          return node;
        };
        if (selection && state.focus === side) {
          const before = code.slice(0, selection[0]).split("\n");
          const node = mark(
            selection[0] === selection[1] ? "caret" : "select",
            before.length - 1,
            before.at(-1)!.length,
          );
          if (selection[0] !== selection[1])
            node.style.width = selection[1] - selection[0] + "ch";
          target.prepend(node);
        }
        if (problem)
          target.append(
            mark(
              "squiggle",
              problem.line - 1,
              problem.column - 1,
              " ".repeat(problem.length),
            ),
            element("div", "problem", problem.message),
          );
      }
      const terminal = document.querySelector("#terminal")!;
      terminal.replaceChildren(
        ...state.terminal.map(({ text, kind }, i) => {
          const row = element("div", kind === "command" ? "" : kind);
          if (kind === "command") row.append(element("span", "prompt", "$ "));
          row.append(text);
          // Only a command or a question waits for typing.
          const waiting = !kind || kind === "command";
          if (
            waiting &&
            state.focus === "terminal" &&
            i === state.terminal.length - 1
          )
            row.append(element("u"));
          return row;
        }),
      );
      if (terminal.scrollHeight > terminal.clientHeight)
        throw Error("The terminal output does not fit on the stage");
      for (const node of document.querySelectorAll(".code"))
        if (node.scrollWidth > node.clientWidth)
          throw Error(
            "The code does not fit on the stage: " + node.textContent,
          );
    },
    { state, html },
  );
}

// Puts a caption above a screenshot instead of the drawn panes.
export async function drawShot(
  page: Page,
  { step, caption, png }: { step: number; caption: string; png: Buffer },
) {
  await page.evaluate(
    async ({ step, caption, png }) => {
      const number = document.createElement("b");
      number.textContent = String(step);
      document.querySelector("#caption")!.replaceChildren(number, caption);
      const image = new Image();
      image.src = "data:image/png;base64," + png;
      image.style.cssText = "display: block; width: 100%";
      await image.decode();
      document.querySelector("#terminal")?.remove();
      document.querySelector("#panes")!.replaceChildren(image);
      document.querySelector<HTMLElement>("#panes")!.style.display = "block";
    },
    { step, caption, png: png.toString("base64") },
  );
}
