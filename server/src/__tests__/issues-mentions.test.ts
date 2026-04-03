import { describe, expect, it } from "vitest";
import { findMentionedAgentIdsByName } from "../services/issues.ts";

const AGENTS = [
  { id: "coder", name: "Coder" },
  { id: "qa", name: "QA" },
  { id: "qa-reviewer", name: "QA Reviewer" },
  { id: "frontend", name: "Frontend Engineering Lead" },
];

describe("findMentionedAgentIdsByName", () => {
  it("matches classic single-token mentions", () => {
    const ids = findMentionedAgentIdsByName("Please check this @Coder", AGENTS);
    expect(ids).toEqual(["coder"]);
  });

  it("matches multi-word mentions", () => {
    const ids = findMentionedAgentIdsByName("Can @QA Reviewer take this next?", AGENTS);
    expect(ids).toEqual(["qa-reviewer"]);
  });

  it("keeps single-token mentions working when mixed with multi-word mentions", () => {
    const ids = findMentionedAgentIdsByName("Assign @Coder and @QA Reviewer on this issue.", AGENTS);
    expect(ids).toEqual(["coder", "qa-reviewer"]);
  });

  it("prefers longest overlapping name match at the same mention location", () => {
    const ids = findMentionedAgentIdsByName("@QA Reviewer please pick this up.", AGENTS);
    expect(ids).toEqual(["qa-reviewer"]);
  });

  it("matches multi-word mentions with punctuation boundaries", () => {
    const ids = findMentionedAgentIdsByName("Need input from (@Frontend Engineering Lead).", AGENTS);
    expect(ids).toEqual(["frontend"]);
  });
});
