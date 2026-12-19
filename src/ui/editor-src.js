import { basicSetup } from "codemirror";
import { indentWithTab } from "@codemirror/commands";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { tags } from "@lezer/highlight";

let view = null;
let host = null;
let currentTextarea = null;
let currentTheme = readTheme();
let currentOptions = {};

const themeCompartment = new Compartment();

function readTheme() {
  try {
    const stored = localStorage.getItem("flowkit.theme");
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    /* ignore */
  }
  if (typeof document !== "undefined" && document.documentElement?.dataset?.theme === "light") {
    return "light";
  }
  return "dark";
}

/* ------------------------------------------------------------- dark theme */
const darkEditorTheme = EditorView.theme(
  {
    "&": {
      backgroundColor: "#0d0e14",
      color: "#d7dae5",
      fontSize: "12.5px",
      height: "100%",
    },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": {
      fontFamily: '"JetBrains Mono", "SFMono-Regular", "Cascadia Code", Consolas, monospace',
      lineHeight: "1.65",
      height: "100%",
      overflow: "auto",
    },
    ".cm-content": { caretColor: "#a5b4fc", padding: "10px 0" },
    ".cm-line": { padding: "0 14px" },
    ".cm-gutters": {
      backgroundColor: "#0a0b10",
      color: "#4b4d63",
      borderRight: "1px solid rgba(255, 255, 255, 0.06)",
      paddingLeft: "4px",
    },
    ".cm-activeLine": { backgroundColor: "rgba(99, 102, 241, 0.07)" },
    ".cm-activeLineGutter": { backgroundColor: "rgba(99, 102, 241, 0.1)", color: "#a5b4fc" },
    ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection": {
      backgroundColor: "rgba(99, 102, 241, 0.28) !important",
    },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "#a5b4fc" },
    ".cm-matchingBracket": {
      backgroundColor: "rgba(6, 182, 212, 0.16)",
      outline: "1px solid rgba(6, 182, 212, 0.4)",
    },
    ".cm-tooltip": {
      backgroundColor: "#181a24",
      border: "1px solid rgba(255, 255, 255, 0.12)",
      color: "#f4f4f8",
    },
    ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
      backgroundColor: "rgba(99, 102, 241, 0.24)",
      color: "#fff",
    },
    ".cm-panels": { backgroundColor: "#0d0e12", color: "#d7dae5" },
    ".cm-searchMatch": { backgroundColor: "rgba(245, 158, 11, 0.25)" },
    ".cm-foldPlaceholder": {
      backgroundColor: "#181a24",
      border: "1px solid rgba(255, 255, 255, 0.12)",
      color: "#a1a1b5",
    },
  },
  { dark: true }
);

const darkHighlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.controlKeyword, tags.moduleKeyword], color: "#c084fc" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: "#34d399" },
  { tag: [tags.escape], color: "#6ee7b7" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "#fbbf24" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "#60a5fa" },
  { tag: [tags.definition(tags.variableName), tags.definition(tags.propertyName)], color: "#93c5fd" },
  { tag: [tags.variableName], color: "#e2e8f0" },
  { tag: [tags.propertyName], color: "#7dd3fc" },
  { tag: [tags.typeName, tags.className, tags.namespace], color: "#22d3ee" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: "#5c6370", fontStyle: "italic" },
  { tag: [tags.meta], color: "#a78bfa" },
  { tag: [tags.operator, tags.punctuation, tags.bracket], color: "#94a3b8" },
  { tag: [tags.self], color: "#f472b6" },
  { tag: [tags.invalid], color: "#f43f5e" },
]);

/* ------------------------------------------------------------ light theme */
const lightEditorTheme = EditorView.theme(
  {
    "&": {
      backgroundColor: "#ffffff",
      color: "#1e293b",
      fontSize: "12.5px",
      height: "100%",
    },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": {
      fontFamily: '"JetBrains Mono", "SFMono-Regular", "Cascadia Code", Consolas, monospace',
      lineHeight: "1.65",
      height: "100%",
      overflow: "auto",
    },
    ".cm-content": { caretColor: "#4f46e5", padding: "10px 0" },
    ".cm-line": { padding: "0 14px" },
    ".cm-gutters": {
      backgroundColor: "#f8f9fc",
      color: "#94a3b8",
      borderRight: "1px solid rgba(15, 23, 42, 0.07)",
      paddingLeft: "4px",
    },
    ".cm-activeLine": { backgroundColor: "rgba(79, 70, 229, 0.045)" },
    ".cm-activeLineGutter": { backgroundColor: "rgba(79, 70, 229, 0.08)", color: "#4f46e5" },
    ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection": {
      backgroundColor: "rgba(79, 70, 229, 0.16) !important",
    },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "#4f46e5" },
    ".cm-matchingBracket": {
      backgroundColor: "rgba(8, 145, 178, 0.1)",
      outline: "1px solid rgba(8, 145, 178, 0.35)",
    },
    ".cm-tooltip": {
      backgroundColor: "#ffffff",
      border: "1px solid rgba(15, 23, 42, 0.12)",
      color: "#0f172a",
    },
    ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
      backgroundColor: "rgba(79, 70, 229, 0.1)",
      color: "#0f172a",
    },
    ".cm-panels": { backgroundColor: "#f6f7fb", color: "#0f172a" },
    ".cm-searchMatch": { backgroundColor: "rgba(245, 158, 11, 0.22)" },
    ".cm-foldPlaceholder": {
      backgroundColor: "#f1f5f9",
      border: "1px solid rgba(15, 23, 42, 0.12)",
      color: "#475569",
    },
  },
  { dark: false }
);

const lightHighlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.controlKeyword, tags.moduleKeyword], color: "#7c3aed" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: "#059669" },
  { tag: [tags.escape], color: "#0d9488" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "#b45309" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "#2563eb" },
  { tag: [tags.definition(tags.variableName), tags.definition(tags.propertyName)], color: "#1d4ed8" },
  { tag: [tags.variableName], color: "#0f172a" },
  { tag: [tags.propertyName], color: "#0369a1" },
  { tag: [tags.typeName, tags.className, tags.namespace], color: "#0891b2" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: "#94a3b8", fontStyle: "italic" },
  { tag: [tags.meta], color: "#7c3aed" },
  { tag: [tags.operator, tags.punctuation, tags.bracket], color: "#475569" },
  { tag: [tags.self], color: "#db2777" },
  { tag: [tags.invalid], color: "#e11d48" },
]);

function themeExtension(mode) {
  const dark = mode !== "light";
  return [
    dark ? darkEditorTheme : lightEditorTheme,
    syntaxHighlighting(dark ? darkHighlightStyle : lightHighlightStyle),
  ];
}

function languageExtension(language) {
  const lang = String(language || "").toLowerCase();
  if (lang === "python" || lang === "py") return python();
  if (
    lang === "node" ||
    lang === "js" ||
    lang === "javascript" ||
    lang === "ts" ||
    lang === "typescript" ||
    lang === ""
  ) {
    return javascript({ typescript: true });
  }
  return [];
}

function destroy() {
  if (view) {
    try {
      view.destroy();
    } catch {
      /* ignore */
    }
    view = null;
  }
  if (host) {
    host.remove();
    host = null;
  }
  if (currentTextarea) {
    try {
      currentTextarea.style.display = "";
      currentTextarea.closest(".editor")?.classList.remove("cm-active");
    } catch {
      /* element may already be detached */
    }
    currentTextarea = null;
  }
  currentOptions = {};
}

function normalizeMountArgs(optionsOrLanguage, onChange) {
  if (typeof optionsOrLanguage === "string" || optionsOrLanguage == null) {
    return {
      language: optionsOrLanguage || "node",
      onChange: typeof onChange === "function" ? onChange : undefined,
    };
  }
  return { ...optionsOrLanguage };
}

function mount(textarea, optionsOrLanguage, onChange) {
  destroy();
  if (!textarea) return null;
  const options = normalizeMountArgs(optionsOrLanguage, onChange);
  currentOptions = options;
  currentTextarea = textarea;
  const readOnly = options.readOnly !== undefined ? Boolean(options.readOnly) : Boolean(textarea.disabled);
  const theme = options.theme === "light" || options.theme === "dark" ? options.theme : readTheme();
  currentTheme = theme;

  const editor = textarea.closest(".editor");
  if (editor) editor.classList.add("cm-active");
  textarea.style.display = "none";
  host = document.createElement("div");
  host.className = "cm-host";
  textarea.after(host);

  const extensions = [
    basicSetup,
    keymap.of([
      {
        key: "Mod-s",
        preventDefault: true,
        run: () => {
          currentOptions.onSave?.();
          return true;
        },
      },
      {
        key: "Mod-Enter",
        preventDefault: true,
        run: () => {
          currentOptions.onTest?.();
          return true;
        },
      },
      indentWithTab,
    ]),
    EditorState.readOnly.of(readOnly),
    EditorView.editable.of(!readOnly),
    themeCompartment.of(themeExtension(theme)),
    languageExtension(options.language),
    EditorView.updateListener.of((update) => {
      if (!update.docChanged) return;
      const value = update.state.doc.toString();
      textarea.value = value;
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      currentOptions.onChange?.(value, update);
    }),
  ];

  view = new EditorView({
    state: EditorState.create({ doc: textarea.value, extensions }),
    parent: host,
  });
  return view;
}

function setTheme(mode) {
  currentTheme = mode === "light" ? "light" : "dark";
  if (view) {
    view.dispatch({
      effects: themeCompartment.reconfigure(themeExtension(currentTheme)),
    });
  }
}

function insertText(snippet) {
  if (!view) {
    if (currentTextarea) {
      const start = currentTextarea.selectionStart ?? currentTextarea.value.length;
      const end = currentTextarea.selectionEnd ?? start;
      currentTextarea.value =
        currentTextarea.value.slice(0, start) + snippet + currentTextarea.value.slice(end);
      currentTextarea.dispatchEvent(new Event("input", { bubbles: true }));
      currentTextarea.focus();
      currentTextarea.selectionStart = currentTextarea.selectionEnd = start + snippet.length;
      return true;
    }
    return false;
  }
  const selection = view.state.selection.main;
  const from = selection.from;
  const to = selection.to;
  view.dispatch({
    changes: { from, to, insert: snippet },
    selection: { anchor: from + snippet.length },
    scrollIntoView: true,
  });
  view.focus();
  return true;
}

function getValue() {
  if (view) return view.state.doc.toString();
  if (currentTextarea) return currentTextarea.value;
  return "";
}

function setValue(value) {
  if (!view) {
    if (currentTextarea) {
      currentTextarea.value = value;
      currentTextarea.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return;
  }
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: value },
  });
}

function focus() {
  view?.focus();
  if (!view) currentTextarea?.focus();
}

window.FlowkitEditor = {
  mount,
  destroy,
  setTheme,
  insertText,
  getValue,
  setValue,
  focus,
  get mounted() {
    return Boolean(view);
  },
  get theme() {
    return currentTheme;
  },
};
