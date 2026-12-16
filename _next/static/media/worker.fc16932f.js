import { codeStylingToThemeOrThemes } from '@mintlify/common';
import { shellPlaceholderTransformer } from '@mintlify/mdx/plugins/shell-placeholder-transformer';
import {
  transformerMetaHighlight,
  transformerNotationDiff,
  transformerNotationFocus,
  transformerNotationHighlight,
} from '@shikijs/transformers';
import { expose } from 'comlink';
import { hastToHtml } from 'shiki/core';

import { createShikiHighlighter } from './bundle.ts';
import {
  LINE_DIFF_ADD_CLASS_NAME,
  LINE_DIFF_REMOVE_CLASS_NAME,
  LINE_FOCUS_CLASS_NAME,
  LINE_HIGHLIGHT_CLASS_NAME,
  shikiColorReplacements,
  shikiLangMap,
} from './constants.ts';

const matchAlgorithm = {
  matchAlgorithm: 'v3',
};

const transformers = [
  transformerMetaHighlight({
    className: LINE_HIGHLIGHT_CLASS_NAME,
  }),
  transformerNotationHighlight({
    ...matchAlgorithm,
    classActiveLine: LINE_HIGHLIGHT_CLASS_NAME,
  }),
  transformerNotationFocus({
    ...matchAlgorithm,
    classActiveLine: LINE_FOCUS_CLASS_NAME,
  }),
  transformerNotationDiff({
    ...matchAlgorithm,
    classLineAdd: LINE_DIFF_ADD_CLASS_NAME,
    classLineRemove: LINE_DIFF_REMOVE_CLASS_NAME,
  }),
];

let highlighter;

const ready = createShikiHighlighter({ themes: [], langs: [] }).then((created) => {
  highlighter = created;
});

function getShikiLanguage(lang) {
  const text = 'text';
  const n = Number(lang);
  const isStatus = !Number.isNaN(n) && Number.isFinite(n) && n > 99 && n < 600;
  return isStatus ? 'json' : lang ? (shikiLangMap[lang.toLowerCase()] ?? text) : text;
}

function getLanguageFromClassName(className, fallback) {
  const m = /language-(\w+)/.exec(className ?? '');
  return m ? (m[1] ?? 'text') : (fallback ?? 'text');
}

const loadedLangs = new Set();
const langLoads = new Map();
const themeLoads = new Map();

function loadTheme(theme) {
  let pending = themeLoads.get(theme);
  if (!pending) {
    pending = highlighter.loadTheme(theme).catch((err) => {
      themeLoads.delete(theme);
      throw err;
    });
    themeLoads.set(theme, pending);
  }
  return pending;
}

function loadLanguage(lang) {
  if (lang === 'text' || loadedLangs.has(lang)) return;
  let pending = langLoads.get(lang);
  if (!pending) {
    pending = highlighter.loadLanguage(lang).then(
      () => {
        loadedLangs.add(lang);
      },
      (err) => {
        langLoads.delete(lang);
        throw err;
      }
    );
    langLoads.set(lang, pending);
  }
  return pending;
}

function highlightSync(opts) {
  let lang =
    'language' in opts ? opts.language : getLanguageFromClassName(opts.className, opts.fileName);
  let html = undefined;
  if (lang) {
    const shikiLang = getShikiLanguage(lang);
    const serializer =
      !!opts.opts?.highlightedLines?.length || !!opts.opts?.focusedLines?.length
        ? 'codeToHast'
        : 'codeToHtml';
    const code = opts.codeString.trim();
    const themeOrThemes = codeStylingToThemeOrThemes(opts.codeBlockTheme);
    html = highlighter[serializer](code, {
      lang: shikiLang,
      ...themeOrThemes,
      colorReplacements: { ...shikiColorReplacements },
      transformers:
        shikiLang === 'bash' ? [...transformers, shellPlaceholderTransformer] : transformers,
      tabindex: false,
      ...opts.opts,
    });
  }
  if (typeof html !== 'object') return html;
  const pre = html.children[0];
  if (pre?.type === 'element' && pre.tagName === 'pre') {
    const spanElements = pre.children[0].children.filter(
      (child) => child.type === 'element' && child.tagName === 'span'
    );
    spanElements.forEach((c, i) => {
      if (typeof c.properties.class === 'string') {
        if (opts.opts?.highlightedLines?.includes(i + 1)) {
          c.properties.class += ' line-highlight';
        }

        if (opts.opts?.focusedLines?.includes(i + 1)) {
          c.properties.class += ' line-focus';
        }
      } else if (Array.isArray(c.properties.class)) {
        if (opts.opts?.highlightedLines?.includes(i + 1)) {
          c.properties.class.push('line-highlight');
        }

        if (opts.opts?.focusedLines?.includes(i + 1)) {
          c.properties.class.push('line-focus');
        }
      }
    });
  }
  return hastToHtml(html);
}

async function highlight(props) {
  await ready;
  const lang =
    'language' in props
      ? props.language
      : getLanguageFromClassName(props.className, props.fileName);
  const { themes } = codeStylingToThemeOrThemes(props.codeBlockTheme);
  await Promise.all([
    loadLanguage(getShikiLanguage(lang)),
    ...Object.values(themes).map(loadTheme),
  ]);
  return highlightSync(props);
}

expose({ highlight, ready });
