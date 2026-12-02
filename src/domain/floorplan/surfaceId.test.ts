import { describe, expect, it } from "vitest";
import { parseSurfaceId, surfaceId, toFaceX, toRefX } from "./surfaceId";

describe("surfaceId", () => {
  it("round trips both sides", () => {
    expect(parseSurfaceId(surfaceId("w1", "a"))).toEqual({ wallId: "w1", side: "a" });
    expect(parseSurfaceId(surfaceId("w1", "b"))).toEqual({ wallId: "w1", side: "b" });
  });

  it("returns a null side for a bare wall id", () => {
    expect(parseSurfaceId("w1")).toEqual({ wallId: "w1", side: null });
  });

  it("does not treat other suffixes as a side", () => {
    expect(parseSurfaceId("w#c")).toEqual({ wallId: "w#c", side: null });
  });

  it("maps x between reference and face frames", () => {
    expect(toFaceX("a", 1000, 4000)).toBe(1000);
    expect(toFaceX("b", 1000, 4000)).toBe(3000);
    expect(toRefX("b", toFaceX("b", 1000, 4000), 4000)).toBe(1000);
  });
});
