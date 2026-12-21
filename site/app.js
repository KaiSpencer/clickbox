import "./fonts.css";
import "./style.css";
import "./preload.ts";
import { initDocs } from "./docs.js";

import { startGuide } from "./docs-route.js";
export function init(root) {
  initDocs(root);
  if (root.showGuide) root.showGuide();
  else startGuide();
  return root.showGuide;
}
