import { describe, expect, it } from "vitest";

import type { Thread } from "@shared/threads";

import { acceptsDrop, draggedConversations } from "./category-drag";

function thread(id: string, email: string, categoryId: string | null, pinned = false): Thread {
  return { id, categoryId, pinned, latest: { from: { name: email.split("@")[0], email } } } as unknown as Thread;
}

const threads = [
  thread("a", "Shop@store.com", "ads"),
  thread("b", "shop@store.com", "ads"),
  thread("c", "shop@store.com", "news"),
  thread("d", "shop@store.com", "ads", true),
  thread("e", "ana@mail.com", null),
  thread("f", "bo@mail.com", null),
];

describe("draggedConversations", () => {
  const none = new Set<string>();

  it("takes only the row pressed when it is not part of the selection", () => {
    const dragged = draggedConversations({ type: "thread", threadId: "e" }, threads, new Set(["a", "f"]));
    expect(dragged).toMatchObject({ ids: ["e"] });
  });

  it("takes the whole selection from one of its rows", () => {
    const dragged = draggedConversations({ type: "thread", threadId: "e" }, threads, new Set(["e", "f"]));
    expect(dragged).toMatchObject({ ids: ["e", "f"] });
  });

  it("takes all of a sender's conversations in that category, pinned ones aside", () => {
    const dragged = draggedConversations({ type: "sender", kind: "ads", sender: "shop@store.com" }, threads, none);
    expect(dragged).toMatchObject({ ids: ["a", "b"], lead: { id: "a" } });
  });

  it("picks up nothing when the conversation is gone", () => {
    expect(draggedConversations({ type: "thread", threadId: "z" }, threads, none)).toBeNull();
  });
});

describe("acceptsDrop", () => {
  const drag = (ids: string[]) => draggedConversations({ type: "thread", threadId: ids[0] }, threads, new Set(ids))!;

  it("refuses the category everything is already in", () => {
    expect(acceptsDrop(drag(["a", "b"]), "ads")).toBe(false);
    expect(acceptsDrop(drag(["a", "b"]), "news")).toBe(true);
  });

  it("takes mail with no category, and a mix", () => {
    expect(acceptsDrop(drag(["e"]), "ads")).toBe(true);
    expect(acceptsDrop(drag(["a", "e"]), "ads")).toBe(true);
  });
});
