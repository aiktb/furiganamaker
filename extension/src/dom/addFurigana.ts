import { ExtStorage, FURIGANA_CLASS, type FuriganaType } from "@/constants";
import { type KanjiMark, sendMessage } from "@/message";
import { getGeneralSettings } from "@/storage/settings";

/**
 * Append ruby tag to all text nodes of a batch of elements.
 * @remarks
 * The parent element of the text node will be added with the FURIGANA_CLASS.
 * Elements that have already been marked will be skipped.
 * Ruby tag is "\<ruby>original\<rp>(\</rp>\<rt>reading\</rt>\<rp>)\</rp>\</ruby>".
 **/
export async function addFurigana(...elements: Element[]) {
  const japaneseTexts = elements.flatMap(collectTexts);
  // Read the DOM before the first await. The offsets that come back address the exact
  // text that was sent, and the page is free to rewrite a node while the request is
  // in flight, so the content each node had at request time has to be remembered.
  const snapshots = japaneseTexts.map((text) => text.textContent);
  const furiganaType = await getGeneralSettings(ExtStorage.FuriganaType);
  const tokensPerText = await tokenize(snapshots, furiganaType);

  // Read computed styles before mutating the DOM to avoid forced style recalculations.
  // Caches whether each element places its children in a flex/grid context (true/false).
  const blockifyingCache = new Map<Element, boolean>();
  const annotations = japaneseTexts.flatMap((text, index) => {
    const tokens = tokensPerText[index];
    // A node the page rewrote in the meantime would be annotated at the wrong offsets.
    if (!tokens?.length || text.textContent !== snapshots[index]) {
      return [];
    }
    return [
      {
        text,
        tokens,
        needsWrapper: isBlockifyingContainer(text.parentElement, blockifyingCache),
      },
    ];
  });

  for (const { text, tokens, needsWrapper } of annotations) {
    // Splitting a text node directly inside a flex/grid container turns each text
    // fragment and <ruby> into a separate flex/grid item and blockifies <ruby>,
    // breaking wrapping and ruby layout. Wrapping the text node keeps it as a single
    // item with a normal inline formatting context inside.
    if (needsWrapper) {
      const wrapper = document.createElement("furigana-wrapper");
      text.before(wrapper);
      wrapper.appendChild(text);
    }
    // reverse() prevents the range from being invalidated
    for (const token of tokens.reverse()) {
      const ruby = createRuby(token);
      const range = document.createRange();
      range.setStart(text, token.start);
      range.setEnd(text, token.end);
      range.deleteContents();
      range.insertNode(ruby);
    }
  }
}

const blockifyingDisplays = new Set(["flex", "inline-flex", "grid", "inline-grid"]);

/**
 * Whether `element` places its children in a blockifying (flex/grid) formatting context.
 * `cache` maps each checked element to that boolean result (`true` = flex/grid, `false` = not).
 */
const isBlockifyingContainer = (element: Element | null, cache: Map<Element, boolean>): boolean => {
  if (!element) {
    return false;
  }
  const cached = cache.get(element);
  if (cached !== undefined) {
    return cached;
  }
  const { display } = getComputedStyle(element);
  // `display: contents` generates no box of its own, so its children participate
  // directly in the parent's formatting context.
  const result =
    display === "contents"
      ? isBlockifyingContainer(element.parentElement, cache)
      : blockifyingDisplays.has(display);
  cache.set(element, result);
  return result;
};

const exclusionParentTagSet = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "RUBY",
  "RT",
  "TITLE",
  "TEXTAREA",
]);
const canAnnotateText = (text: Text): boolean => {
  const parent = text.parentElement;
  return parent !== null && !exclusionParentTagSet.has(parent.tagName) && !parent.isContentEditable;
};

const collectTexts = (element: Element): Text[] => {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (canAnnotateText(node)) {
      texts.push(node);
    }
  }
  return texts;
};

/** Tokenize a batch of texts, returning one array of marks per input text. */
const tokenize = async (texts: string[], furiganaType: FuriganaType): Promise<KanjiMark[][]> => {
  const tokensPerText: KanjiMark[][] = texts.map(() => []);
  // Performance Optimization: This will reduce the number of Service Worker requests by more than 50%.
  const indicesWithKanji = texts.flatMap((text, index) =>
    /\p{sc=Han}/v.test(text) ? [index] : [],
  );
  if (!indicesWithKanji.length) {
    return tokensPerText;
  }
  // One request for the whole batch. A page holds hundreds of text nodes, and asking
  // about them one at a time meant hundreds of serial round trips to the Service
  // Worker, each costing far more than tokenizing the text it carried.
  const { tokens } = await sendMessage("getKanjiMarks", {
    texts: indicesWithKanji.map((index) => texts[index]!),
    furiganaType,
  });
  for (const [position, index] of indicesWithKanji.entries()) {
    tokensPerText[index] = tokens[position] ?? [];
  }
  return tokensPerText;
};

const createRuby = (token: KanjiMark): HTMLElement => {
  const ruby = document.createElement("ruby");
  ruby.classList.add(FURIGANA_CLASS);
  if (token.isFiltered) {
    ruby.classList.add("isFiltered");
  }
  const rightParenthesisRp = document.createElement("rp");
  rightParenthesisRp.textContent = ")";
  const leftParenthesisRp = document.createElement("rp");
  leftParenthesisRp.textContent = "(";
  const originalText = document.createTextNode(token.original);

  const readingTextNode = document.createTextNode(token.reading);
  const rt = document.createElement("rt");
  rt.appendChild(readingTextNode);
  ruby.appendChild(originalText);
  ruby.appendChild(leftParenthesisRp);
  ruby.appendChild(rt);
  ruby.appendChild(rightParenthesisRp);
  return ruby;
};
