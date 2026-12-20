import { expect, it } from "vite-plus/test";
import { compactMachineLabel } from "./machineTabLabels";

it("fits the default Mac and Linux filters beside All", () => {
  for (const name of ["Alex’s MacBook Pro", "Taylor's MacBook Air", "Mac mini"]) {
    const labels = new Map([
      ["one", name],
      ["two", "Linux"],
    ]);
    expect(compactMachineLabel(name, labels)).toBe("Mac");
    expect(compactMachineLabel("Linux", labels)).toBe("Linux");
    expect(labels.get("one")).toBe(name);
  }
});

it("keeps distinct Macs, custom names, server suffixes and privacy labels intact", () => {
  const name = "Alex’s MacBook Pro";
  for (const other of [
    "Mac",
    "MacBook Pro",
    "Alex's Mac Studio",
    "Mac mini · office",
    name + " 2",
  ]) {
    expect(
      compactMachineLabel(
        name,
        new Map([
          ["one", name],
          ["two", other],
        ]),
      ),
    ).toBe(name);
  }
  for (const label of [
    "Build Mac",
    "Office MacBook Pro",
    "Mac mini · home",
    "Computer 2",
    "Linux",
  ]) {
    expect(compactMachineLabel(label, new Map([["one", label]]))).toBe(label);
  }
});
