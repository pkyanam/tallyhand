// @vitest-environment jsdom
/**
 * Adds a time entry the way a person does: opens the form, picks the required
 * project from its list with the mouse or the keyboard, saves, and reads the
 * entry back from storage. Nothing here is mocked.
 *
 * It exists because an upgrade once left the dialog and the list on different
 * copies of the code that tracks focus and layers. The list then looked normal
 * but ignored every click and key, and nobody could add an entry. If this fails
 * after an upgrade, that is the first thing to check.
 */
import "fake-indexeddb/auto";
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clientRepo, projectRepo, taskRepo } from "@/lib/db/repos";
import { getDB } from "@/lib/db/schema";
import { useTimerStore } from "@/lib/timer-store";
import { ManualEntryDialog } from "./manual-entry-dialog";
import { StopPrompt } from "./stop-prompt";
import { TimerWidget } from "./timer-widget";

/** A click as a browser delivers it: refused where CSS says the mouse passes through. */
function click(element: Element) {
  for (let node: Element | null = element; node; node = node.parentElement) {
    const { pointerEvents } = (node as HTMLElement).style;
    if (pointerEvents === "none") throw new Error(`The mouse cannot reach "${element.textContent}": it passes through to what is behind.`);
    if (pointerEvents) break;
  }
  const mouse = { button: 0, ctrlKey: false, pointerType: "mouse" };
  fireEvent.pointerDown(element, mouse);
  if (fireEvent.mouseDown(element, mouse)) act(() => element.closest<HTMLElement>("button, input, [tabindex]")?.focus());
  fireEvent.pointerUp(element, mouse);
  fireEvent.mouseUp(element, mouse);
  fireEvent.click(element, mouse);
}

/** Keys go to whatever has focus, as they do for a person. */
function type(text: string) {
  const target = document.activeElement;
  if (!(target instanceof HTMLInputElement)) throw new Error(`Typing goes nowhere: focus is on ${target?.tagName}.`);
  fireEvent.change(target, { target: { value: target.value + text } });
}
function press(key: string) {
  fireEvent.keyDown(document.activeElement ?? document.body, { key, code: key });
}

/** Lets the open and close handlers that run on a timer finish. */
const settle = () => act(() => new Promise(resolve => setTimeout(resolve, 20)));
const form = () => screen.queryByRole("dialog", { name: /Add time entry|What did you just do/ });
const picker = () => form()!.querySelector('button[role="combobox"]')!;
const list = () => document.querySelector("[cmdk-list]");

async function openList() {
  click(picker());
  await settle();
  if (!list()) throw new Error("The project list closed as soon as it opened. The dialog is probably taking focus back from it.");
  await waitFor(() => expect(list()).toHaveTextContent("Beta"));
}

const ways = {
  async mouse() {
    await openList();
    click([...document.querySelectorAll("[cmdk-item]")].find(item => item.textContent === "Beta")!);
  },
  async keyboard() {
    await openList();
    expect(document.activeElement).toHaveAttribute("placeholder", "Search projects…");
    type("bet");
    await waitFor(() => expect(list()).not.toHaveTextContent("Alpha"));
    press("Enter");
  },
};

let beta: string;
beforeEach(async () => {
  // Layout features jsdom does not have.
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.hasPointerCapture = () => false;
  useTimerStore.setState({ running: false, startedAt: null, projectId: null, pending: null, promptOpen: false });
  await Promise.all(getDB().tables.map(table => table.clear()));
  const client = await clientRepo.create({ name: "Acme" } as Parameters<typeof clientRepo.create>[0]);
  const project = (name: string) => projectRepo.create({ clientId: client.id, name } as Parameters<typeof projectRepo.create>[0]);
  await project("Alpha");
  beta = (await project("Beta")).id;
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function openAddEntry() {
  render(<ManualEntryDialog />);
  click(screen.getByRole("button", { name: "Add entry" }));
  await settle();
}
async function stopTimerWithoutProject() {
  render(<><TimerWidget /><StopPrompt /></>);
  click(await screen.findByRole("button", { name: "Start timer" }));
  await settle();
  click(screen.getByRole("button", { name: "Stop timer" }));
  await settle();
}

describe.each([
  ["Add entry", openAddEntry],
  ["Stop timer", stopTimerWithoutProject],
])("%s: choosing the required project", (_, open) => {
  it.each(Object.keys(ways) as Array<keyof typeof ways>)("works with the %s, and the entry is saved", async way => {
    await open();
    await waitFor(() => expect(document.activeElement).toBeInstanceOf(HTMLInputElement));
    type("Wrote the report");
    await ways[way]();
    await waitFor(() => expect(picker()).toHaveTextContent("Acme · Beta"));
    click(screen.getByRole("button", { name: "Save entry" }));
    await waitFor(() => expect(form()).toBeNull());
    expect(await taskRepo.list()).toMatchObject([{ name: "Wrote the report", projectId: beta }]);
  });

  it("Escape closes the list and keeps the form", async () => {
    await open();
    await openList();
    press("Escape");
    await waitFor(() => expect(list()).toBeNull());
    expect(form()).toBeInTheDocument();
  });
});

it("installs one copy of the code overlays share", () => {
  const { packages } = JSON.parse(readFileSync("package-lock.json", "utf8")) as { packages: Record<string, unknown> };
  for (const name of ["react-dismissable-layer", "react-focus-scope"]) {
    const copies = Object.keys(packages).filter(path => path.endsWith(`node_modules/@radix-ui/${name}`));
    expect(copies, `Upgrade every @radix-ui package together, or none: ${name} has ${copies.length} copies`).toHaveLength(1);
  }
});
