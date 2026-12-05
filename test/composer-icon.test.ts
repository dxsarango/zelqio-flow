import { findSvgIconProblem } from "@getpaseo/plugin";
import { describe, expect, it } from "vitest";
import { zelqioMark } from "../client/brand";

describe("composer control icon", () => {
  it("is Zelqio's own valid inline SVG and not a Paseo icon name such as Workflow", () => {
    expect(typeof zelqioMark).toBe("object");
    expect(findSvgIconProblem(zelqioMark.svg)).toBeNull();
  });
});
