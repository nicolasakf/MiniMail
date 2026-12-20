import { useEffect, useRef } from "react";

import { createDocument, type Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";

import { signatureFor, type ComposeLibrary } from "@shared/compose-library";

import type { ComposeSeed } from "@/lib/compose";
import { cleanEditorHtml } from "@/lib/rich-compose";
import { blocksOf, findSignature, isBlankLine } from "@/lib/signature-block";

const parse = (editor: Editor, html: string) => createDocument(cleanEditorHtml(html, true), editor.schema);

/** A message nothing was written or saved for yet: not a draft being continued. */
const isUnwritten = (seed: ComposeSeed) => !seed.draftId && !seed.serverMessageId && seed.bodyHtml === undefined;

/**
 * Puts the signature where the person writes: in an empty body, under one line to write on; in the plain text
 * of a forward, which starts with two empty lines, between them and the original; otherwise under what is written.
 */
function add(editor: Editor, html: string): void {
  const { doc, schema } = editor.state;
  const line = () => schema.nodes.paragraph!.create();
  const block = blocksOf(parse(editor, html));
  const blocks = blocksOf(doc);
  const tr = editor.state.tr;
  if (blocks.every(isBlankLine)) {
    // One line to write on and one between that and the signature.
    tr.replaceWith(0, doc.content.size, [line(), line(), ...block]);
    tr.setSelection(TextSelection.create(tr.doc, 1));
  } else if (blocks.length > 2 && isBlankLine(blocks[0]!) && isBlankLine(blocks[1]!)) {
    tr.insert(blocks[0]!.nodeSize + blocks[1]!.nodeSize, [...block, line()]);
  } else {
    tr.insert(doc.content.size, [line(), ...block]);
  }
  editor.view.dispatch(tr.setMeta("addToHistory", false));
}

/** Swaps (or with null, removes) the signature `from`, only while it stands untouched. */
function swap(editor: Editor, from: string, to: string | null, undoable: boolean): boolean {
  const { doc, schema } = editor.state;
  const found = findSignature(doc, parse(editor, from));
  if (!found) return false;
  const tr = editor.state.tr;
  if (to !== null) tr.replaceWith(found.from, found.to, blocksOf(parse(editor, to)));
  else if (found.blankAbove && found.blankBelow) tr.replaceWith(0, doc.content.size, schema.nodes.paragraph!.create());
  else tr.delete(found.from, found.to);
  editor.view.dispatch(undoable ? tr : tr.setMeta("addToHistory", false));
  return true;
}

/**
 * Starts a message with the sending account's default signature (a reply or a forward only where Settings add
 * it), and follows a change of the From account while that signature is still untouched.
 */
export function useDefaultSignature({ editorRef, library, accountId, seed, onPlaced }: {
  editorRef: React.RefObject<Editor | null>;
  library: ComposeLibrary | null;
  accountId: string;
  seed: ComposeSeed;
  /** Called after the composer itself put a signature in or took it out, which is not something the person changed. */
  onPlaced: () => void;
}) {
  /** The signature taken to be this message's own, for the account it was last looked up for. */
  const placed = useRef<{ accountId: string; html: string | null } | null>(null);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !library) return;
    const previous = placed.current;
    if (previous?.accountId === accountId) return;
    const html = signatureFor(library, accountId, seed.mode)?.html ?? null;
    placed.current = { accountId, html };
    // A continued draft keeps what it was saved with.
    if (previous === null && !isUnwritten(seed)) return;
    if (previous?.html) swap(editor, previous.html, html, false);
    else if (html) add(editor, html);
    else return;
    onPlaced();
  }, [accountId, editorRef, library, onPlaced, seed]);

  return {
    /** Whether the body holds the default signature and nothing else, which is not worth keeping as a draft. */
    isBlank(): boolean {
      const editor = editorRef.current;
      const html = placed.current?.html;
      if (!editor || !html) return false;
      const found = findSignature(editor.state.doc, parse(editor, html));
      return Boolean(found?.blankAbove && found.blankBelow);
    },
    /** A signature picked by hand takes the place of the default one. False when there is none to replace. */
    replaceWith(html: string): boolean {
      const editor = editorRef.current;
      const current = placed.current;
      if (!editor || !current) return false;
      const replaced = current.html !== null && swap(editor, current.html, html, true);
      placed.current = { ...current, html };
      return replaced;
    },
  };
}
