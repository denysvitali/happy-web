import { expect, it } from "vitest";
import { daemonVersion, machineName, type MachineMetadata } from "./decode";

it("drops the daemon's own suffix, never a name the user chose", () => {
  expect(machineName({ displayName: "root@happy (go)" } as MachineMetadata, "id")).toBe("root@happy");
  expect(machineName({ displayName: "Laptop (go)", displayNameByUser: true } as MachineMetadata, "id")).toBe("Laptop (go)");
  expect(machineName({ host: "happy" } as MachineMetadata, "id")).toBe("happy");
});

it("names a build between releases by its commit", () => {
  expect(["0.42.0", "0.0.0-next+f837fca0", "master", undefined].map(daemonVersion)).toEqual(["v0.42.0", "build f837fca0", "master", ""]);
});
