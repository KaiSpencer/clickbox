import "./preload.ts";
import { initDocs } from "./docs.js";

export async function init(root) {
  const show = initDocs(root);
  await show();
  return show;
}
