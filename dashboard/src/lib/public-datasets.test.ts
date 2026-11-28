import { describe, expect, it } from "vitest";
import { cleanSearch, cleanSort, hubUrl, looksLikeChatData, licenceText, parseHfDatasets, topUseCases, useCaseToQuery, USE_CASE_QUERIES } from "./public-datasets";

describe("useCaseToQuery", () => {
  it("maps only the fixed words", () => {
    expect(useCaseToQuery("summarization")?.filter).toBe("task_categories:summarization");
    expect(useCaseToQuery("code")?.search).toBe("code instruction");
    expect(useCaseToQuery("my secret project")).toBeNull();
    expect(useCaseToQuery("__proto__")).toBeNull();
    expect(useCaseToQuery("constructor")).toBeNull();
  });
  it("covers every use-case word the gateway labels with", () => {
    for (const w of ["classification", "extraction", "qa", "reasoning", "rewriting", "summarization", "translation", "other", "code", "creative", "tool_use", "vision"]) expect(USE_CASE_QUERIES[w]).toBeTruthy();
  });
});

describe("cleanSearch and hubUrl", () => {
  it("keeps letters, digits and a few marks, and cuts long text", () => {
    expect(cleanSearch("  support   chat! <b>x</b> ")).toBe("support chat b x b");
    expect(cleanSearch("x".repeat(200))).toHaveLength(60);
    expect(cleanSearch(undefined)).toBe("");
  });
  it("builds the list url on the configured base, with only known parameters", () => {
    const u = new URL(hubUrl("http://127.0.0.1:9015", { search: "support chat", filter: "task_categories:summarization" }));
    expect(u.origin).toBe("http://127.0.0.1:9015");
    expect(u.pathname).toBe("/api/datasets");
    expect(u.searchParams.get("search")).toBe("support chat");
    expect(u.searchParams.get("filter")).toBe("task_categories:summarization");
    expect(u.searchParams.get("limit")).toBe("20");
    expect(new URL(hubUrl("https://huggingface.co", { filter: "bad filter;x" })).searchParams.get("filter")).toBeNull();
    expect(new URL(hubUrl("http://h:1/hf", {})).pathname).toBe("/hf/api/datasets");
  });
});

describe("looksLikeChatData", () => {
  it("counts conversation and instruction tags or names", () => {
    expect(looksLikeChatData("a/b", ["task_categories:conversational"])).toBe(true);
    expect(looksLikeChatData("a/b", ["format:instruction"])).toBe(true);
    expect(looksLikeChatData("a/b", ["task_ids:dialogue-modeling"])).toBe(true);
    expect(looksLikeChatData("a/b", ["instruction-tuning"])).toBe(true);
    expect(looksLikeChatData("HuggingFaceH4/ultrachat_200k", [])).toBe(true);
    expect(looksLikeChatData("org/code-instruct", [])).toBe(true);
    expect(looksLikeChatData("tatsu-lab/alpaca", [])).toBe(true);
  });
  it("does not count plain text-generation or question-answering, licences or look-alike words", () => {
    expect(looksLikeChatData("a/android-times-articles", ["task_categories:text-generation", "task_categories:summarization"])).toBe(false);
    expect(looksLikeChatData("a/b", ["task_categories:question-answering"])).toBe(false);
    expect(looksLikeChatData("a/b", ["license:chat-1"])).toBe(false);
    expect(looksLikeChatData("a/machine-translation", ["task_categories:translation"])).toBe(false);
    expect(looksLikeChatData("org/instrumentation", [])).toBe(false);
  });
});

describe("sorting", () => {
  it("accepts only the three known sorts", () => {
    expect(cleanSort("likes")).toBe("likes");
    expect(cleanSort("lastModified")).toBe("lastModified");
    expect(cleanSort("evil;drop")).toBe("downloads");
    expect(cleanSort(undefined)).toBe("downloads");
    expect(new URL(hubUrl("https://huggingface.co", { sort: "likes" })).searchParams.get("sort")).toBe("likes");
    expect(new URL(hubUrl("https://huggingface.co", {})).searchParams.get("sort")).toBe("downloads");
  });
});

describe("parseHfDatasets", () => {
  const row = { id: "org/data", downloads: 1200, likes: 5, lastModified: "2026-10-01T10:00:00.000Z", tags: ["license:apache-2.0", "task_categories:question-answering", "size_categories:10K<n<100K"] };
  it("reads a row and its licence, tasks, size and chat fit", () => {
    expect(parseHfDatasets([row])).toEqual([{ id: "org/data", url: "https://huggingface.co/datasets/org/data", downloads: 1200, likes: 5, updated: "2026-10-01", licence: "Apache-2.0", tasks: ["question-answering"], size: "10K<n<100K", chatFit: false }]);
  });
  it("drops private, disabled and malformed rows and survives junk", () => {
    expect(parseHfDatasets([{ ...row, private: true }, { ...row, disabled: true }, { id: "../x" }, null, 5, { id: 3 }])).toEqual([]);
    expect(parseHfDatasets({ error: "x" })).toEqual([]);
    expect(parseHfDatasets(null)).toEqual([]);
  });
  it("says so in words when there is no licence", () => {
    expect(licenceText([])).toBe("Unknown: check before use");
    expect(licenceText(["license:cc-by-nc-4.0"])).toMatch(/no commercial use/);
    expect(licenceText(["license:weird-1"])).toBe("WEIRD-1");
  });
});

describe("topUseCases", () => {
  it("takes the most used usable words with their share of ALL traffic", () => {
    const r = topUseCases([{ k: "qa", n: 30 }, { k: "not labelled", n: 40 }, { k: "summarization", n: 20 }, { k: "classification", n: 10 }], 2);
    expect(r).toEqual([{ useCase: "qa", percent: 30 }, { useCase: "summarization", percent: 20 }]);
  });
  it("is empty without traffic", () => { expect(topUseCases([])).toEqual([]); });
});
