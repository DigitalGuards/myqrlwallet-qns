import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { figureLabel, HeroFigure } from "./Hero";

afterEach(cleanup);

it("follows a valid label and falls back to the example", () => {
  expect(figureLabel("")).toBe("alice");
  expect(figureLabel("  ")).toBe("alice");
  expect(figureLabel("Mara")).toBe("mara");
  expect(figureLabel("mara.qrl")).toBe("mara");
  expect(figureLabel("not valid!")).toBe("alice");
  expect(figureLabel("a.b")).toBe("alice");
});

it("draws the address and the name, hidden from screen readers", () => {
  const { container } = render(<HeroFigure label="mara" />);
  expect(container.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
  expect(container.querySelector(".motif-name")?.textContent).toBe("mara.qrl");
  expect(container.querySelector(".motif-name span")?.textContent).toBe(".qrl");
  expect(container.querySelector(".motif-address")?.textContent).toHaveLength(129);
});

it("steps the name down in size for long labels", () => {
  const size = (label: string) =>
    render(<HeroFigure label={label} />).container.querySelector(".motif-name")?.className;
  expect(size("mara")).toBe("motif-name");
  expect(size("abcdefghij")).toBe("motif-name name-l");
  expect(size("abcdefghijklmnopq")).toBe("motif-name name-xl");
});
