import { basicSetup } from "codemirror";
import { indentWithTab } from "@codemirror/commands";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";

let view = null;
let host = null;

function destroy() {
  if (view) {
    view.destroy();
    view = null;
  }
  if (host) {
    host.remove();
    host = null;
  }
}

function languageExtension(language) {
  if (language === "python" || language === "py") return python();
  if (language === "node" || language === "js" || language === "javascript") return javascript();
  if (language === "ts" || language === "typescript") return javascript({ typescript: true });
  return [];
}

const theme = EditorView.theme({
  "&": { backgroundColor: "#fcfcfd", fontSize: "12px" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: '"JetBrains Mono", "SFMono-Regular", Consolas, monospace',
    lineHeight: "19px",
    minHeight: "240px",
  },
  ".cm-content": { padding: "9px 0", caretColor: "#101828" },
  ".cm-line": { padding: "0 12px" },
  ".cm-gutters": {
    backgroundColor: "#f8f9fb",
    color: "#98a2b3",
    borderRight: "1px solid #e4e7ec",
  },
  ".cm-activeLine": { backgroundColor: "#f4f7fb" },
  ".cm-activeLineGutter": { backgroundColor: "#eef2f7" },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": { backgroundColor: "#dbe8fb" },
});

function mount(textarea, language, onChange) {
  destroy();
  if (!textarea) return;
  const editor = textarea.closest(".editor");
  if (editor) editor.classList.add("cm-active");
  textarea.style.display = "none";
  host = document.createElement("div");
  host.className = "cm-host";
  textarea.after(host);
  view = new EditorView({
    doc: textarea.value,
    parent: host,
    extensions: [
      basicSetup,
      keymap.of([indentWithTab]),
      EditorState.readOnly.of(Boolean(textarea.disabled)),
      EditorView.editable.of(!textarea.disabled),
      theme,
      languageExtension(language),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged) return;
        textarea.value = update.state.doc.toString();
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        if (onChange) onChange();
      }),
    ],
  });
}

window.FlowkitEditor = { mount, destroy };
