import { afterEach, describe, expect, it, vi } from "vitest";
import type { AiGrant, AiTask } from "@shared/extensions";
import { answerShape, buildExtractSchema, infer } from "./inference";

const mail = { from: { name: "Sample", email: "sales@example.org" }, subject: "Invoice", date: "2026-10-10", text: "Paid $23" };
const grant: AiGrant = { id: "receipt", provider: "vercel", model: "typesafe-ai/jev", mode: "manual" };
const task: AiTask = { id: "receipt", input: "snippet", kind: "choice", instructions: "Is this a receipt?", criteria: { yes: "Paid", no: "Other" } };
const signal = new AbortController().signal;

function respond(data: unknown) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json(data));
  vi.stubGlobal("fetch", fetch);
  return () => JSON.parse(String(fetch.mock.calls[0][1].body));
}

function gatewayChatResponse(text: string) {
  return {
    content: [{ type: "text", text }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: { inputTokens: { total: 80 }, outputTokens: { total: 10 } },
    warnings: [],
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("sidebar AI requests with a simulated provider", () => {
  it("sends the zero retention option through the actual Gateway decision adapter", async () => {
    const request = respond({ answers: { result: { type: "choice", choice: "yes", probabilities: { yes: 1, no: 0 } } } });
    expect(await infer(task, grant, mail, "test-key", signal)).toEqual({ choice: "yes", probabilities: { yes: 1, no: 0 } });
    expect(request().providerOptions.gateway.zeroDataRetention).toBe(true);
    expect(JSON.stringify(request())).not.toContain("test-key");
  });

  it("uses the approved OpenRouter decision model and rejects unknown answers", async () => {
    const request = respond({ answers: { result: { type: "choice", choice: "other" } } });
    await expect(infer(task, { ...grant, provider: "openrouter", model: "typesafe/jev-1.13" }, mail, "test-key", signal)).rejects.toThrow("Invalid decision");
    expect(request()).toMatchObject({ model: "typesafe/jev-1.13", state: mail });
  });

  it("parses typed fields with the actual Gateway chat adapter and requests zero retention", async () => {
    const request = respond(gatewayChatResponse('{"amount":23,"renewal":null}'));
    const result = await infer({ ...task, kind: "extract", fields: { amount: "number", renewal: "string" } },
      { ...grant, model: "openai/gpt-4.1-nano" }, mail, "test-key", signal);
    expect(result).toEqual({ amount: 23, renewal: null });
    expect(request().providerOptions.gateway.zeroDataRetention).toBe(true);
    expect(request().prompt[0].content).not.toContain(mail.text);
    // Said in words too, for a provider that drops the format sent with the request.
    expect(request().prompt[0].content).toContain(answerShape({ amount: "number", renewal: "string" }));
    expect(request().prompt[0].content).toContain('"amount": <number or null>,');
  });

  it("returns only the generated text from OpenRouter and sends ZDR on Vercel Gateway text calls", async () => {
    const orRequest = respond({
      id: "test", model: "openai/gpt-4.1-nano", created: 0, object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "Payment received" }, finish_reason: "stop" }],
    });
    const orResult = await infer({ ...task, kind: "text" }, { ...grant, provider: "openrouter", model: "openai/gpt-4.1-nano" }, mail, "test-key", signal);
    expect(orResult).toBe("Payment received");
    expect(orRequest().model).toBe("openai/gpt-4.1-nano");

    const gwRequest = respond(gatewayChatResponse("Paid invoice summary"));
    const gwResult = await infer({ ...task, kind: "text" }, { ...grant, provider: "vercel", model: "openai/gpt-4.1-nano" }, mail, "test-key", signal);
    expect(gwResult).toBe("Paid invoice summary");
    expect(gwRequest().providerOptions.gateway.zeroDataRetention).toBe(true);
  });

  it("builds strict Zod schemas with descriptions, enums, and nested arrays of objects", async () => {
    const extractTask: AiTask = {
      id: "invoice",
      input: "body",
      kind: "extract",
      instructions: "Extract invoice details.",
      fields: {
        vendor: "string",
        total: { type: "number", description: "Total amount billed" },
        paid: { type: "boolean", description: "Whether paid in full" },
        currency: { type: "enum", values: ["USD", "EUR", "BRL"], description: "ISO 4217 currency code" },
        tags: { type: "array", items: "string", description: "Short labels" },
        categories: { type: "array", items: { type: "enum", values: ["software", "travel", "tax"] } },
        lines: {
          type: "array",
          description: "Invoice line items",
          items: {
            type: "object",
            fields: {
              name: { type: "string", description: "Item description" },
              price: "number",
              kind: { type: "enum", values: ["item", "tax"], description: "Line type" },
            },
          },
        },
      },
    };

    const output = {
      vendor: "Sample Corp",
      total: 23.5,
      paid: true,
      currency: "USD",
      tags: ["receipt", "monthly"],
      categories: ["software"],
      lines: [
        { name: "Pro plan", price: 20, kind: "item" },
        { name: null, price: 3.5, kind: "tax" },
      ],
    };
    const request = respond(gatewayChatResponse(JSON.stringify(output)));
    const result = await infer(extractTask, { ...grant, model: "openai/gpt-4.1-nano" }, mail, "test-key", signal);
    expect(result).toEqual(output);

    const body = request();
    expect(body.providerOptions.gateway.zeroDataRetention).toBe(true);
    const serialized = JSON.stringify(body.responseFormat ?? body);
    expect(serialized).toContain("Total amount billed");
    expect(serialized).toContain("ISO 4217 currency code");
    expect(serialized).toContain("Invoice line items");
    expect(serialized).toContain("Item description");

    const schema = buildExtractSchema(extractTask.fields);
    // Rejects invalid enum value
    expect(schema.safeParse({ ...output, currency: "GBP" }).success).toBe(false);
    // Rejects invalid array enum item
    expect(schema.safeParse({ ...output, categories: ["unknown"] }).success).toBe(false);
    // Rejects extra property inside strict nested array object
    expect(schema.safeParse({
      ...output,
      lines: [{ name: "Pro", price: 20, kind: "item", extra: true }],
    }).success).toBe(false);
    // Accepts null for nullable enum and array fields
    expect(schema.safeParse({
      vendor: null, total: null, paid: null, currency: null, tags: null, categories: null, lines: null,
    }).success).toBe(true);
  });

  it("includes attachments only when input is body+attachments and attachments are present", async () => {
    const mailWithAttachments = {
      ...mail,
      attachments: [{ name: "invoice.pdf", text: "Line 1: $23.00" }],
    };

    // Included for body+attachments chat extract
    const withAttReq = respond(gatewayChatResponse('{"amount":23}'));
    await infer(
      { id: "bill", input: "body+attachments", kind: "extract", instructions: "Read price", fields: { amount: "number" } },
      { ...grant, model: "openai/gpt-4.1-nano" },
      mailWithAttachments,
      "test-key",
      signal,
    );
    const userMsgWithAtt = withAttReq().prompt.find((m: { role: string }) => m.role === "user");
    const parsedWithAtt = JSON.parse(typeof userMsgWithAtt.content === "string" ? userMsgWithAtt.content : userMsgWithAtt.content[0].text);
    expect(parsedWithAtt.attachments).toEqual([{ name: "invoice.pdf", text: "Line 1: $23.00" }]);

    // Included for body+attachments choice
    const choiceAttReq = respond({ answers: { result: { type: "choice", choice: "yes", probabilities: { yes: 0.9, no: 0.1 } } } });
    await infer(
      { ...task, input: "body+attachments" },
      { ...grant, provider: "openrouter", model: "typesafe/jev-1.13" },
      mailWithAttachments,
      "test-key",
      signal,
    );
    expect(choiceAttReq().state.attachments).toEqual([{ name: "invoice.pdf", text: "Line 1: $23.00" }]);

    // Omitted when input is body+attachments but attachments are absent or empty
    const emptyAttReq = respond(gatewayChatResponse('{"amount":23}'));
    await infer(
      { id: "bill", input: "body+attachments", kind: "extract", instructions: "Read price", fields: { amount: "number" } },
      { ...grant, model: "openai/gpt-4.1-nano" },
      { ...mail, attachments: [] },
      "test-key",
      signal,
    );
    const userMsgEmpty = emptyAttReq().prompt.find((m: { role: string }) => m.role === "user");
    const parsedEmpty = JSON.parse(typeof userMsgEmpty.content === "string" ? userMsgEmpty.content : userMsgEmpty.content[0].text);
    expect(Object.keys(parsedEmpty).sort()).toEqual(["date", "from", "subject", "text"]);

    // Omitted when input is body even if attachments were present on mail
    const bodyOnlyReq = respond(gatewayChatResponse('{"amount":23}'));
    await infer(
      { id: "bill", input: "body", kind: "extract", instructions: "Read price", fields: { amount: "number" } },
      { ...grant, model: "openai/gpt-4.1-nano" },
      mailWithAttachments,
      "test-key",
      signal,
    );
    const userMsgBodyOnly = bodyOnlyReq().prompt.find((m: { role: string }) => m.role === "user");
    const parsedBodyOnly = JSON.parse(typeof userMsgBodyOnly.content === "string" ? userMsgBodyOnly.content : userMsgBodyOnly.content[0].text);
    expect(Object.keys(parsedBodyOnly).sort()).toEqual(["date", "from", "subject", "text"]);
  });
});
