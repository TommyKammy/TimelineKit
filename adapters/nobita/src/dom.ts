export function createElement<T extends keyof HTMLElementTagNameMap>(tag: T, className?: string) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

/** Controls must not submit an enclosing host form. */
export function actionButton(label = "") {
  const button = createElement("button");
  button.type = "button";
  button.textContent = label;
  return button;
}
