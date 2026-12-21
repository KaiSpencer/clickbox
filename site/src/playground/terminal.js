export function node(tag, className, ...children) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  n.append(...children);
  return n;
}
export const prompt = (command, className = "") =>
  node("p", ("command " + className).trim(), "$ " + command);
// Keep the latest output in view, as a terminal does.
export function print(terminal, ...lines) {
  terminal.append(...lines);
  terminal.scrollTop = terminal.scrollHeight;
}
